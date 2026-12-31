// Finds GraphQL documents in files: whole .graphql/.gql files, and queries written inline in
// JavaScript/TypeScript, the way Shopify's app template does it:
//
//   admin.graphql(`#graphql
//     query HomeProducts { products(first: 10) { nodes { id } } }`)
//
//   const QUERY = gql`query { ... } ${PRODUCT_FRAGMENT}`;
//
// A template string counts as GraphQL when it is tagged `gql`/`graphql`, when its text starts
// with the `#graphql` marker comment, or when `/* GraphQL */` comes right before it. So does a
// template or quoted string passed straight to a `graphql(...)` call. Any other string that looks
// like a query is reported as unmarked, so the CLI can warn instead of skipping it silently: it
// may be for another API, so it isn't priced. `${...}` placeholders are dropped, and where each
// one was is recorded. Outside all braces and parentheses it can only add whole definitions,
// almost always a fragment, and that fragment's own template string is collected too, so
// `...Name` still resolves. Inside a quoted string it can't change the cost. Anywhere else, the
// query it was in is incomplete.

import { extname } from "node:path";
import { Kind, parse, type DefinitionNode, type DocumentNode, type Token } from "graphql";
import { MAX_NESTING_DEPTH, nestingDepth } from "./nesting.ts";

export const GRAPHQL_EXTENSIONS = [".graphql", ".gql"];
export const CODE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export interface Snippet {
  /** Where it came from: `file` for a .graphql file, `file:line` for an inline query. */
  label: string;
  text: string;
  /** True if `${...}` placeholders were removed from the template string. */
  hadPlaceholders: boolean;
  /** Where in `text` each of them was. Left out when there can't be any (a .graphql file). */
  placeholders?: number[];
  /** For an inline query, the line its string starts on; the text's first line is this line. */
  line?: number;
}

export function isGraphqlFile(file: string): boolean {
  return GRAPHQL_EXTENSIONS.includes(extname(file).toLowerCase());
}

export function isCodeFile(file: string): boolean {
  return CODE_EXTENSIONS.includes(extname(file).toLowerCase());
}

export interface FileDocuments {
  snippets: Snippet[];
  /** `file:line` of each string that looks like a query but has nothing marking it as one. */
  unmarked: string[];
}

/** The GraphQL documents in one file (empty if a code file has none). */
export function documentsIn(file: string, text: string): FileDocuments {
  if (isGraphqlFile(file)) return { snippets: [{ label: file, text, hadPlaceholders: false }], unmarked: [] };
  const found: FileDocuments = { snippets: [], unmarked: [] };
  if (!isCodeFile(file)) return found;
  for (const s of stringsIn(text)) {
    const label = `${file}:${s.line}`;
    if (s.tagged || /^\s*#graphql\b/.test(s.body) || isMarkedByContext(text, s)) {
      found.snippets.push({ label, text: s.body, hadPlaceholders: s.hadPlaceholders, placeholders: s.placeholders, line: s.line });
    } else if (looksLikeQuery(s)) {
      found.unmarked.push(label);
    }
  }
  return found;
}

/** Just the documents that are read, without the unmarked ones. */
export function snippetsIn(file: string, text: string): Snippet[] {
  return documentsIn(file, text).snippets;
}

/**
 * The definitions in a document that lost part of their text to a dropped `${...}`: one that was
 * inside braces or parentheses, where it can stand for fields, arguments or a page size.
 * Goes by the parser's own tokens, so a brace in a string or a comment doesn't count. One inside a
 * quoted string (`id: "gid://shopify/Product/${id}"`) is fine: it only changes that string's text,
 * and no string changes the cost.
 */
export function incompleteDefinitions(document: DocumentNode, placeholders: readonly number[] = []): Set<DefinitionNode> {
  const incomplete = new Set<DefinitionNode>();
  for (const at of placeholders) {
    const definition = document.definitions.find((d) => d.loc && d.loc.start < at && at < d.loc.end);
    let depth = 0;
    let inString = false;
    for (let t: Token | null | undefined = definition?.loc?.startToken; t && t.start < at; t = t.next) {
      if ((t.kind === "String" || t.kind === "BlockString") && at < t.end) inString = true;
      if (t.kind === "{" || t.kind === "(") depth++;
      else if (t.kind === "}" || t.kind === ")") depth--;
    }
    if (definition && depth > 0 && !inString) incomplete.add(definition);
  }
  return incomplete;
}

/**
 * Whether text that doesn't parse may hold a query. Only a mutation, subscription or fragment
 * with no query after it doesn't: those are never priced on their own.
 */
export function mayHoldQuery(text: string): boolean {
  if (!/^(?:mutation|subscription|fragment)\b/.test(withoutLeadingComments(text))) return true;
  return /\}(?:[\s,]|#[^\n]*(?=\n|$))*(?:query\b|\{)/.test(text);
}

/** How a document opens: `query Name(...) {`, `fragment F on Type {`, and so on. */
const DOCUMENT_START = /^(?:(?:query|mutation|subscription)(?:\s+\w+)?\s*(?:\(|@|\{)|fragment\s+\w+\s+on\s+\w+)/;
/** The same for documents that can hold something to price, so not a mutation. */
const QUERY_START = /^(?:query(?:\s+\w+)?\s*(?:\(|@|\{)|fragment\s+\w+\s+on\s+\w+)/;

/** The text from its first GraphQL token: leading blank lines and `#` comments dropped. */
function withoutLeadingComments(body: string): string {
  return body.replace(/^(?:\s+|#[^\n]*)+/, "");
}

/** True for a string after a `/* GraphQL *\/` comment, or passed to `graphql(...)`. */
function isMarkedByContext(source: string, s: SourceString): boolean {
  // Part of a longer expression ("query { " + fields): its text alone isn't the whole query.
  if (/^\s*\+/.test(source.slice(s.end, s.end + 200))) return false;
  const text = withoutLeadingComments(s.body);
  if (!text.startsWith("{") && !DOCUMENT_START.test(text)) return false;
  const before = source.slice(Math.max(0, s.start - 300), s.start).trimEnd();
  return /\/\*\s*graphql\s*\*\/$/i.test(before) || /\bgraphql\s*(?:<[^()]*>)?\s*\($/.test(before);
}

/** True for a string that is probably a GraphQL query or fragment. Mutations are never priced. */
function looksLikeQuery(s: SourceString): boolean {
  const text = withoutLeadingComments(s.body);
  if (QUERY_START.test(text)) return true;
  if (!text.startsWith("{") && !DOCUMENT_START.test(text)) return false;
  // Too deep to parse safely: say it is a query, so the CLI reports the nesting error.
  if (nestingDepth(text) > MAX_NESTING_DEPTH) return true;
  try {
    // `{ value }` is valid GraphQL too, so an anonymous query must select something nested.
    return parse(text).definitions.some(
      (d) =>
        d.kind === Kind.FRAGMENT_DEFINITION ||
        (d.kind === Kind.OPERATION_DEFINITION &&
          d.operation === "query" &&
          d.selectionSet.selections.some((f) => f.kind === Kind.FIELD && f.selectionSet !== undefined)),
    );
  } catch {
    // `{ products(first: ${n}) { ... } }` doesn't parse without its value.
    return s.hadPlaceholders && /^\{\s*\w+(?:\s*:\s*\w+)?\s*\(/.test(text) && /\b(?:first|last)\s*:/.test(text);
  }
}

interface SourceString {
  /** Where the string starts (its opening quote) and ends (after its closing one). */
  start: number;
  end: number;
  /** True for '...' and "...", false for a template. */
  quoted: boolean;
  /** 1-based line of the opening quote or backtick. */
  line: number;
  /** True for a tagged template: gql`...` or graphql`...`. */
  tagged: boolean;
  /** The text between the quotes, unescaped, with `${...}` removed. */
  body: string;
  hadPlaceholders: boolean;
  /** Where in `body` each removed `${...}` was. */
  placeholders: number[];
}

/** Keywords that an expression follows, so a slash after one starts a regex, not a division. */
const BEFORE_EXPRESSION = new Set(
  "return typeof instanceof in of new delete void throw case do else yield await default extends".split(" "),
);
/** Keywords whose `(...)` is followed by a statement, so a slash after it starts a regex. */
const STATEMENT_HEADS = new Set(["if", "while", "for", "with"]);

/** Every template string in a JS/TS source. */
export function templateStrings(source: string): SourceString[] {
  return stringsIn(source).filter((s) => !s.quoted);
}

/** The text of a quoted string: `\n` becomes a newline, `\t` and the like a space. */
function unescapeQuoted(text: string): string {
  return text.replace(/\\(\r\n|[^])/g, (_all, c: string) => (c === "n" ? "\n" : /^[rt\r\n]/.test(c) ? " " : c));
}

/**
 * Every template and quoted string in a JS/TS source. A small scanner, not a full parser: it
 * skips comments and regex literals so a quote or backtick inside them is not mistaken for a
 * string, and it handles nested templates inside `${...}`.
 */
function stringsIn(source: string): SourceString[] {
  const found: SourceString[] = [];
  const n = source.length;

  // Where each line starts, so finding a template's line is a binary search instead of a scan
  // from the top of the file (which made big files quadratic in their number of templates).
  const lineStarts = [0];
  for (let k = 0; k < n; k++) if (source[k] === "\n") lineStarts.push(k + 1);
  const lineAt = (pos: number) => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };

  // Reads a template string whose opening backtick is at `start`; returns the index after it.
  const readTemplate = (start: number): number => {
    const before = source.slice(Math.max(0, start - 20), start);
    const tagged = /\b(gql|graphql)\s*$/.test(before);
    let body = "";
    const placeholders: number[] = [];
    let k = start + 1;
    while (k < n) {
      const c = source[k];
      if (c === "\\") {
        body += source[k + 1] ?? "";
        k += 2;
      } else if (c === "`") {
        found.push({ start, end: k + 1, quoted: false, line: lineAt(start), tagged, body, hadPlaceholders: placeholders.length > 0, placeholders });
        return k + 1;
      } else if (c === "$" && source[k + 1] === "{") {
        placeholders.push(body.length);
        k = skipExpression(k + 2);
      } else {
        body += c;
        k++;
      }
    }
    return n; // unterminated: ignore
  };

  // Skips a `${ ... }` expression; returns the index after its closing brace.
  const skipExpression = (start: number): number => scanCode(start, true);

  // Where a backslash escape at `k` ends. A Windows line ending counts as one character.
  const afterEscape = (k: number): number => k + (source[k + 1] === "\r" && source[k + 2] === "\n" ? 3 : 2);

  // Reads a '...' or "..." string; returns the index after it. A quote that is not closed on its
  // line is not a string but text, such as the apostrophe in <p>Don't</p>: step over it alone.
  // No later quote of that kind on the line can open a string either, so none is scanned again.
  const unclosedUntil: Record<string, number> = { "'": 0, '"': 0 };
  const skipQuoted = (start: number): number => {
    const quote = source[start]!;
    if (start < unclosedUntil[quote]!) return start + 1;
    let k = start + 1;
    while (k < n && source[k] !== quote && source[k] !== "\n") k = source[k] === "\\" ? afterEscape(k) : k + 1;
    if (source[k] === quote) {
      const body = unescapeQuoted(source.slice(start + 1, k));
      found.push({ start, end: k + 1, quoted: true, line: lineAt(start), tagged: false, body, hadPlaceholders: false, placeholders: [] });
      return k + 1;
    }
    unclosedUntil[quote] = k;
    return start + 1;
  };

  // The index after the regex literal (and its flags) at `start`, or -1 if it is not closed on
  // its line. As with quotes, one failure settles the rest of the line, which keeps this linear.
  let noRegexUntil = 0;
  const regexEnd = (start: number): number => {
    if (start < noRegexUntil) return -1;
    let inClass = false;
    let k = start + 1;
    for (; k < n && source[k] !== "\n"; k++) {
      const c = source[k];
      if (c === "\\" && source[k + 1] !== "\n") k++;
      else if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) {
        k++;
        while (k < n && /[a-z]/.test(source[k]!)) k++;
        return k;
      }
    }
    noRegexUntil = k;
    return -1;
  };

  // Scans code from `start`: to the end of the source, or inside `${...}` to the index after
  // the closing brace. A slash is a regex or a division depending on what comes before it:
  //   "regex"     an operator, `(`, `,`, `=>`, `return`, the `)` of `if (...)`, ...
  //   "divide"    a value: a name, a number, a string, `]`, any other `)`, `x++`, `x!`.
  //               Also `<` and `>`, where a slash is almost always part of JSX: </b>, <b>/</b>.
  //   "ambiguous" `}`, which ends a block (then a regex) or an object or JSX expression (then a
  //               division); only a parser can tell. It is taken for a regex only when a method
  //               call follows, as in /x/.test(s): the only use of a regex that starts a
  //               statement. Otherwise {a} / {gql`...`} / {b} would hide its query.
  let notAmbiguousUntil = 0;
  const scanCode = (start: number, inExpression: boolean): number => {
    let slash: "regex" | "divide" | "ambiguous" = "regex";
    let depth = 1;
    let word = ""; // the keyword or name just read, or "" after anything else
    const parens: boolean[] = []; // for each open `(`, whether it belongs to an `if` or the like
    const wordAt = /[\w$\u0080-\uffff]+/y;
    let k = start;
    while (k < n) {
      const c = source[k]!;
      const next = source[k + 1];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") {
        k++;
        continue;
      }
      if (c === "/" && next === "/") {
        while (k < n && source[k] !== "\n") k++;
        continue;
      }
      if (c === "/" && next === "*") {
        const end = source.indexOf("*/", k + 2);
        k = end === -1 ? n : end + 2;
        continue;
      }

      wordAt.lastIndex = k;
      const name = wordAt.exec(source)?.[0];
      if (name !== undefined) {
        const isProperty = source[k - 1] === "." && source[k - 2] !== ".";
        slash = !isProperty && BEFORE_EXPRESSION.has(name) ? "regex" : "divide";
        // `for await (` opens the same kind of parenthesis as `for (`.
        word = isProperty ? "" : name === "await" && word === "for" ? "for" : name;
        k += name.length;
        continue;
      }
      const head = STATEMENT_HEADS.has(word);
      word = "";

      if (c === "'" || c === '"') {
        k = skipQuoted(k);
        slash = "divide";
      } else if (c === "`") {
        k = readTemplate(k);
        slash = "divide";
      } else if (c === "/") {
        let end = -1;
        if (slash === "regex") end = regexEnd(k);
        else if (slash === "ambiguous" && k >= notAmbiguousUntil) {
          end = regexEnd(k);
          if (end !== -1 && source[end] !== ".") {
            notAmbiguousUntil = end; // don't look ahead over the same text again
            end = -1;
          }
        }
        slash = end === -1 ? "regex" : "divide";
        k = end === -1 ? k + 1 : end;
      } else if ((c === "+" || c === "-") && next === c) {
        slash = "divide"; // `x++ / 2`; a regex can't follow a prefix `++`
        k += 2;
      } else if (c === "." && next === "." && source[k + 2] === ".") {
        slash = "regex";
        k += 3;
      } else if (c === "=" && next === ">") {
        slash = "regex";
        k += 2;
      } else {
        if (c === "(") parens.push(head);
        if (c === "{") depth++;
        if (c === "}" && --depth === 0 && inExpression) return k + 1;
        if (c === ")") slash = parens.pop() ? "regex" : "divide";
        else if (c === "}") slash = "ambiguous";
        else if (c === "]" || c === "<" || c === ">" || c === ".") slash = "divide";
        // TypeScript's `x!` is still a value; any other `!` is an operator.
        else if (!(c === "!" && slash === "divide" && /[\w$)\]]/.test(source[k - 1] ?? ""))) slash = "regex";
        k++;
      }
    }
    return n;
  };

  scanCode(0, false);
  return found.sort((a, b) => a.line - b.line);
}
