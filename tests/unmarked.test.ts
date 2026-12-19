// Queries in JS/TS that carry no `#graphql` or gql marker. `check` used to drop them without a
// word, so an expensive one could pass CI. Now they are read when it's clear what they are, and
// warned about otherwise.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { snippetsIn } from "../src/sources.ts";

function check(source: string, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "qpc-unmarked-")), "a.ts");
  writeFileSync(file, source);
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(["check", file, ...args], { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const BIG = "products(first: 250) { nodes { id } }"; // 13 points
const MARKED = "const M = gql`query M { shop { name } }`;\n";

describe("unmarked queries that are read", () => {
  it.each([
    ["a template passed to admin.graphql()", `admin.graphql(\`query B { ${BIG} }\`);`],
    ["an anonymous query passed to admin.graphql()", `admin.graphql(\`{ ${BIG} }\`);`],
    ["a template on the line after graphql(", `admin.graphql(\n${" ".repeat(40)}\`query B { ${BIG} }\`,\n);`],
    ["a typed graphql<T>() call", `admin.graphql<Result>(\`query B { ${BIG} }\`);`],
    ["a quoted string passed to graphql()", `admin.graphql("query B { ${BIG} }");`],
    ["a quoted string with escaped newlines", `admin.graphql('query B {\\n${BIG}\\n}');`],
    ["a /* GraphQL */ comment", `const q = /* GraphQL */ \`query B { ${BIG} }\`;`],
    ["a /* GraphQL */ comment inside a call", `f(/* GraphQL */ \`{ ${BIG} }\`);`],
  ])("%s", (_name, source) => {
    const r = check(source, "--max", "5");
    expect(r.err).toContain("13 points, over budget of 5");
    expect(r.err).not.toContain("not checked");
    expect(r.code).toBe(1);
  });

  it("reports a syntax error in a graphql() call", () => {
    expect(check("admin.graphql(`query B { shop { `);").code).toBe(2);
  });

  it("ignores a graphql() argument that only interpolates a query or isn't one", () => {
    expect(snippetsIn("a.ts", "admin.graphql(`${QUERY}`); graphql('products');")).toEqual([]);
  });
});

describe("unmarked queries that are warned about", () => {
  it.each([
    ["a named query", `const q = \`query B { ${BIG} }\`;`],
    ["a query with variables", "const q = `\n  query ($n: Int!) { products(first: $n) { nodes { id } } }`;"],
    ["a query after a comment", `const q = \`# all products\n{ ${BIG} }\`;`],
    ["an anonymous query", `const q = \`{ ${BIG} }\`;`],
    ["a query with a ${...} page size", "const q = `{ products(first: ${n}) { nodes { id } } }`;"],
    ["a fragment", "const f = `fragment F on Product { id }`;"],
    ["a query after a mutation", `const q = \`mutation A { x { id } } query B { ${BIG} }\`;`],
    ["a quoted string", `const q = "query B { ${BIG} }";`],
    ["a query built by concatenation", `admin.graphql("query B { " + fields + " }");`],
    ["a template built by concatenation", "admin.graphql(`query B { shop { ` + fields + ` } }`);"],
    ["a query for another client", `client.request(\`query B { ${BIG} }\`);`],
  ])("%s", (_name, source) => {
    const r = check(MARKED + source);
    expect(r.err).toMatch(/^WARN .*a\.ts:2: looks like a GraphQL query, not checked\..*#graphql/);
    expect(r.out).toBe("1 query checked, 0 over budget (max 1000). 1 possible query not checked (see WARN).");
    expect(r.code).toBe(0);
  });

  it("lists them in --json", () => {
    const r = check(`${MARKED}const q = \`query B { ${BIG} }\`;`, "--json");
    expect(JSON.parse(r.out).unchecked).toEqual([expect.stringMatching(/a\.ts:2$/)]);
  });

  it("still exits 2 when nothing could be checked, and says why", () => {
    const r = check(`const q = \`query B { ${BIG} }\`;`);
    expect(r.code).toBe(2);
    expect(r.err).toContain("a.ts:1: looks like a GraphQL query, not checked");
    expect(r.err).toContain("No GraphQL queries found");
  });

  it.each([
    ["prose", "const s = `query the database { now }`;"],
    ["a message", 'const s = "query failed";'],
    ["JSON", `const s = '{"products": {"first": 1}}';`],
    ["a braced word", 'const s = "{ value }";'],
    ["CSS", "const s = `{ color: red; }`;"],
    ["a mutation, which is never priced", "const s = `mutation A { productDelete { id } }`;"],
    ["a query in a comment", `// \`query B { ${BIG} }\``],
  ])("stays quiet about %s", (_name, source) => {
    const r = check(MARKED + source);
    expect(r.err).toBe("");
    expect(r.out).toBe("1 query checked, 0 over budget (max 1000).");
  });
});
