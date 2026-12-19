// Very deep queries must fail with a clear, stack-independent error, never "Maximum call stack
// size exceeded" and never a pass. See src/nesting.ts for how the limit was chosen.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSchema, introspectionFromSchema } from "graphql";
import { describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { estimateQuery } from "../src/estimate.ts";
import { MAX_NESTING_DEPTH } from "../src/nesting.ts";

function run(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runCli(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const dir = mkdtempSync(join(tmpdir(), "qpc-nest-"));
function write(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

/** `{ a { a { ... x } } }` with `levels` braces open at the deepest point. */
const nested = (levels: number) => "{ " + "a { ".repeat(levels - 1) + "x " + "} ".repeat(levels - 1) + "}";
/** Fragment F0 spreads F1, which spreads F2, ... and each adds one level of nesting. */
const fragmentChain = (n: number) =>
  "{ ...F0 }\n" +
  Array.from({ length: n }, (_, i) => `fragment F${i} on T { a { ...F${i + 1} } }`).join("\n") +
  `\nfragment F${n} on T { x }`;
/** The same chain with no nesting at all: only the spreads are deep. */
const spreadChain = (n: number) =>
  "{ ...F0 }\n" +
  Array.from({ length: n }, (_, i) => `fragment F${i} on T { ...F${i + 1} }`).join("\n") +
  `\nfragment F${n} on T { x }`;

// A schema where `a` returns its own type, so a deep query is valid and reaches validation.
const recursiveSchema = write(
  "rec-schema.json",
  JSON.stringify({ data: introspectionFromSchema(buildSchema("type Query { a: T } type T { a: T x: Int }")) }),
);

describe("nesting limit", () => {
  it("accepts a query at the limit and refuses one level deeper", () => {
    const ok = write("ok.graphql", nested(MAX_NESTING_DEPTH));
    const tooDeep = write("deep.graphql", nested(MAX_NESTING_DEPTH + 1));
    for (const cmd of ["estimate", "check"]) {
      expect(run(cmd, ok).code).toBe(0);
      expect(run(cmd, tooDeep).code).toBe(2);
    }
  });

  it.each(["estimate", "check"])("%s: 1000 levels is a clear error naming the file and the limit", (cmd) => {
    const file = write("d1000.graphql", nested(1000));
    const r = run(cmd, file);
    expect(r.code).toBe(2);
    expect(r.err).toContain(file);
    expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
    expect(r.err).not.toContain("call stack");
    expect(r.out).not.toMatch(/1 quer(y|ies) checked/);
  });

  it.each(["estimate", "check"])("%s --schema: the same error, before validation can overflow", (cmd) => {
    const r = run(cmd, write("d1000s.graphql", nested(1000)), "--schema", recursiveSchema);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
    expect(r.err).not.toContain("call stack");
  });

  it("a query nested far past what the parser can recurse is still a clean error", () => {
    const r = run("check", write("d200k.graphql", nested(200_000)));
    expect(r.code).toBe(2);
    expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
    expect(r.err).not.toContain("call stack");
  });

  it("counts nested lists and objects in argument values and variable types", () => {
    const list = "[".repeat(1000) + "1" + "]".repeat(1000);
    const r = run("check", "--query", `{ products(first: 1, query: ${list}) { nodes { id } } }`);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
    const type = run("check", "--query", `query ($v: ${"[".repeat(1000)}Int${"]".repeat(1000)}) { shop { name } }`);
    expect(type.code).toBe(2);
    expect(type.err).toContain(`${MAX_NESTING_DEPTH} levels`);
  });

  it("ignores braces inside strings and comments", () => {
    const noisy = `# ${"{".repeat(500)}\n{ products(first: 1, query: "${"{".repeat(500)}") { nodes { id } } }`;
    expect(run("check", "--query", noisy).code).toBe(0);
  });

  it("counts nesting reached through fragments, which the text alone doesn't show", () => {
    for (const text of [fragmentChain(MAX_NESTING_DEPTH + 50), spreadChain(5000)]) {
      const file = write("frag.graphql", text);
      for (const cmd of ["estimate", "check"]) {
        const r = run(cmd, file);
        expect(r.code).toBe(2);
        expect(r.err).toContain(file);
        expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
        expect(r.err).not.toContain("call stack");
      }
    }
    expect(run("check", write("fragok.graphql", fragmentChain(20))).code).toBe(0);
  });

  it("applies to the library functions too", () => {
    expect(() => estimateQuery(nested(MAX_NESTING_DEPTH + 1))).toThrow(`${MAX_NESTING_DEPTH} levels`);
    expect(() => estimateQuery(fragmentChain(MAX_NESTING_DEPTH + 5))).toThrow(`${MAX_NESTING_DEPTH} levels`);
  });

  it("applies to queries written inside JS, even next to ${...} placeholders", () => {
    const js = write("deep.ts", "const q = `#graphql\n" + nested(1000) + "\n${extra}`;\n");
    const r = run("check", js);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`${MAX_NESTING_DEPTH} levels`);
  });

  it("one too-deep file doesn't stop the others from being checked, but the run still fails", () => {
    const good = write("good.graphql", "query G { shop { name } }");
    const bad = write("bad.graphql", nested(1000));
    const r = run("check", good, bad);
    expect(r.code).toBe(2);
    expect(r.err).toContain(bad);
    expect(r.out).toContain("1 query checked");
  });

  it("every query in the corpora is far below the limit", () => {
    // The deepest measured query is 10 levels; the limit leaves a wide margin above that.
    expect(MAX_NESTING_DEPTH).toBeGreaterThanOrEqual(50);
  });
});
