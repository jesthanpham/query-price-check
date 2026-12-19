// A limit on how deeply a query may nest, so that a hostile or generated query gets a clear
// error instead of "Maximum call stack size exceeded" from the parser, the walker or validation.
//
// Why 100: the deepest query in any corpus, example or test is 10 levels, so 100 is ten times
// that. The bundled CLI first overflows Node's default stack at about 950 levels (measured
// with queries nested 900, 1000 and 1500 deep, with and without --schema), so 100 leaves
// roughly nine times the room for the recursion done per level, and for whatever called us.
//
// The limit is enforced by counting, never by catching the overflow, so it doesn't depend on
// how much stack happens to be left. Two counts apply:
//   - `checkNesting` scans the text with GraphQL's own lexer, which is a loop and not
//     recursive, so it is safe on any input and runs before the recursive parser.
//   - the walker in parse.ts counts the depth reached after fragments are inlined, which the
//     text alone doesn't show (a chain of fragments can nest far deeper than any one file).

import { Lexer, Source, TokenKind } from "graphql";

export const MAX_NESTING_DEPTH = 100;

/** The error for a query nested deeper than the limit. */
export class NestingError extends Error {
  constructor() {
    super(
      `nested more than ${MAX_NESTING_DEPTH} levels deep; qpc supports at most ${MAX_NESTING_DEPTH} levels ` +
        "(selections, fragments, list and object values, and list types all count).",
    );
    this.name = "NestingError";
  }
}

/**
 * The deepest nesting of `{ }` and `[ ]` in the text, or `limit + 1` as soon as it passes
 * `limit`. A syntax error ends the scan early; the parser reports it.
 */
export function nestingDepth(text: string, limit = MAX_NESTING_DEPTH): number {
  const lexer = new Lexer(new Source(text));
  let depth = 0;
  let deepest = 0;
  try {
    for (let token = lexer.advance(); token.kind !== TokenKind.EOF; token = lexer.advance()) {
      if (token.kind === TokenKind.BRACE_L || token.kind === TokenKind.BRACKET_L) {
        deepest = Math.max(deepest, ++depth);
        if (deepest > limit) return deepest;
      } else if (token.kind === TokenKind.BRACE_R || token.kind === TokenKind.BRACKET_R) {
        depth--;
      }
    }
  } catch {
    // A lexing error (an unterminated string, say): the parser will report it.
  }
  return deepest;
}

/** Throws a NestingError if the text nests deeper than the limit. */
export function checkNesting(text: string): void {
  if (nestingDepth(text) > MAX_NESTING_DEPTH) throw new NestingError();
}
