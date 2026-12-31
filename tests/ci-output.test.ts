// What `qpc check` tells CI: the extra keys in --json, and `--format github` annotations.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { escapeData, escapeProperty } from "../src/github.ts";

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const dir = mkdtempSync(join(tmpdir(), "qpc-ci-"));
function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

// Two operations; the expensive one starts on line 4.
const TWO = `query Cheap { shop { name } }

# the expensive one
query Big { products(first: 250) { nodes { variants(first: 250) { nodes { metafields(first: 250) { nodes { id } } } } } } }
`;
const INLINE = `const A = gql\`#graphql
  query Cheap { shop { name } }
\`;

const B = gql\`#graphql
  query Big { products(first: 250) { nodes { variants(first: 250) { nodes { metafields(first: 250) { nodes { id } } } } } } }
\`;
`;

describe("check --json", () => {
  it("keeps the existing keys and adds file, line and operation to each failure", () => {
    const file = write("two.graphql", TWO);
    const r = run("check", file, "--json", "--max", "100");
    expect(r.code).toBe(1);
    const json = JSON.parse(r.out);
    expect(Object.keys(json)).toEqual(["budget", "checked", "failures", "skipped", "warnings", "unchecked", "uncheckedQueries", "errors"]);
    expect(json.failures).toHaveLength(1);
    expect(json.failures[0]).toEqual({
      query: `${file} (Big)`,
      total: expect.any(Number),
      reason: expect.stringContaining("Shopify will reject it"),
      warnings: [],
      file,
      line: 4,
      operation: "Big",
    });
    expect(json.errors).toEqual([]);
  });

  it("gives the file without :line, and the line of the operation, for an inline query", () => {
    const file = write("inline.ts", INLINE);
    const json = JSON.parse(run("check", file, "--json", "--max", "100").out);
    expect(json.failures[0].query).toBe(`${file}:5 (Big)`);
    expect(json.failures[0]).toMatchObject({ file, line: 6, operation: "Big" });
  });

  it("uses null for an anonymous operation", () => {
    const json = JSON.parse(run("check", "--query", "{ products(first: 250) { nodes { variants(first: 250) { nodes { metafields(first: 250) { nodes { id } } } } } } }", "--json").out);
    expect(json.failures[0]).toMatchObject({ file: "--query", line: 1, operation: null });
  });

  it("puts a syntax error in errors, so a red exit code is not a green-looking document", () => {
    const file = write("syntax.graphql", "query Syn {\n  shop { name }\n");
    const r = run("check", file, "--json");
    expect(r.code).toBe(2);
    const json = JSON.parse(r.out);
    expect(json.checked).toBe(0);
    expect(json.failures).toEqual([]);
    expect(json.errors).toHaveLength(1);
    expect(json.errors[0]).toMatchObject({ file, line: 3 });
    expect(json.errors[0].message).toContain("Syntax Error");
    expect(r.err).toContain(`${file}: Syntax Error`); // still on stderr, as before
  });

  it("puts a --schema error in errors, with the line it is on", () => {
    const file = write("typo.graphql", "query Typo {\n  shop {\n    nme\n  }\n}\n");
    const r = run("check", file, "--json", "--schema", "fixtures/schema.json");
    expect(r.code).toBe(2);
    const json = JSON.parse(r.out);
    expect(json.errors).toEqual([{ file, line: 3, message: expect.stringContaining('Cannot query field "nme"') }]);
  });

  it("puts a missing file in errors with no line", () => {
    const json = JSON.parse(run("check", join(dir, "missing.graphql"), "--json").out);
    expect(json.errors).toEqual([{ file: join(dir, "missing.graphql"), line: null, message: "file not found" }]);
  });

  it("reports 'no queries found' in errors too", () => {
    const file = write("frag.graphql", "fragment F on Shop { name }");
    const r = run("check", file, "--json");
    expect(r.code).toBe(2);
    expect(JSON.parse(r.out).errors[0].message).toContain("No GraphQL queries found");
  });

  it("gives file, line and operation for warnings too", () => {
    const file = write("warn.graphql", "\nquery W { products(first: 500) { nodes { id } } }");
    const json = JSON.parse(run("check", file, "--json").out);
    expect(json.warnings[0]).toMatchObject({ query: `${file} (W)`, file, line: 2, operation: "W" });
  });
});

describe("escaping for workflow commands", () => {
  it("escapes % CR and LF in messages", () => {
    expect(escapeData("100%\r\nnext: a,b")).toBe("100%25%0D%0Anext: a,b");
  });
  it("also escapes : and , in properties", () => {
    expect(escapeProperty("a:b,c%d\ne")).toBe("a%3Ab%2Cc%25d%0Ae");
  });
});

describe("check --format github", () => {
  it("prints ::error with file, line and title for a failure, and exits 1", () => {
    const file = write("gh.graphql", TWO);
    const r = run("check", file, "--format", "github", "--max", "100");
    expect(r.code).toBe(1);
    const lines = r.out.split("\n");
    const expected = `::error file=${escapeProperty(file)},line=4,title=${escapeProperty("Query over Shopify's limit")}::`;
    expect(lines[0]!.startsWith(expected)).toBe(true);
    expect(lines[0]).toContain("Big");
    expect(lines[0]).toContain("Shopify will reject it");
    expect(lines.at(-1)).toBe("2 queries checked, 1 over budget (max 100).");
    expect(r.err).toBe("");
  });

  it("titles a failure of a budget below Shopify's limit differently", () => {
    const r = run("check", "examples/queries/orders-with-line-items.graphql", "--format", "github", "--max", "50");
    expect(r.out.split("\n")[0]).toMatch(/^::error file=examples\/queries\/orders-with-line-items\.graphql,line=\d+,title=Query over budget::RecentOrders: 56 points, over budget of 50$/);
  });

  it("escapes a file name containing : , and %", () => {
    const file = write("we,ird:100%.graphql", TWO);
    const line = run("check", file, "--format", "github").out.split("\n")[0]!;
    expect(line).toContain("we%2Cird%3A100%25.graphql,line=4,");
  });

  it("prints ::warning for a query Shopify will likely reject, and exits 0", () => {
    const file = write("w.graphql", "\nquery W { products(first: 500) { nodes { id } } }");
    const r = run("check", file, "--format", "github");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`::warning file=${escapeProperty(file)},line=2,title=`);
    expect(r.out).toContain("1 query checked, 0 over budget (max 1000).");
  });

  it("prints ::error for a syntax error, and exits 2", () => {
    const file = write("gsyn.graphql", "query Syn {\n  shop { name }\n");
    const r = run("check", file, "--format", "github");
    expect(r.code).toBe(2);
    expect(r.out).toContain(`::error file=${escapeProperty(file)},line=3,title=`);
    expect(r.out).toContain("Syntax Error");
    expect(r.out.split("\n").every((l) => l.startsWith("::") || /checked/.test(l))).toBe(true);
  });

  it("annotates an inline query at the line of its operation", () => {
    const file = write("gh.ts", INLINE);
    const r = run("check", file, "--format", "github", "--max", "100");
    expect(r.out.split("\n")[0]).toContain(`file=${escapeProperty(file)},line=6,`);
  });

  it("annotates a possible query that isn't checked", () => {
    const file = write("unmarked.ts", "admin.graphql(`query U { products(first: 5) { nodes { id } } }`);\nconst x = `query Z { shop { name } }`;\n");
    const r = run("check", file, "--format", "github");
    expect(r.out).toMatch(new RegExp(`::warning file=.*unmarked\\.ts,line=2,title=`));
  });

  it("can't be combined with --json", () => {
    const file = write("both.graphql", TWO);
    const r = run("check", file, "--format", "github", "--json");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--json");
    expect(r.err).toContain("--format github");
    expect(r.out).toBe("");
  });

  it("rejects an unknown format, and estimate", () => {
    const file = write("fmt.graphql", TWO);
    expect(run("check", file, "--format", "xml").code).toBe(2);
    const r = run("estimate", file, "--format", "github");
    expect(r.code).toBe(2);
    expect(r.err).toContain("check");
  });

  it("--format human is the default output", () => {
    const file = write("human.graphql", TWO);
    expect(run("check", file, "--format", "human", "--max", "100")).toEqual(run("check", file, "--max", "100"));
  });
});

describe("output without --format is unchanged", () => {
  it("prints FAIL lines and the summary exactly as before", () => {
    const r = run("check", "examples/queries", "--max", "50");
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(r.err).toBe(
      [
        "FAIL examples/queries/orders-with-line-items.graphql (RecentOrders): 56 points, over budget of 50",
        "FAIL examples/queries/too-expensive.graphql (EverythingEverywhere): 1729 points, over Shopify's hard limit of 1000; Shopify will reject it",
        "4 queries checked, 2 over budget (max 50).",
      ].join("\n"),
    );
  });
});

describe("check --json when it stops before reading any query", () => {
  const cases: [string, string[]][] = [
    ["a schema that can't be loaded", ["check", "--query", "{ shop { name } }", "--json", "--schema", "no-such-schema.json"]],
    ["a --max that isn't a number", ["check", "--query", "{ shop { name } }", "--json", "--max", "abc"]],
    ["an empty --query", ["check", "--query", " ", "--json"]],
    ["nothing to check", ["check", "--json"]],
  ];
  for (const [name, argv] of cases) {
    it(`prints a document with the reason for ${name}`, () => {
      const r = run(...argv);
      expect(r.code).toBe(2);
      const json = JSON.parse(r.out);
      expect(json.checked).toBe(0);
      expect(json.errors).toHaveLength(1);
      expect(json.errors[0]).toMatchObject({ file: null, line: null });
      expect(r.err).not.toBe("");
    });
  }

  it("prints nothing on stdout for the same stops without --json", () => {
    expect(run("check", "--max", "abc", "--query", "{ shop { name } }").out).toBe("");
  });
});
