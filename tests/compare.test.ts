// The comparison logic, tested with made-up "measured" numbers (not real Shopify data).
import { describe, expect, it } from "vitest";
import { compareFields, groupByPattern, scoreTotals } from "../src/compare.ts";
import { estimateQuery } from "../src/estimate.ts";

const est = estimateQuery(`{ products(first: 10) { nodes { id variants(first: 5) { nodes { id } } } } }`)[0]!;
// Ours: variants (per product) = 2 + 3 x 1 = 5, one product = 1 + 5 = 6, products = 2 + 4 x 6 = 26.

function field(path: string, definedCost: number, total: number) {
  return { path: path.split("."), definedCost, requestedTotalCost: total, requestedChildrenCost: total - definedCost };
}

describe("compareFields", () => {
  it("reports nothing when every field agrees", () => {
    const measured = [
      field("products", 2, 26),
      field("products.nodes", 1, 6),
      field("products.nodes.variants", 2, 5),
      field("products.nodes.variants.nodes", 1, 1),
    ];
    expect(compareFields(est, measured)).toEqual([]);
  });

  it("labels a total mismatch on a nested connection", () => {
    const measured = [field("products", 2, 26), field("products.nodes.variants", 2, 9)];
    const [m] = compareFields(est, measured).filter((x) => x.path === "products.nodes.variants");
    expect(m!.pattern).toBe("total differs: connection inside a connection");
  });

  it("labels a defined cost mismatch as a possible manual cost", () => {
    const measured = [field("products", 3, 27)];
    const [m] = compareFields(est, measured).filter((x) => x.path === "products");
    expect(m!.pattern).toMatch(/defined cost differs \(connection; manual cost\?\)/);
  });

  it("compares only totals when Shopify's definedCost is null", () => {
    const measured = [{ path: ["products"], definedCost: null, requestedTotalCost: 26, requestedChildrenCost: 6 }];
    expect(compareFields(est, measured).filter((m) => m.path === "products")).toEqual([]);
  });

  it("reports fields only one side lists, ignoring our free fields", () => {
    const paths = compareFields(est, [field("products.extra", 1, 1)]).map((m) => [m.path, m.pattern]);
    expect(paths).toContainEqual(["products.extra", "in Shopify's breakdown but not in ours"]);
    expect(paths).toContainEqual(["products", "in ours but not in Shopify's breakdown"]);
    expect(paths.some(([p]) => p === "products.nodes.id")).toBe(false);
  });
});

describe("groupByPattern", () => {
  it("counts and sorts patterns, keeping a few examples", () => {
    const m = (pattern: string) => ({ path: "p", pattern, ours: undefined, theirs: undefined });
    const groups = groupByPattern([
      { fixture: "a", mismatch: m("x") },
      { fixture: "b", mismatch: m("y") },
      { fixture: "c", mismatch: m("y") },
    ]);
    expect(groups.map((g) => [g.pattern, g.count])).toEqual([
      ["y", 2],
      ["x", 1],
    ]);
    expect(groups[0]!.examples).toEqual(["b p", "c p"]);
  });
});

describe("scoreTotals", () => {
  it("computes exact %, within-1 %, mean absolute error and the worst queries", () => {
    const s = scoreTotals([
      { id: "a", predicted: 10, actual: 10 },
      { id: "b", predicted: 11, actual: 10 },
      { id: "c", predicted: 20, actual: 10 },
      { id: "d", predicted: 5, actual: 5 },
    ]);
    expect(s.count).toBe(4);
    expect(s.exactPct).toBe(50);
    expect(s.within1Pct).toBe(75);
    expect(s.meanAbsoluteError).toBe((0 + 1 + 10 + 0) / 4);
    expect(s.worst[0]).toMatchObject({ id: "c", error: 10 });
  });

  it("handles an empty set without dividing by zero", () => {
    expect(scoreTotals([]).exactPct).toBe(0);
  });
});
