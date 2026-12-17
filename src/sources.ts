// Finds GraphQL documents in files: whole .graphql/.gql files, and queries written inline in
// JavaScript/TypeScript, the way Shopify's app template does it:
//
//   admin.graphql(`#graphql
//     query HomeProducts { products(first: 10) { nodes { id } } }`)
//
//   const QUERY = gql`query { ... } ${PRODUCT_FRAGMENT}`;
//
// A template string counts as GraphQL when it is tagged `gql`/`graphql`, or when its text
// starts with the `#graphql` marker comment. `${...}` placeholders are dropped: they almost
// always interpolate a fragment, and that fragment's own template string is collected too,
// so `...Name` still resolves.

import { extname } from "node:path";

export const GRAPHQL_EXTENSIONS = [".graphql", ".gql"];
export const CODE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

export interface Snippet {
  /** Where it came from: `file` for a .graphql file, `file:line` for an inline query. */
  label: string;
  text: string;
  /** True if `${...}` placeholders were removed from the template string. */
  hadPlaceholders: boolean;
}

export function isGraphqlFile(file: string): boolean {
  return GRAPHQL_EXTENSIONS.includes(extname(file).toLowerCase());
}

export function isCodeFile(file: string): boolean {
  return CODE_EXTENSIONS.includes(extname(file).toLowerCase());
}

/** The GraphQL documents in one file (empty if a code file has none). */
export function snippetsIn(file: string, text: string): Snippet[] {
  if (isGraphqlFile(file)) return [{ label: file, text, hadPlaceholders: false }];
  if (!isCodeFile(file)) return [];
  return templateStrings(text)
    .filter((t) => t.tagged || /^\s*#graphql\b/.test(t.body))
    .map((t) => ({ label: `${file}:${t.line}`, text: t.body, hadPlaceholders: t.hadPlaceholders }));
}

interface TemplateString {
  /** 1-based line of the opening backtick. */
  line: number;
  /** True for a tagged template: gql`...` or graphql`...`. */
  tagged: boolean;
  /** The text between the backticks, unescaped, with `${...}` removed. */
  body: string;
  hadPlaceholders: boolean;
}

/**
 * Every template string in a JS/TS source. A small scanner, not a full parser: it skips
 * comments and ordinary strings so a backtick inside them is not mistaken for a template,
 * and it handles nested templates inside `${...}`.
 */
export function templateStrings(source: string): TemplateString[] {
  const found: TemplateString[] = [];
  let i = 0;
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
    let hadPlaceholders = false;
    let k = start + 1;
    while (k < n) {
      const c = source[k];
      if (c === "\\") {
        body += source[k + 1] ?? "";
        k += 2;
      } else if (c === "`") {
        found.push({ line: lineAt(start), tagged, body, hadPlaceholders });
        return k + 1;
      } else if (c === "$" && source[k + 1] === "{") {
        hadPlaceholders = true;
        k = skipExpression(k + 2);
      } else {
        body += c;
        k++;
      }
    }
    return n; // unterminated: ignore
  };

  // Skips a `${ ... }` expression (which may contain strings and templates); returns the
  // index after its closing brace.
  const skipExpression = (start: number): number => {
    let depth = 1;
    let k = start;
    while (k < n && depth > 0) {
      const c = source[k];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === "'" || c === '"') {
        k = skipQuoted(k);
        continue;
      } else if (c === "`") {
        k = readTemplate(k);
        continue;
      }
      k++;
    }
    return k;
  };

  const skipQuoted = (start: number): number => {
    const quote = source[start];
    let k = start + 1;
    while (k < n && source[k] !== quote && source[k] !== "\n") k += source[k] === "\\" ? 2 : 1;
    return k + 1;
  };

  while (i < n) {
    const c = source[i];
    if (c === "/" && source[i + 1] === "/") {
      while (i < n && source[i] !== "\n") i++;
    } else if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
    } else if (c === "'" || c === '"') {
      i = skipQuoted(i);
    } else if (c === "`") {
      i = readTemplate(i);
    } else {
      i++;
    }
  }
  return found.sort((a, b) => a.line - b.line);
}
