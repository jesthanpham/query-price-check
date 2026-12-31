// Predicts a query's requested cost by walking the FieldNode tree and applying src/rules.ts.
//
// The output mirrors Shopify's own debug breakdown (`extensions.cost.fields`), using the
// same property names, so scripts/compare.ts can line them up path by path.

import { classify, type FieldKind } from "./classify.ts";
import type { GraphQLSchema } from "graphql";
import { isAbstractType } from "graphql";
import { parseQuery, type FieldNode, type ParseOptions } from "./parse.ts";
import { returnTypeName } from "./schema.ts";
import { UNMEASURED_FIELDS } from "./unmeasured.ts";
import {
  MANUAL_COSTS,
  combineChildCosts,
  definedCost,
  isPerItemChild,
  pageSize,
  pageSizeMultiplier,
} from "./rules.ts";

export interface FieldCost {
  path: string[];
  /** How we classified the field (not in Shopify's breakdown; helps explain mismatches). */
  kind: FieldKind;
  /** The field's own cost (Shopify: definedCost). */
  definedCost: number;
  /** Cost of everything below it; for a connection, of one item (Shopify: requestedChildrenCost). */
  requestedChildrenCost: number;
  /**
   * The field's full cost (Shopify: requestedTotalCost). For objects this is
   * definedCost + requestedChildrenCost; for connections the per-item part is multiplied.
   */
  requestedTotalCost: number;
}

export interface Estimate {
  operationName: string | undefined;
  /** Predicted `requestedQueryCost`. */
  total: number;
  /**
   * One entry per selected field. Costs for a field inside a connection are for ONE item,
   * not multiplied by the page size; the multiplying happens at the connection.
   */
  fields: FieldCost[];
  /** Things the estimate had to guess about (e.g. an unknown page size). */
  warnings: string[];
  /** The warnings above that say Shopify will likely reject the query, not just that we guessed. */
  likelyRejected: string[];
  /** The warnings above about fields whose cost on Shopify was never measured. */
  unmeasured: string[];
}

export interface EstimateOptions {
  variables?: Record<string, unknown>;
  /** The Admin API schema, for type-aware pricing (see src/schema.ts). Optional. */
  schema?: GraphQLSchema;
  /** See ParseOptions.useDefaults: false prices variables at their worst case (qpc check). */
  useVariableDefaults?: boolean;
  /** Fragments defined in other files. */
  sharedFragments?: ParseOptions["sharedFragments"];
  /** Override the name-based manual cost table (used by tests; ignored where a schema
   * gives the field's type, since TYPE_COSTS/TYPE_FIELD_COSTS are used then). */
  manualCosts?: Readonly<Record<string, number>>;
}

/** Estimates every operation in a query document. */
export function estimateQuery(source: string, options: EstimateOptions = {}): Estimate[] {
  const parseOptions: ParseOptions = { sharedFragments: options.sharedFragments };
  if (options.useVariableDefaults === false) parseOptions.useDefaults = false;
  return parseQuery(source, options.variables, parseOptions).map((op) => {
    const pricer = new Pricer(options.manualCosts ?? MANUAL_COSTS, options.schema);
    const rootType = options.schema?.getQueryType()?.name;
    // The root query object itself is free; only the fields under it cost anything.
    const total = pricer.combine(op.fields, "root", rootType);
    const { fields, warnings, likelyRejected, unmeasured } = pricer;
    return { operationName: op.name, total, fields, warnings, likelyRejected, unmeasured };
  });
}

class Pricer {
  readonly fields: FieldCost[] = [];
  readonly warnings: string[] = [];
  readonly likelyRejected: string[] = [];
  readonly unmeasured: string[] = [];

  constructor(
    private readonly manualCosts: Readonly<Record<string, number>>,
    private readonly schema: GraphQLSchema | undefined,
  ) {}

  /** Prices sibling fields, taking type conditions (interfaces/unions) into account. */
  combine(fields: FieldNode[], parentKind: FieldKind | "root", parentType?: string, path = "query"): number {
    const conditions = new Set(fields.map((f) => f.onType).filter((t) => t !== undefined));
    if (conditions.size > 1 && !this.schema) {
      this.warnings.push(
        `${path}: fragments on ${[...conditions].join(", ")} priced as alternatives; ` +
          "if one is an interface the others implement, use --schema to add them correctly.",
      );
    }
    return combineChildCosts(fields, (c) => this.price(c, parentKind, parentType), (t) => this.concreteTypes(t));
  }

  /** The concrete object types a type condition covers (itself, without a schema). */
  private concreteTypes(typeCondition: string): string[] {
    const type = this.schema?.getType(typeCondition);
    if (!this.schema || !type || !isAbstractType(type)) return [typeCondition];
    return this.schema.getPossibleTypes(type).map((t) => t.name);
  }

  /** Without a schema a field's type is only known at the top level, so only that is matched. */
  private warnIfUnmeasured(field: FieldNode, parentKind: FieldKind | "root", ownerType?: string): void {
    const type = this.schema ? ownerType : parentKind === "root" ? "QueryRoot" : undefined;
    if (!type || !UNMEASURED_FIELDS.has(`${type}.${field.name}`)) return;
    const warning = `${field.path.join(".")}: Shopify's cost for ${type}.${field.name} was never measured; this price is a guess and may be too low.`;
    this.warnings.push(warning);
    this.unmeasured.push(warning);
  }

  /**
   * Returns the total cost of `field` and records its breakdown. `parentType` is the type
   * name of the object this field belongs to; it's only known when a schema was given.
   */
  price(field: FieldNode, parentKind: FieldKind | "root", parentType?: string): number {
    // Inside `... on Product { }` the field belongs to Product, whatever the parent returns.
    const ownerType = field.typeCondition ?? parentType;
    const returnType =
      this.schema && ownerType ? returnTypeName(this.schema, ownerType, field.name) : undefined;
    const types = ownerType && returnType ? { parentType: ownerType, returnType } : undefined;

    this.warnIfUnmeasured(field, parentKind, ownerType);

    const kind = classify(field, returnType);
    const own = definedCost(field, kind, parentKind, this.manualCosts, types);

    // `children` follows Shopify's requestedChildrenCost: for a connection it is the cost of
    // ONE item (plus pageInfo), before the page-size multiplier is applied.
    let children = 0;
    let total = own;
    if (kind === "connection") {
      const size = pageSize(field.args, this.warnings, field.path.join("."), this.likelyRejected);
      let perItem = 0;
      let once = 0;
      for (const child of field.children) {
        const cost = this.price(child, "connection", returnType);
        if (isPerItemChild(child)) perItem += cost;
        else once += cost;
      }
      children = perItem + once;
      total = own + pageSizeMultiplier(size) * perItem + once;
    } else if (kind === "object") {
      children = this.combine(field.children, kind, returnType, field.path.join("."));
      total = own + children;
    }

    this.fields.push({
      path: field.path,
      kind,
      definedCost: own,
      requestedChildrenCost: children,
      requestedTotalCost: total,
    });
    return total;
  }
}
