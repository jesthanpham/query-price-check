// Ways `qpc check` used to pass when it shouldn't: a same-named fragment from another file,
// invalid GraphQL under --schema, hidden rejection warnings, and paths with brackets.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandPatterns, runCli } from "../src/cli.ts";

const SCHEMA = ["--schema", "fixtures/schema.json"];

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** Writes files into a fresh temp folder and returns the folder. */
function tempDir(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "qpc-safety-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

const EXPENSIVE = "fragment Fields on Product { variants(first: 100) { nodes { metafields(first: 50) { nodes { id } } } } }";
const CHEAP = "fragment Fields on Product { id }";
const QUERY = "query Q { products(first: 50) { nodes { ...Fields } } }";
const inline = (fragment: string, query: string) =>
  `const F = gql\`${fragment}\`;\nexport const Q = gql\`${query} \${F}\`;\n`;

describe("same-named fragments in different files", () => {
  it("each file's query uses its own file's fragment, whatever the file order", () => {
    for (const [a, b] of [["a.ts", "b.ts"], ["z.ts", "b.ts"]] as const) {
      const dir = tempDir({ [a]: inline(EXPENSIVE, QUERY), [b]: inline(CHEAP, QUERY) });
      const r = run("check", dir, "--max", "50");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`${a}:2 (Q): 653 points`);
      expect(r.err).toContain("2 queries checked, 1 over budget");
    }
  });

  it("a fragment in the query's own document wins over one in the same file", () => {
    const dir = tempDir({ "a.ts": `const F = gql\`${EXPENSIVE}\`;\nconst Q = gql\`${QUERY} ${CHEAP}\`;` });
    expect(run("estimate", dir).out).toContain("(Q): 9 points");
  });

  it("exits 2 and names both places when only other files define it, differently", () => {
    const dir = tempDir({ "a.graphql": `\n${EXPENSIVE}`, "b.ts": `const F = gql\`${CHEAP}\`;`, "q.graphql": QUERY });
    for (const extra of [[], SCHEMA]) {
      const r = run("check", dir, ...extra);
      expect(r.code).toBe(2);
      expect(r.err).toContain("a.graphql:2");
      expect(r.err).toContain("b.ts:1");
    }
  });

  it("exits 2 when one file defines it twice, differently, outside the query's document", () => {
    const dir = tempDir({ "a.ts": `const A = gql\`${EXPENSIVE}\`;\nconst B = gql\`${CHEAP}\`;\nconst Q = gql\`${QUERY} \${A}\`;` });
    const r = run("check", dir);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/a\.ts:1 .*a\.ts:2/);
  });

  it("identical copies are fine, even formatted differently", () => {
    const dir = tempDir({ "a.graphql": CHEAP, "b.graphql": "# copy\nfragment Fields on Product {\n  id\n}", "q.graphql": QUERY });
    expect(run("check", dir).code).toBe(0);
    expect(run("check", dir, ...SCHEMA).code).toBe(0);
  });

  it("a clash between fragments no query uses doesn't matter", () => {
    const dir = tempDir({ "a.graphql": EXPENSIVE, "b.graphql": CHEAP, "q.graphql": "{ shop { name } }" });
    expect(run("check", dir, ...SCHEMA).code).toBe(0);
  });

  it("a fragment's own spreads are looked up from the file that defines it", () => {
    const outer = "fragment Outer on Product { ...Fields }";
    const dir = tempDir({
      "a.ts": `const F = gql\`${EXPENSIVE}\`;\nconst O = gql\`${outer} \${F}\`;`,
      "b.ts": inline(CHEAP, "query B { shop { name } }"),
      "q.graphql": "query Q { products(first: 50) { nodes { ...Outer } } }",
    });
    expect(run("estimate", dir).out).toContain("(Q): 653 points");
    // Copies of Outer that lead to different Fields are as ambiguous as Fields itself.
    writeFileSync(join(dir, "c.ts"), `const F = gql\`${CHEAP}\`;\nconst O = gql\`${outer} \${F}\`;`);
    expect(run("check", dir).code).toBe(2);
  });

  it("a fragment that can't be read is not replaced by another file's", () => {
    const dir = tempDir({
      "a.ts": inline("fragment Fields on Product { variants(first: ${n}) { nodes { id } } }", QUERY),
      "b.ts": inline(CHEAP, QUERY),
    });
    const r = run("check", dir);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/a\.ts:2: .*"Fields".*a\.ts:1/);
  });

  it("--schema validates the same fragment that is priced, and still checks unused ones", () => {
    const bad = "fragment Fields on Product { nope }";
    const own = run("check", tempDir({ "a.ts": inline(bad, QUERY), "b.ts": inline(CHEAP, QUERY) }), ...SCHEMA);
    expect(own.code).toBe(2);
    expect(own.err).toMatch(/a\.ts:2: Cannot query field "nope"/);
    expect(own.err).not.toContain("b.ts");
    const unused = run("check", tempDir({ "f.graphql": bad, "q.graphql": "{ shop { name } }" }), ...SCHEMA);
    expect(unused.code).toBe(2);
    expect(unused.err).toMatch(/f\.graphql:1: Cannot query field "nope"/);
  });
});

describe("--schema rejects invalid GraphQL", () => {
  it.each([
    ["an object without a selection", "{ products(first: 10) }", "must have a selection of subfields"],
    ["a selection on a scalar", "{ shop { name { x } } }", "must not have a selection"],
    ["an undeclared variable", "{ products(first: $undef) { nodes { id } } }", "$undef"],
    ["a variable of the wrong type", "query Q($n: String) { products(first: $n) { nodes { id } } }", "expecting type"],
    ["an unused variable", "query Q($n: Int) { shop { name } }", "never used"],
    ["an impossible fragment", "{ shop { ... on Product { id } } }", "can never be of type"],
    ["an unknown directive", "{ shop { name @foo } }", "@foo"],
  ])("%s", (_what, query, message) => {
    const r = run("check", ...SCHEMA, "--query", query);
    expect(r.code).toBe(2);
    expect(r.err).toContain(message);
    expect(r.err).toContain("checked against --schema");
  });

  it("an unknown fragment still says how to fix it", () => {
    const r = run("check", ...SCHEMA, "--query", "{ shop { ...Missing } }");
    expect(r.code).toBe(2);
    expect(r.err).toContain("pass that file or its folder too");
  });

  it("a variable may be used only in a ${...} qpc can't see", () => {
    const dir = tempDir({ "a.ts": "const Q = gql`query Q($id: ID!) { shop { name } ${PRODUCT_BY_ID} }`;" });
    // Not an "unused variable" error; `check` still fails it, as a query it can't fully see.
    expect(run("estimate", dir, ...SCHEMA).code).toBe(0);
    const r = run("check", dir, ...SCHEMA);
    expect(r.code).toBe(2);
    expect(r.err).toContain("UNCHECKED");
    expect(r.err).not.toContain("never used");
  });

  it("every measured query that Shopify accepted still validates", () => {
    const dir = "fixtures/measured";
    const queries = readdirSync(dir)
      .filter((f) => f.endsWith(".json") && !f.startsWith("_"))
      .map((f) => (JSON.parse(readFileSync(join(dir, f), "utf8")) as { query: string }).query);
    expect(queries).toHaveLength(737);
    const r = run("estimate", "--json", ...SCHEMA, ...queries.flatMap((q) => ["--query", q]));
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toHaveLength(737);
  }, 60_000);
});

describe("check warns when Shopify will likely reject a passing query", () => {
  const tooBig = "query Big { products(first: 99999) { nodes { id } } }";
  const both = "query Both { products(first: 5, last: 5) { nodes { id } } }";

  it("prints the warning and keeps exit code 0", () => {
    const r = run("check", "--query", tooBig, "--query", both);
    expect(r.code).toBe(0);
    expect(r.out).toBe("2 queries checked, 0 over budget (max 1000).");
    expect(r.err).toMatch(/WARN --query \(Big\): .*outside 0-250/);
    expect(r.err).toMatch(/WARN --query \(Both\): .*rejects "first" and "last" together/);
  });

  it("stays quiet about guesses, including first/last pagination variables", () => {
    const q = "query P($f: Int, $l: Int) { products(first: $f, last: $l) { nodes { id } } }";
    expect(run("check", "--query", q).err).toBe("");
    expect(run("check", "--query", "{ products(first: null, last: 5) { nodes { id } } }").err).toBe("");
  });

  it("--json lists them under a new key and keeps the old ones", () => {
    const r = run("check", "--json", "--query", tooBig, "--query", "{ shop { name } }");
    expect(r.err).toBe("");
    expect(JSON.parse(r.out)).toEqual({
      budget: 1000,
      checked: 2,
      failures: [],
      skipped: [],
      unchecked: [],
      uncheckedQueries: [],
      warnings: [
        {
          query: "--query (Big)",
          warnings: [expect.stringContaining("outside 0-250")],
          file: "--query",
          line: 1,
          operation: "Big",
        },
      ],
      errors: [],
    });
  });
});

describe("paths with brackets", () => {
  const route = "const q = gql`query R { shop { name } }`;";

  it("an existing file or folder is taken literally", () => {
    const dir = tempDir({ "routes/[id].tsx": route, "routes/i.tsx": route, "[shop]/a.tsx": route, "{x}/b.tsx": route });
    expect(expandPatterns([join(dir, "routes/[id].tsx")])).toEqual([join(dir, "routes/[id].tsx")]);
    expect(expandPatterns([join(dir, "[shop]")])).toEqual([join(dir, "[shop]/a.tsx")]);
    expect(expandPatterns([join(dir, "{x}")])).toEqual([join(dir, "{x}/b.tsx")]);
    expect(run("check", join(dir, "routes/[id].tsx")).code).toBe(0);
  });

  it("brackets are still a glob when no such path exists", () => {
    const dir = tempDir({ "a.graphql": "{ shop { name } }", "b.graphql": "{ shop { name } }" });
    expect(expandPatterns([join(dir, "[ab].graphql")])).toHaveLength(2);
  });
});
