// Runs the CLI function directly (no shell) and checks exit codes and output.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandPatterns, runCli } from "../src/cli.ts";

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Writes queries into a fresh temp folder and returns their paths. */
function tempQueries(files: Record<string, string>): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "qpc-"));
  const paths: Record<string, string> = {};
  for (const [name, text] of Object.entries(files)) {
    paths[name] = join(dir, name);
    writeFileSync(paths[name], text);
  }
  return paths;
}

const cheap = `query Cheap { shop { name } }`; // 1 point
const medium = `query Medium { products(first: 10) { nodes { id } } }`; // 2 + 4 x 1 = 6 points
// Three nested connections of 250: estimated 1,729 points, over Shopify's limit.
const huge = `query Huge { products(first: 250) { nodes { variants(first: 250) { nodes { metafields(first: 250) { nodes { id } } } } } } }`;

describe("qpc estimate", () => {
  it("prints the total and the most expensive paths", () => {
    const f = tempQueries({ "m.graphql": medium });
    const r = run("estimate", f["m.graphql"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(Medium): 6 points");
    expect(r.out).toMatch(/6 {2}products/);
  });

  it("prints JSON with --json", () => {
    const f = tempQueries({ "m.graphql": medium });
    const r = run("estimate", f["m.graphql"]!, "--json");
    const parsed = JSON.parse(r.out);
    expect(parsed[0].estimates[0].total).toBe(6);
  });

  it("prints warnings for guessed page sizes", () => {
    const f = tempQueries({ "v.graphql": `query ($n: Int) { products(first: $n) { nodes { id } } }` });
    expect(run("estimate", f["v.graphql"]!).out).toContain("warning:");
  });

  it("works on the shipped examples folder", () => {
    const r = run("estimate", "examples/queries");
    expect(r.code).toBe(0);
    expect(r.out).toContain("ShopInfo");
  });
});

describe("qpc check", () => {
  it("exits 0 when every query is within budget", () => {
    const f = tempQueries({ "a.graphql": cheap, "b.graphql": medium });
    const r = run("check", f["a.graphql"]!, f["b.graphql"]!, "--max", "6");
    expect(r.code).toBe(0);
    expect(r.out).toContain("2 queries checked, 0 over budget (max 6)");
  });

  it("exits 1 and names the query that is over budget", () => {
    const f = tempQueries({ "a.graphql": cheap, "b.graphql": medium });
    const r = run("check", f["a.graphql"]!, f["b.graphql"]!, "--max", "5");
    expect(r.code).toBe(1);
    expect(r.err).toContain("FAIL");
    expect(r.err).toContain("(Medium): 6 points, over budget of 5");
    expect(r.err).not.toContain("Cheap");
  });

  it("flags Shopify's hard 1,000 point limit even with a higher budget", () => {
    const f = tempQueries({ "h.graphql": huge });
    const r = run("check", f["h.graphql"]!, "--max", "100000");
    expect(r.code).toBe(1);
    expect(r.err).toContain("hard limit of 1000");
  });

  it("defaults the budget to 1,000", () => {
    const f = tempQueries({ "b.graphql": medium });
    expect(run("check", f["b.graphql"]!).out).toContain("(max 1000)");
  });

  it("reports failures as JSON with --json", () => {
    const f = tempQueries({ "b.graphql": medium });
    const r = run("check", f["b.graphql"]!, "--max", "5", "--json");
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).failures[0].total).toBe(6);
  });

  it("checks the shipped examples: two are over a budget of 50", () => {
    const r = run("check", "examples/queries", "--max", "50");
    expect(r.code).toBe(1);
    expect(r.err).toContain("RecentOrders"); // 56 points
    expect(r.err).toContain("EverythingEverywhere"); // over the 1,000 limit
    expect(r.err).not.toContain("ProductsWithVariants"); // 30 points
  });
});

describe("usage and input errors exit 2", () => {
  it("no command", () => expect(run().code).toBe(2));
  it("unknown command", () => expect(run("price", "x.graphql").code).toBe(2));
  it("bad --max", () => {
    const f = tempQueries({ "a.graphql": cheap });
    expect(run("check", f["a.graphql"]!, "--max", "lots").code).toBe(2);
  });
  it("no matching files", () => expect(run("estimate", "nothing/*.graphql").code).toBe(2));
  it("missing file", () => expect(run("estimate", "does-not-exist.graphql").err).toContain("does-not-exist"));
  it("syntax error", () => {
    const f = tempQueries({ "bad.graphql": "{ shop { " });
    const r = run("estimate", f["bad.graphql"]!);
    expect(r.code).toBe(2);
    expect(r.err).toContain("bad.graphql");
  });
  it("--help exits 0", () => expect(run("--help").code).toBe(0));
});

describe("expandPatterns", () => {
  it("expands globs and directories, sorted and de-duplicated", () => {
    const files = expandPatterns(["examples/queries/*.graphql", "examples/queries"]);
    expect(files.length).toBe(4);
    expect(files).toEqual([...files].sort());
  });
});

describe("review fixes", () => {
  it("--max must be digits only (an empty value is an error, not 0)", () => {
    const f = tempQueries({ "a.graphql": cheap });
    expect(run("check", f["a.graphql"]!, "--max", "").code).toBe(2);
    expect(run("check", f["a.graphql"]!, "--max", "1.5").code).toBe(2);
  });

  it("a glob that matches nothing is an error, even next to a real file", () => {
    const f = tempQueries({ "a.graphql": cheap });
    const r = run("check", f["a.graphql"]!, "app/grpahql/**/*.graphql");
    expect(r.code).toBe(2);
    expect(r.err).toContain("grpahql");
  });

  it("globs only pick .graphql files", () => {
    expect(run("estimate", "examples/**").code).toBe(0);
  });

  it("uses fragments from other files and skips fragment-only files", () => {
    const f = tempQueries({
      "fragments.graphql": `fragment P on Product { title featuredImage { url } }`,
      "q.graphql": `query Q { product(id: "1") { ...P } }`,
    });
    const r = run("estimate", f["fragments.graphql"]!, f["q.graphql"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(Q): 2 points");
    expect(r.out).not.toContain("fragments.graphql");
  });

  it("check prices variables at their worst case and explains why", () => {
    const f = tempQueries({ "v.graphql": `query V($n: Int = 5) { products(first: $n) { nodes { id } } }` });
    // estimate uses the default (5 -> 2 + 3 = 5); check assumes 250 (2 + 11 = 13)
    expect(run("estimate", f["v.graphql"]!).out).toContain("(V): 5 points");
    const r = run("check", f["v.graphql"]!, "--max", "10");
    expect(r.code).toBe(1);
    expect(r.err).toContain("13 points");
    expect(r.err).toContain("warning:");
  });
});

describe("real-app fixes (v0.2.0)", () => {
  const mutation = `mutation UpdateProduct($input: ProductInput!) { productUpdate(input: $input) { product { id } } }`;

  it("skips mutations instead of failing, and still prices the queries next to them", () => {
    const f = tempQueries({ "q.graphql": medium, "m.graphql": mutation });
    const r = run("check", f["q.graphql"]!, f["m.graphql"]!, "--max", "300");
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 query checked, 0 over budget (max 300). Skipped 1 mutation");
  });

  it("estimate lists skipped mutations by name", () => {
    const f = tempQueries({ "m.graphql": mutation });
    const r = run("estimate", f["m.graphql"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(UpdateProduct): skipped (mutation; qpc prices queries only)");
  });

  it("a query and a mutation in the same file: the query is priced", () => {
    const f = tempQueries({ "both.graphql": `${medium}\n${mutation}` });
    const r = run("estimate", f["both.graphql"]!);
    expect(r.out).toContain("(Medium): 6 points");
    expect(r.out).toContain("(UpdateProduct): skipped");
  });

  it("check --json lists skipped operations", () => {
    const f = tempQueries({ "q.graphql": medium, "m.graphql": mutation });
    const json = JSON.parse(run("check", f["q.graphql"]!, f["m.graphql"]!, "--json").out);
    expect(json.checked).toBe(1);
    expect(json.skipped).toEqual([{ query: expect.stringContaining("(UpdateProduct)"), operation: "mutation" }]);
  });

  it("reads #graphql queries written inline in a .tsx route (Shopify app template style)", () => {
    const f = tempQueries({
      "route.tsx": [
        `import { authenticate } from "../shopify.server";`,
        `export async function loader({ request }) {`,
        `  const { admin } = await authenticate.admin(request);`,
        "  const res = await admin.graphql(`#graphql",
        `    query HomeProducts { products(first: 10) { nodes { id title } } }\`);`,
        `  return res.json();`,
        `}`,
      ].join("\n"),
    });
    const r = run("estimate", f["route.tsx"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("route.tsx:4 (HomeProducts): 6 points");
  });

  it("reads gql-tagged templates, resolving a fragment interpolated with ${...}", () => {
    const f = tempQueries({
      "queries.ts": [
        "const CARD = gql`fragment Card on Product { title featuredImage { url } }`;",
        "export const Q = gql`",
        '  query One { product(id: "1") { ...Card } }',
        "  ${CARD}",
        "`;",
      ].join("\n"),
    });
    const r = run("estimate", f["queries.ts"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("queries.ts:2 (One): 2 points");
  });

  it("ignores ordinary template strings and backticks inside comments and strings", () => {
    const f = tempQueries({
      "util.ts": [
        "// a comment with a ` backtick",
        "const s = 'it`s fine';",
        "const msg = `hello ${name}`;",
        "const q = /* graphql */ `#graphql",
        "  query Shop { shop { name } }`;",
      ].join("\n"),
    });
    const r = run("estimate", f["util.ts"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("util.ts:4 (Shop): 1 point");
    expect(r.out).not.toContain("hello");
  });

  it("skips (with a note) an inline query that can't be read without its ${...} values", () => {
    const f = tempQueries({
      "dyn.ts": "const q = gql`query D { products(first: ${n}) { nodes { id } } }`;\nconst ok = gql`query Ok { shop { name } }`;",
    });
    const r = run("estimate", f["dyn.ts"]!);
    expect(r.code).toBe(0);
    expect(r.out).toContain("(Ok): 1 point");
    expect(r.err).toContain("note: ");
    expect(r.err).toContain("dyn.ts:1");
  });

  it("a folder is searched for .graphql, .gql and JS/TS files but not node_modules", () => {
    const dir = mkdtempSync(join(tmpdir(), "qpc-dir-"));
    mkdirSync(join(dir, "routes"));
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "a.graphql"), cheap);
    writeFileSync(join(dir, "b.gql"), medium);
    writeFileSync(join(dir, "routes", "r.ts"), "const q = `#graphql\nquery R { shop { name } }`;");
    writeFileSync(join(dir, "node_modules", "pkg", "x.graphql"), huge);
    const r = run("check", dir, "--max", "300");
    expect(r.code).toBe(0);
    expect(r.out).toContain("3 queries checked");
  });

  it("a folder with files but no queries is an error, not a silent pass", () => {
    const f = tempQueries({ "plain.ts": "export const x = 1;" });
    const r = run("check", f["plain.ts"]!);
    expect(r.code).toBe(2);
    expect(r.err).toContain("No GraphQL queries found");
  });

  it("with --schema, a misspelled field is an error instead of being priced", () => {
    const f = tempQueries({ "typo.graphql": `query Typo { prodcts(first: 10) { nodes { id } } }` });
    const r = run("estimate", f["typo.graphql"]!, "--schema", "fixtures/schema.json");
    expect(r.code).toBe(2);
    expect(r.err).toContain('Cannot query field "prodcts"');
    expect(r.err).toContain("not in the --schema");
  });

  it("with --schema, valid queries using fragments from another file still pass", () => {
    const f = tempQueries({
      "frag.graphql": `fragment P on Product { title }`,
      "q.graphql": `query Q { product(id: "1") { ...P } }`,
    });
    expect(run("estimate", f["frag.graphql"]!, f["q.graphql"]!, "--schema", "fixtures/schema.json").code).toBe(0);
  });

  it("an unknown fragment says how to fix it", () => {
    const f = tempQueries({ "q.graphql": `query Q { product(id: "1") { ...Missing } }` });
    expect(run("estimate", f["q.graphql"]!).err).toContain("pass that file or its folder too");
  });

  it("--version prints the package version", () => {
    const r = run("--version");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
