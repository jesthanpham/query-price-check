import { describe, expect, it } from "vitest";
import { assignSet, normalizeQuery, queryHash } from "../src/corpus.ts";

describe("normalizeQuery / queryHash", () => {
  it("ignores comments and formatting", () => {
    const a = `# a comment\nquery { shop { name } }`;
    const b = `query {\n  shop {\n    name\n  }\n}`;
    expect(normalizeQuery(a)).toBe(normalizeQuery(b));
    expect(queryHash(a)).toBe(queryHash(b));
  });
  it("differs when the query differs", () => {
    expect(queryHash(`{ shop { name } }`)).not.toBe(queryHash(`{ shop { email } }`));
  });
});

describe("assignSet", () => {
  it("is deterministic", () => {
    const q = `{ products(first: 5) { nodes { id } } }`;
    expect(assignSet(q)).toBe(assignSet(q));
  });

  it("depends on the seed", () => {
    // Over many queries, a different seed must move at least one of them.
    const queries = Array.from({ length: 50 }, (_, i) => `{ products(first: ${i + 1}) { nodes { id } } }`);
    const a = queries.map((q) => assignSet(q, "seed-a"));
    const b = queries.map((q) => assignSet(q, "seed-b"));
    expect(a).not.toEqual(b);
  });

  it("sends roughly 20% to holdout", () => {
    const queries = Array.from({ length: 2000 }, (_, i) => `{ products(first: ${i + 1}) { nodes { id } } }`);
    const holdout = queries.filter((q) => assignSet(q) === "holdout").length;
    expect(holdout / queries.length).toBeGreaterThan(0.17);
    expect(holdout / queries.length).toBeLessThan(0.23);
  });
});

describe("loadSet", () => {
  it("refuses a query moved by hand into the wrong set", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { loadSet, queryHash, SPLIT_SEED } = await import("../src/corpus.ts");
    const dir = mkdtempSync(join(tmpdir(), "qpc-split-"));
    const file = join(dir, "q.graphql");
    const text = `{ shop { name } }`;
    writeFileSync(file, text);
    const wrongSet = assignSet(text) === "train" ? "holdout" : "train";
    const splitPath = join(dir, "split.json");
    writeFileSync(splitPath, JSON.stringify({ seed: SPLIT_SEED, queries: [{ file, hash: queryHash(text), set: wrongSet }] }));
    expect(() => loadSet(wrongSet, splitPath)).toThrow(/hash puts it in/);
  });
});
