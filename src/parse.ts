// Turns GraphQL query text into a small tree of FieldNodes that the cost model can walk.
//
// We use the official `graphql` package only to *parse* (text -> syntax tree). We do not
// need a schema here: fragments are inlined, aliases are kept, and argument values are
// resolved, so later steps only ever see plain fields with children.

import {
  Kind,
  parse,
  valueFromASTUntyped,
  type ArgumentNode,
  type DirectiveNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from "graphql";
import { checkNesting, MAX_NESTING_DEPTH, NestingError } from "./nesting.ts";

/**
 * How many selections (fields and fragment uses) one query may expand to. A fragment is
 * expanded at every use, so fragments that each use the next one twice double at every level:
 * 24 of them, 1.5 KB of text, come to 16 million. The largest of the 737 measured queries expands
 * to 280, so a real query is nowhere near this, and reaching it takes well under a second.
 */
export const MAX_EXPANDED_SELECTIONS = 50_000;

export interface FieldNode {
  /** The schema field name, e.g. `products`. */
  name: string;
  /** What the field is called in the response: the alias if there is one, else the name. */
  responseKey: string;
  /** Response keys from the root down to this field, e.g. ["products", "edges", "node"]. */
  path: string[];
  /** Argument values with variables already substituted. `undefined` means "unknown". */
  args: Record<string, unknown>;
  /**
   * The type condition this field was selected under (from `... on Product` or a named
   * fragment), when siblings were selected under *different* type conditions. Used for
   * interfaces/unions, where Shopify charges the most expensive possible selection.
   */
  onType?: string;
  /**
   * The type condition of the fragment this field came from, if any, kept even when there is
   * only one. Schema-aware pricing uses it to find the field's parent type.
   * Why two fields: `onType` answers "is this one of several alternatives to compare?" (it is
   * cleared when there's only one condition), while `typeCondition` answers "which type does
   * this field belong to?" (always kept).
   */
  typeCondition?: string;
  /** True when the field had `{ ... }` after it, even if every child was skipped. */
  hasSelectionSet: boolean;
  children: FieldNode[];
}

export interface ParsedOperation {
  /** Operation name, or undefined for an anonymous `{ ... }` / `query { ... }`. */
  name: string | undefined;
  fields: FieldNode[];
}

export interface ParseOptions {
  /**
   * Use the defaults declared on variables (`$n: Int = 10`). True by default, which is what
   * Shopify does when no value is sent. `qpc check` turns it off so that page sizes and
   * `@include`/`@skip` controlled by variables are priced at their worst case instead.
   */
  useDefaults?: boolean;
  /** Fragments defined in other files (e.g. a shared fragments.graphql). */
  sharedFragments?: Map<string, FragmentDefinitionNode>;
}

/** The named fragments defined in a document, by name. */
export function fragmentsIn(source: string): Map<string, FragmentDefinitionNode> {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const def of parse(source).definitions) {
    if (def.kind === Kind.FRAGMENT_DEFINITION) fragments.set(def.name.value, def);
  }
  return fragments;
}

/**
 * Parses every query operation in `source`. A file with only fragments returns [].
 * Throws on syntax errors and on mutations/subscriptions: this tool is read-only by design.
 */
export function parseQuery(
  source: string,
  variables: Record<string, unknown> = {},
  options: ParseOptions = {},
): ParsedOperation[] {
  checkNesting(source); // before the recursive parser sees it
  const document = parse(source);

  // This file's own fragments win over shared ones with the same name.
  const fragments = new Map([...(options.sharedFragments ?? []), ...fragmentsIn(source)]);
  const operations = document.definitions.filter(
    (def): def is OperationDefinitionNode => def.kind === Kind.OPERATION_DEFINITION,
  );

  return operations.map((op) => {
    if (op.operation !== "query") {
      throw new Error(
        `Only queries are supported; found a ${op.operation}. This tool never prices or sends writes.`,
      );
    }
    const defaults = options.useDefaults === false ? {} : defaultVariables(op);
    const vars = { ...defaults, ...variables };
    const walker = new Walker(fragments, vars);
    return { name: op.name?.value, fields: walker.walk(op.selectionSet, [], [], 1) };
  });
}

/** Variable defaults declared in the operation, e.g. `query ($n: Int = 10)`. */
function defaultVariables(op: OperationDefinitionNode): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const def of op.variableDefinitions ?? []) {
    if (def.defaultValue) out[def.variable.name.value] = valueFromASTUntyped(def.defaultValue);
  }
  return out;
}

class Walker {
  /** Selections expanded so far, including skipped ones: those take time too. */
  private expanded = 0;

  constructor(
    private readonly fragments: Map<string, FragmentDefinitionNode>,
    private readonly variables: Record<string, unknown>,
  ) {}

  /**
   * Walks a `{ ... }` block and returns its fields, with fragments flattened in. `depth` is how
   * many selection sets are open, counting each field, inline fragment and fragment spread
   * on the way down; past MAX_NESTING_DEPTH it throws before recursing further.
   */
  walk(selectionSet: SelectionSetNode, parentPath: string[], seen: string[], depth: number): FieldNode[] {
    const collected = this.collect(selectionSet, parentPath, undefined, seen, depth);
    return normalizeTypeConditions(mergeSameKey(collected));
  }

  private collect(
    selectionSet: SelectionSetNode,
    parentPath: string[],
    onType: string | undefined,
    seen: string[],
    depth: number,
  ): FieldNode[] {
    if (depth > MAX_NESTING_DEPTH) throw new NestingError();
    const out: FieldNode[] = [];
    for (const sel of selectionSet.selections) {
      if (++this.expanded > MAX_EXPANDED_SELECTIONS) {
        throw new Error(
          `The query expands to more than ${MAX_EXPANDED_SELECTIONS.toLocaleString("en-US")} fields once its fragments are filled in, so it can't be priced. ` +
            "Look for fragments that use each other several times.",
        );
      }
      if (!this.included(sel.directives)) continue;

      if (sel.kind === Kind.FIELD) {
        const responseKey = sel.alias?.value ?? sel.name.value;
        const path = [...parentPath, responseKey];
        const field: FieldNode = {
          name: sel.name.value,
          responseKey,
          path,
          args: this.args(sel.arguments),
          hasSelectionSet: sel.selectionSet !== undefined,
          children: sel.selectionSet ? this.walk(sel.selectionSet, path, seen, depth + 1) : [],
        };
        if (onType !== undefined) {
          field.onType = onType;
          field.typeCondition = onType;
        }
        out.push(field);
      } else if (sel.kind === Kind.INLINE_FRAGMENT) {
        // `... on Product { ... }` (or `... { ... }` with no type) adds its fields in place.
        const type = sel.typeCondition?.name.value ?? onType;
        out.push(...this.collect(sel.selectionSet, parentPath, type, seen, depth + 1));
      } else {
        // `...ProductFields` - look the fragment up and add its fields in place.
        const name = sel.name.value;
        const fragment = this.fragments.get(name);
        if (!fragment) throw new Error(`Unknown fragment "${name}". If it is defined in another file, pass that file or its folder too.`);
        if (seen.includes(name)) throw new Error(`Fragment "${name}" includes itself.`);
        out.push(
          ...this.collect(
            fragment.selectionSet,
            parentPath,
            fragment.typeCondition.name.value,
            [...seen, name],
            depth + 1,
          ),
        );
      }
    }
    return out;
  }

  private args(nodes: readonly ArgumentNode[] | undefined): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const arg of nodes ?? []) {
      // valueFromASTUntyped returns undefined for a variable we have no value for.
      out[arg.name.value] = valueFromASTUntyped(arg.value, this.variables);
    }
    return out;
  }

  /** Honors `@skip(if:)` and `@include(if:)`. An unknown condition counts as included. */
  private included(directives: readonly DirectiveNode[] | undefined): boolean {
    for (const d of directives ?? []) {
      const ifArg = d.arguments?.find((a) => a.name.value === "if");
      if (!ifArg) continue;
      const value = valueFromASTUntyped(ifArg.value, this.variables);
      if (d.name.value === "skip" && value === true) return false;
      if (d.name.value === "include" && value === false) return false;
    }
    return true;
  }
}

/**
 * GraphQL merges fields with the same response key (e.g. `title` selected directly and again
 * inside a fragment) into one. We do the same so a field selected twice is priced once.
 * Two fields can only share a key if they are the same field with the same arguments;
 * otherwise the query is invalid (Shopify rejects it), so we refuse it too.
 */
function mergeSameKey(fields: FieldNode[]): FieldNode[] {
  const byKey = new Map<string, FieldNode>();
  for (const f of fields) {
    const key = `${f.onType ?? ""}|${f.responseKey}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { ...f, children: [...f.children] });
    } else {
      if (existing.name !== f.name || stableJson(existing.args) !== stableJson(f.args)) {
        throw new Error(
          `"${f.path.join(".")}" is selected twice with different fields or arguments. Use an alias for one of them.`,
        );
      }
      existing.children = mergeSameKey([...existing.children, ...f.children]);
      existing.hasSelectionSet ||= f.hasSelectionSet;
    }
  }
  return [...byKey.values()];
}

/** JSON with object keys sorted, so `{a, b}` and `{b, a}` compare equal. */
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
}

/**
 * Without a schema we can't tell whether `...ProductFields` (on Product) is a real narrowing
 * or just the parent's own type. If siblings use only ONE type condition, there is nothing to
 * choose between, so we treat those fields as plain fields. Only when two or more different
 * types appear (an interface or union) do we keep `onType` so the rules can take the maximum.
 */
function normalizeTypeConditions(fields: FieldNode[]): FieldNode[] {
  const types = new Set(fields.map((f) => f.onType).filter((t) => t !== undefined));
  if (types.size > 1) return fields;
  return mergeSameKey(
    fields.map((f) => {
      const { onType: _dropped, ...rest } = f;
      return rest;
    }),
  );
}
