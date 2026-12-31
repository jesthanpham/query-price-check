// Finds the fragment each `...Name` means when several files define fragments with that name.
//
// Shopify receives one document, so a name has one meaning per query. We can't see which
// fragment the code interpolates, so we take the nearest definition: the query's own document,
// then the document and file where the spread is written, then the query's file, then any other
// file. If the nearest place holds two different definitions, we refuse to guess: picking the
// cheap one would let an expensive query pass `qpc check`.

import { Kind, print, visit, type ASTNode, type DefinitionNode, type DocumentNode, type FragmentDefinitionNode } from "graphql";
import { MAX_NESTING_DEPTH, NestingError } from "./nesting.ts";

/** One parsed GraphQL document and where it came from. */
export interface SourceDocument {
  /** The file, or `file:line` for a query written inline in JS/TS. */
  label: string;
  file: string;
  document: DocumentNode;
  /** True if `${...}` placeholders were removed from its text. */
  hadPlaceholders: boolean;
  /** The definitions some of those were inside of, so part of their text is missing. */
  incomplete: Set<DefinitionNode>;
  /** For an inline query, the line in `file` that line 1 of the document is on. */
  line?: number;
}

/** A document that couldn't be parsed without its `${...}` values. */
export interface UnreadableDocument {
  label: string;
  file: string;
  text: string;
}

export interface FragmentSource {
  name: string;
  /** `file:line`, for messages. */
  where: string;
  file: string;
  /** Undefined when the fragment's document couldn't be read. */
  node?: FragmentDefinitionNode;
  source?: SourceDocument;
  /** The definition printed in a standard layout, so copies compare equal. */
  text?: string;
}

/** A query uses a fragment whose document couldn't be parsed without its `${...}` values. */
export class UnreadableFragmentError extends Error {}

export class FragmentIndex {
  readonly all: FragmentSource[] = [];
  private readonly byName = new Map<string, FragmentSource[]>();

  constructor(documents: SourceDocument[], unreadable: UnreadableDocument[] = []) {
    for (const source of documents) {
      for (const node of source.document.definitions) {
        if (node.kind !== Kind.FRAGMENT_DEFINITION) continue;
        // An inline query's label already has its line in the file.
        const where = source.label === source.file ? `${source.file}:${node.loc?.startToken.line ?? 1}` : source.label;
        this.add({ name: node.name.value, where, file: source.file, node, source, text: print(node) });
      }
    }
    for (const { label, file, text } of unreadable) {
      for (const [, name] of text.matchAll(/\bfragment\s+(\w+)\s+on\b/g)) this.add({ name: name!, where: label, file });
    }
  }

  /**
   * The fragments a document's queries use, directly or through other fragments; or only those
   * `operation`, one of its queries, uses. A fragment defined nowhere is left out. Throws if a
   * name is ambiguous or its definition is unreadable.
   */
  usedBy(query: SourceDocument, operation?: DefinitionNode): FragmentSource[] {
    const chosen = new Map<string, FragmentSource>();
    const visited = new Set<FragmentSource>();
    const follow = (node: ASTNode, from: SourceDocument, depth: number): void => {
      // A chain of fragments this long would overflow the stack here, and in the walker.
      if (depth > MAX_NESTING_DEPTH) throw new NestingError();
      for (const name of spreadsIn(node)) {
        // Follow identical copies too: their own spreads may lead to different fragments.
        for (const candidate of this.nearest(name, from, query)) {
          if (!candidate.node || !candidate.source) {
            throw new UnreadableFragmentError(`Fragment "${name}" (${candidate.where}) can't be read without its \${...} values.`);
          }
          const first = chosen.get(name) ?? candidate;
          chosen.set(name, first);
          if (first.text !== candidate.text) {
            throw new Error(
              `Fragment "${name}" is defined differently in ${first.where} and ${candidate.where}, ` +
                "so it's unclear which one this query uses. Rename one of them.",
            );
          }
          if (visited.has(candidate)) continue;
          visited.add(candidate);
          follow(candidate.node, candidate.source, depth + 1);
        }
      }
    };
    for (const def of operation ? [operation] : query.document.definitions) {
      if (def.kind === Kind.OPERATION_DEFINITION && def.operation === "query") follow(def, query, 1);
    }
    return [...visited];
  }

  private nearest(name: string, from: SourceDocument, query: SourceDocument): FragmentSource[] {
    const all = this.byName.get(name) ?? [];
    const places: ((f: FragmentSource) => boolean)[] = [
      (f) => f.source === query,
      (f) => f.source === from,
      (f) => f.file === from.file,
      (f) => f.file === query.file,
    ];
    for (const isHere of places) {
      const found = all.filter(isHere);
      if (found.length > 0) return found;
    }
    return all;
  }

  private add(fragment: FragmentSource): void {
    this.all.push(fragment);
    const sameName = this.byName.get(fragment.name);
    if (sameName) sameName.push(fragment);
    else this.byName.set(fragment.name, [fragment]);
  }
}

function spreadsIn(node: ASTNode): Set<string> {
  const names = new Set<string>();
  visit(node, {
    FragmentSpread(spread) {
      names.add(spread.name.value);
    },
  });
  return names;
}
