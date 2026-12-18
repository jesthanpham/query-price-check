// Ways `qpc check` used to check or report less than it should.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { expandPatterns, runCli } from "../src/cli.ts";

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
      warnings: [{ query: "--query (Big)", warnings: [expect.stringContaining("outside 0-250")] }],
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
