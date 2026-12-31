// The JS/TS template-string scanner: which templates count as GraphQL, and the line each is on
// (results point at `file:line`, so a wrong line sends people to the wrong query).
import { describe, expect, it } from "vitest";
import { snippetsIn, templateStrings } from "../src/sources.ts";

describe("templateStrings", () => {
  it("reports the line of each opening backtick", () => {
    const source = ["`a`", "", "const q = gql`", "  query { shop { name } }", "`;", "x(`b`)"].join("\n");
    expect(templateStrings(source).map((t) => [t.line, t.body.trim()])).toEqual([
      [1, "a"],
      [3, "query { shop { name } }"],
      [6, "b"],
    ]);
  });

  it("gives a template nested inside ${...} its own line", () => {
    const source = ["const Q = gql`", "  query { ...F }", "  ${gql`", "    fragment F on Shop { name }", "  `}", "`;"].join("\n");
    const found = templateStrings(source);
    expect(found.map((t) => t.line)).toEqual([1, 3]);
    expect(found[0]!.hadPlaceholders).toBe(true);
    expect(found[1]!.body).toContain("fragment F on Shop");
  });

  it("counts lines the same with Windows line endings", () => {
    const source = "// one\r\n// two\r\nconst q = gql`{ shop { name } }`;\r\n";
    expect(templateStrings(source).map((t) => t.line)).toEqual([3]);
  });

  // Timed tests retry: one busy moment on the machine passes, a real slowdown fails every try.
  it("stays fast on a large file with many templates", { retry: 2 }, () => {
    const chunk = "const x = 1;\n".repeat(20) + "const Q = gql`query { shop { name } }`;\n";
    const source = chunk.repeat(2000);
    const start = performance.now();
    const found = templateStrings(source);
    expect(found).toHaveLength(2000);
    expect(found.at(-1)!.line).toBe(2000 * 21);
    // Was quadratic (about 1 s here); now linear. The bound is loose so slow CI machines pass.
    expect(performance.now() - start).toBeLessThan(500);
  });
});

// Anything the scanner misreads as an opening quote or backtick hides the queries after it, so
// each case puts a query after the tricky line and checks it is still found, on the right line.
describe("regex literals, division and JSX", () => {
  const QUERY = "gql`{ shop { name } }`";
  const linesFound = (source: string) => snippetsIn("a.tsx", source).map((s) => Number(s.label.split(":")[1]));

  it.each([
    ["a backtick", "s.replace(/`/g, '');"],
    ["a double quote", 's.replace(/"/g, "");'],
    ["a slash inside a character class", "s.replace(/[/`]/g, '');"],
    ["a bracket and a slash escaped", "s.replace(/\\[\\/`/g, '');"],
    ["an escaped bracket inside a class", "s.replace(/[\\]/`]/g, '');"],
    ["after return", "function f() { return /`/; }"],
    ["after =", "const re = /`/gi;"],
    ["after a comma", "f(a, /`/);"],
    ["after =>", "const f = () => /`/;"],
    ["after !", "if (!/`/.test(s)) f();"],
    ["after &&", "a && /`/.test(s);"],
    ["after an if condition", "if (f(a)) /`/.test(s);"],
    ["after a for await header", "for await (const x of y) /`/.test(x);"],
    ["after a block", "if (a) { b(); } /`/.test(s);"],
    ["after a comment", "x = /* ` */ /`/;"],
    ["after a spread", "f(.../`/.exec(s));"],
    ["at the start of the file", "/`/.test(s);"],
  ])("skips a regex: %s", (_name, line) => {
    expect(linesFound(`${line}\n\nconst Q = ${QUERY};`)).toEqual([3]);
    expect(linesFound(`${line} const Q = ${QUERY};`)).toEqual([1]);
    expect(linesFound(`const s = \`\${(() => { ${line}\n })()}\`;\nconst Q = ${QUERY};`)).toEqual([3]);
  });

  it.each([
    ["identifiers", "a / b"],
    ["postfix ++", "x++ / 2"],
    ["postfix --", "x-- / 2"],
    ["an index", "arr[0] / 2"],
    ["a closing parenthesis", "(a + b) / 2"],
    ["a call named like a keyword", "o.if(a) / 2"],
    ["a property named like a keyword", "o.return / 2"],
    ["a non-null assertion", "x! / 2"],
    ["a number", "10 / 2"],
    ["a string", "'10' / 2"],
    ["a template", "`10` / 2"],
    ["an object literal", "{ a: 1 } / 2"],
  ])("does not take division for a regex: %s", (_name, expression) => {
    // Read as a regex, the first slash would run to the second one and swallow the query.
    expect(linesFound(`f(${expression}, ${QUERY}, 1 / 2);`)).toEqual([1]);
    expect(linesFound(`\`\${f(${expression}, ${QUERY}, 1 / 2)}\``)).toEqual([1]);
  });

  it.each([
    ["closing tags", `<b>{f(${QUERY})}</b>`],
    ["self-closing tags", `<br /><A q={${QUERY}} /><A b="c" /><A {...p} />`],
    ["a slash between expressions", `<b>{a} / {f(${QUERY})} / {c}</b>`],
    ["a slash as text", `<b>/</b>{f(${QUERY})}<b>/ month</b>`],
    ["an apostrophe in text", `<p>Don't {f(${QUERY})}</p>`],
    ["a double quote in text", `<p>5" {f(${QUERY})}</p>`],
  ])("reads past JSX: %s", (_name, jsx) => {
    expect(linesFound(`const a = ${jsx};\nconst Q = ${QUERY};`)).toEqual([1, 2]);
  });

  it("keeps a multi-line query that opens after an apostrophe in JSX text", () => {
    expect(linesFound(`<p>Don't {f(gql\`\n{ shop { name } }\`)}</p>\nconst Q = ${QUERY};`)).toEqual([1, 3]);
  });

  it("skips backticks, quotes and braces in comments, also inside ${...}", () => {
    const source = ["// it's a `", "/* ` \" */", "const a = `${/* ` } */ b // ` }", "}`;", `const Q = ${QUERY};`].join("\n");
    expect(linesFound(source)).toEqual([5]);
  });

  it("keeps strings that continue on the next line in one piece", () => {
    for (const eol of ["\n", "\r\n"]) {
      expect(linesFound(`const a = 'one \\${eol}two \`';${eol}const Q = ${QUERY};`)).toEqual([3]);
    }
  });

  it.each([["/[", "("], ["\\'", ""], ["(/a", ""], ["a / b; ", ""], ["if (", ""], ["} /", ""]])(
    "stays linear on one long line of %j",
    { retry: 2 },
    (chunk, prefix) => {
      const start = performance.now();
      templateStrings(prefix + chunk.repeat(200_000));
      // Rescanning the line at every slash or quote would take many seconds here.
      expect(performance.now() - start).toBeLessThan(1000);
    },
  );
});

describe("snippetsIn", () => {
  it("keeps tagged templates and #graphql templates, and drops ordinary ones", () => {
    const source = [
      "const a = `hello ${name}`;",
      "const b = gql`{ shop { name } }`;",
      "admin.graphql(`#graphql",
      "  query Home { shop { id } }`);",
      "const c = `#graphqlish not a marker`;",
    ].join("\n");
    expect(snippetsIn("app/route.tsx", source).map((s) => s.label)).toEqual(["app/route.tsx:2", "app/route.tsx:3"]);
  });

  it("reads a .graphql file whole, and ignores other extensions", () => {
    expect(snippetsIn("q.graphql", "{ shop { name } }")).toEqual([
      { label: "q.graphql", text: "{ shop { name } }", hadPlaceholders: false },
    ]);
    expect(snippetsIn("notes.md", "const b = gql`{ shop { name } }`;")).toEqual([]);
  });
});
