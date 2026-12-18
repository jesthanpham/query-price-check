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
