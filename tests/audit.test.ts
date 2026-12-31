// Ways a query used to look checked when it wasn't: a dropped ${...}, a query skipped because it
// couldn't be read, a field nobody measured, and fragments that expand without end.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { estimateQuery } from "../src/estimate.ts";
import { MAX_EXPANDED_SELECTIONS, parseQuery } from "../src/parse.ts";
import { loadSchema } from "../src/schema.ts";
import { UNMEASURED_FIELDS } from "../src/unmeasured.ts";

const SCHEMA = ["--schema", "fixtures/schema.json"];

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Runs a command on one a.ts file with this source. */
function runOn(command: "check" | "estimate", source: string, ...args: string[]) {
  const file = join(mkdtempSync(join(tmpdir(), "qpc-audit-")), "a.ts");
  writeFileSync(file, source);
  return run(command, file, ...args);
}

const OK = "const ok = gql`query Ok { shop { name } }`;\n";
const DROPPED = "const a = gql`query A { products(first: 100) { nodes { id ${FIELDS} } } }`;";
const UNREADABLE = "const d = gql`query D { products(first: ${n}) { nodes { id } } }`;";

describe("a ${...} dropped from inside a query", () => {
  it("check lists the query as not checked, with its line and the reason, and exits 2", () => {
    for (const extra of [[], SCHEMA]) {
      const r = runOn("check", OK + DROPPED, "--max", "20", ...extra);
      expect(r.code).toBe(2);
      expect(r.err).toMatch(/^UNCHECKED .*a\.ts:2 \(A\): .*\$\{\.\.\.\}.*11 points/m);
      expect(r.err).toContain("1 query checked, 0 over budget (max 20). 1 query not checked (see UNCHECKED).");
    }
  });

  it("check --json lists it too, apart from lookalike strings", () => {
    const r = runOn("check", `${OK}${DROPPED}\nconst x = "query X { shop { name } }";`, "--json");
    expect(r.code).toBe(2);
    const json = JSON.parse(r.out);
    expect(json.checked).toBe(1);
    expect(json.uncheckedQueries).toEqual([
      { query: expect.stringMatching(/a\.ts:2 \(A\)$/), reason: expect.stringContaining("${...}"), file: expect.stringMatching(/a\.ts$/), line: 2, operation: "A" },
    ]);
    expect(json.unchecked).toEqual([expect.stringMatching(/a\.ts:3$/)]);
  });

  it("estimate still prices it, with a warning", () => {
    const r = runOn("estimate", DROPPED);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(A): 11 points");
    expect(r.out).toMatch(/warning: incomplete: .*may be too low/);
    expect(JSON.parse(runOn("estimate", DROPPED, "--json").out)[0].estimates[0].warnings).toHaveLength(1);
  });

  it.each([
    ["after other arguments", "gql`query A { products(first: 5, reverse: true ${ARGS}) { nodes { id } } }`"],
    ["right after a string", 'gql`query A { products(first: 5, query: "x"${ARGS}) { nodes { id } } }`'],
    ["in a string and in the fields", 'gql`query A { product(id: "${id}") { id ${F} } }`'],
    ["next to other arguments", "gql`query A { products(first: 5, ${ARGS}) { nodes { id } } }`"],
    ["in variable definitions", "gql`query A($id: ID!, ${VARS}) { product(id: $id) { id } }`"],
    ["after a brace inside a string", 'gql`query A { products(first: 5, query: "}}}") { nodes { id ${F} } } }`'],
    ["after a brace in a comment", "gql`query A { # }\n shop { name ${F} } }`"],
    ["after a parenthesis in a block string", 'gql`query A { products(first: 5, query: """)}}""" ${X}) { nodes { id } } }`'],
    ["in a #graphql template", "`#graphql\nquery A { shop { name ${F} } }`"],
    ["in a template passed to graphql()", "admin.graphql(`query A { shop { name ${F} } }`)"],
  ])("counts as incomplete %s", (_name, source) => {
    expect(runOn("check", source).code).toBe(2);
  });

  it.each([
    ["at the end of the query", "query Q { products(first: 5) { nodes { ...F } } } ${F}"],
    ["before the query", "${F}\nquery Q { products(first: 5) { nodes { ...F } } }"],
    ["between two queries", "query Q { products(first: 5) { nodes { ...F } } } ${F} query R { shop { name } }"],
    ["after unbalanced braces in a string", 'query Q { products(first: 5, query: "{((") { nodes { ...F } } } ${F}'],
  ])("is fine for a fragment definition %s", (_name, query) => {
    const source = `const F = gql\`fragment F on Product { id }\`;\nconst q = gql\`${query}\`;`;
    for (const extra of [[], SCHEMA]) {
      const r = runOn("check", source, ...extra);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    }
    expect(runOn("estimate", source).out).not.toContain("warning");
  });

  it.each([
    ["part of an ID", 'gql`query A { product(id: "gid://shopify/Product/${id}") { id } }`'],
    ["a whole string", 'gql`query A { product(id: "${id}") { id } }`'],
    ["a search", 'gql`query A { products(first: 5, query: "tag:${tag} (${x})") { nodes { id } } }`'],
    ["a block string", 'gql`query A { products(first: 5, query: """${q}""") { nodes { id } } }`'],
  ])("is fine inside a quoted string, whose text doesn't change the cost: %s", (_name, source) => {
    for (const extra of [[], SCHEMA]) {
      const r = runOn("check", source, ...extra);
      expect(r.err).toBe("");
      expect(r.code).toBe(0);
    }
    expect(runOn("estimate", source).out).not.toContain("warning");
  });

  it("applies when the ${...} is in a fragment the query uses, directly or not", () => {
    const source = [
      "const F = gql`fragment F on Product { id ${MORE} }`;",
      "const G = gql`fragment G on Product { ...F } ${F}`;",
      "const q = gql`query Q { product(id: 1) { ...G } } ${G}`;",
    ].join("\n");
    const r = runOn("check", source);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/UNCHECKED .*a\.ts:3 \(Q\): .*fragment "F" \(.*a\.ts:1\)/);
    expect(runOn("estimate", source).out).toMatch(/warning: incomplete: .*fragment "F"/);
  });

  it("only affects the queries that contain or use it", () => {
    const source = [
      "const F = gql`fragment Unused on Product { id ${MORE} } fragment F on Product { id }`;",
      "const q = gql`query Q { product(id: 1) { ...F } } query A { shop { name ${X} } } mutation M { x { id ${Y} } }`;",
    ].join("\n");
    const json = JSON.parse(runOn("check", source, "--json").out);
    expect(json.checked).toBe(1);
    expect(json.uncheckedQueries.map((u: { query: string }) => u.query)).toEqual([expect.stringMatching(/a\.ts:2 \(A\)$/)]);
    const mutation = "const m = gql`mutation M { x { id ${Y} } }`;";
    expect(runOn("check", OK + mutation).code).toBe(0);
  });
});

describe("a query that can't be read without its ${...}", () => {
  it("fails check next to a query that passes, and is in the summary", () => {
    const r = runOn("check", OK + UNREADABLE);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/^UNCHECKED .*a\.ts:2: .*Syntax Error/m);
    expect(r.err).toContain("1 query checked, 0 over budget (max 1000). 1 query not checked (see UNCHECKED).");
  });

  it("is in --json with the reason", () => {
    const json = JSON.parse(runOn("check", OK + UNREADABLE, "--json").out);
    expect(json.checked).toBe(1);
    expect(json.unchecked).toEqual([]);
    expect(json.uncheckedQueries).toEqual([
      { query: expect.stringMatching(/a\.ts:2$/), reason: expect.stringContaining("Syntax Error"), file: expect.stringMatching(/a\.ts$/), line: 2, operation: null },
    ]);
  });

  it("--format github makes it an error on the query's line, and prints nothing on stderr", () => {
    const r = runOn("check", `${OK}${DROPPED}\n${UNREADABLE}`, "--format", "github");
    expect(r.code).toBe(2);
    expect(r.err).toBe("");
    expect(r.out).toMatch(/^::error file=.*a\.ts,line=2,title=Query not checked::A: .*11 points/m);
    expect(r.out).toMatch(/^::error file=.*a\.ts,line=3,title=Query not checked::query: can't read it/m);
    expect(r.out).toContain("2 queries not checked (see the errors).");
  });

  it("is reported the same way when it is the only query", () => {
    const r = runOn("check", UNREADABLE, "--json");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).uncheckedQueries).toHaveLength(1);
  });

  it("exits 2 even when another query is over budget, which is still reported", () => {
    const r = runOn("check", `const b = gql\`{ products(first: 50) { nodes { id } } }\`;\n${UNREADABLE}`, "--max", "5");
    expect(r.code).toBe(2);
    expect(r.err).toContain("FAIL");
    expect(r.err).toContain("UNCHECKED");
  });

  it("a query using an unreadable fragment is in --json too", () => {
    const source = "const F = gql`fragment F on Product { variants(first: ${n}) { nodes { id } } }`;\nconst q = gql`query Q { product(id: 1) { ...F } } ${F}`;";
    const r = runOn("check", source, "--json");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).uncheckedQueries).toEqual([
      { query: expect.stringMatching(/a\.ts:2$/), reason: expect.stringMatching(/Fragment "F" .*can't be read/), file: expect.stringMatching(/a\.ts$/), line: 2, operation: null },
    ]);
    expect(runOn("estimate", source).code).toBe(2);
  });

  it.each([
    ["mutation", "mutation M { tagsAdd(id: ${id}) { node { id } } }"],
    ["fragment no query uses", "fragment F on Product { variants(first: ${n}) { nodes { id } } }"],
  ])("does not fail on an unreadable %s, which isn't a query to check", (_name, text) => {
    const r = runOn("check", `${OK}const m = gql\`${text}\`;`);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/^note: .*a\.ts:2/);
  });

  it.each([
    ["a mutation", "mutation M { tagsAdd(id: ${id}) { node { id } } } # next\n query Q { shop { name } }"],
    ["a fragment", "fragment F on Shop { x(first: ${n}) } { shop { ...F } }"],
  ])("fails when a query follows %s in the same unreadable template", (_name, text) => {
    expect(runOn("check", `${OK}const m = gql\`${text}\`;`).code).toBe(2);
  });

  it("a string that only looks like a query still only warns", () => {
    const r = runOn("check", `${OK}const x = \`query X { products(first: \${n}) { nodes { id \${F} } } }\`;`);
    expect(r.code).toBe(0);
    expect(r.err).toMatch(/^WARN .*a\.ts:2: looks like/);
    expect(r.out).toBe("1 query checked, 0 over budget (max 1000). 1 possible query not checked (see WARN).");
  });
});

describe("fragments that expand without end", () => {
  /** `levels` fragments that each use the next one twice, so the last is reached 2^levels times. */
  const fanOut = (levels: number, use: (next: string) => string, leaf = "id") =>
    [
      '{ product(id: "1") { ...F0 } }',
      ...Array.from({ length: levels }, (_, i) => `fragment F${i} on Product { ${use(`...F${i + 1}`)} }`),
      `fragment F${levels} on Product { ${leaf} }`,
    ].join("\n");
  const via = (alias: string, next: string) => `${alias}: variants(first: 1) { nodes { product { ${next} } } }`;

  it.each([
    ["side by side", fanOut(24, (n) => `${n} ${n}`)],
    ["under two aliases", fanOut(24, (n) => `${via("a", n)} ${via("b", n)}`)],
    ["under the same field", fanOut(24, (n) => `${via("a", n)} ${via("a", n)}`)],
    ["ending in a skipped field", fanOut(24, (n) => `${n} ${n}`, "id @skip(if: true)")],
  ])("stops with a clear error, in under 2 seconds: %s", { retry: 2 }, (_name, query) => {
    for (const extra of [[], SCHEMA]) {
      const start = performance.now();
      const r = run("check", "--query", query, ...extra);
      expect(performance.now() - start).toBeLessThan(2000);
      expect(r.code).toBe(2);
      expect(r.err).toContain("--query: The query expands to more than 50,000 fields");
    }
  });

  it("allows a query right up to the cap", () => {
    // One field holding the rest: 1 + (cap - 1) aliases.
    const aliases = (n: number) => `{ shop { ${Array.from({ length: n }, (_, i) => `a${i}: name`).join(" ")} } }`;
    expect(parseQuery(aliases(MAX_EXPANDED_SELECTIONS - 1))[0]!.fields[0]!.children).toHaveLength(MAX_EXPANDED_SELECTIONS - 1);
    expect(() => parseQuery(aliases(MAX_EXPANDED_SELECTIONS))).toThrow(/expands to more than/);
  });
});

describe("fields that were never measured", () => {
  const schema = loadSchema("fixtures/schema.json");

  it("the list matches the fields the sweep skipped", () => {
    const sweep = JSON.parse(readFileSync("fixtures/sweep.json", "utf8")) as { skipped: { field: string }[] };
    expect([...UNMEASURED_FIELDS].sort()).toEqual(sweep.skipped.map((s) => s.field).sort());
  });

  it("check warns about one on a passing query, keeps the price and exits 0", () => {
    for (const extra of [[], SCHEMA]) {
      const r = run("check", "--query", "{ n: blogsCount { count } }", "--max", "1", ...extra);
      expect(r.code).toBe(0);
      expect(r.err).toMatch(/^WARN --query: n: .*blogsCount.*never measured/);
      const json = JSON.parse(run("check", "--json", "--query", "{ blogsCount { count } }", ...extra).out);
      expect(json.warnings).toMatchObject([{ query: "--query", warnings: [expect.stringContaining("never measured")] }]);
    }
  });

  it("--format github doesn't say Shopify will reject it", () => {
    const r = run("check", "--format", "github", "--query", "{ blogsCount { count } }");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^::warning file=--query,line=1,title=Price is a guess::.*never measured/m);
    expect(r.out).not.toContain("likely reject");
  });

  it("estimate and failing queries show it once", () => {
    expect(run("estimate", "--query", "{ blogsCount { count } }").out.match(/never measured/g)).toHaveLength(1);
    const r = run("check", "--max", "0", "--query", "{ blogsCount { count } }");
    expect(r.code).toBe(1);
    expect(r.err.match(/never measured/g)).toHaveLength(1);
  });

  it("with a schema, matches by type; without one, only at the top level", () => {
    const nested = "{ currentAppInstallation { revenueAttributionRecords(first: 1) { nodes { id } } } }";
    expect(estimateQuery(nested, { schema })[0]!.unmeasured).toHaveLength(1);
    expect(estimateQuery(nested)[0]!.unmeasured).toEqual([]);
    // The same names below the top level could be any type's field, so without a schema: silence.
    const reused = '{ shop { page { id } } a: product(id: "1") { menu { id } } }';
    expect(estimateQuery(reused)[0]!.unmeasured).toEqual([]);
    expect(estimateQuery("{ productsCount { count } }", { schema })[0]!.unmeasured).toEqual([]);
  });

  it("finds one selected through a fragment on QueryRoot", () => {
    const q = "{ ...R } fragment R on QueryRoot { blogsCount { count } }";
    expect(estimateQuery(q)[0]!.unmeasured).toHaveLength(1);
    expect(estimateQuery(q, { schema })[0]!.unmeasured).toHaveLength(1);
  });
});
