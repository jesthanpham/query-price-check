import { describe, expect, it } from "vitest";
import { estimateQuery } from "../src/estimate.ts";

function only(query: string) {
  return estimateQuery(query)[0]!;
}

describe("estimateQuery", () => {
  it("returns a per-field breakdown shaped like Shopify's", () => {
    const est = only(`{ products(first: 10) { edges { node { title } } } }`);
    const byPath = Object.fromEntries(est.fields.map((f) => [f.path.join("."), f]));
    expect(byPath["products"]).toEqual({
      path: ["products"],
      kind: "connection",
      definedCost: 2,
      requestedChildrenCost: 1, // one item, like Shopify's breakdown
      requestedTotalCost: 6, // 2 + 4 x 1
    });
    // Fields inside a connection are reported per item.
    expect(byPath["products.edges.node"]).toMatchObject({ definedCost: 1, requestedTotalCost: 1 });
    expect(byPath["products.edges.node.title"]).toMatchObject({ requestedTotalCost: 0 });
  });

  it("prices aliases separately", () => {
    expect(only(`{ a: shop { name } b: shop { email } }`).total).toBe(2);
  });

  it("prices a fragment the same as the inline selection", () => {
    const inline = only(`{ products(first: 5) { nodes { title featuredImage { url } } } }`);
    const viaFragment = only(`
      { products(first: 5) { nodes { ...P } } }
      fragment P on Product { title featuredImage { url } }
    `);
    expect(viaFragment.total).toBe(inline.total);
    expect(inline.total).toBe(2 + 3 * 2);
  });

  it("prices a field selected twice only once", () => {
    expect(only(`{ shop { name } shop { email } }`).total).toBe(1);
  });

  it("handles three levels of nested connections", () => {
    // Chain a(first: 2) > b(first: 3) > c(first: 4), multipliers 1, 2, 2:
    // c: 2 + 2 x 1 = 4; b item: 1 + 4 = 5; b: 2 + 2 x 5 = 12; a item: 13; a: 2 + 1 x 13 = 15
    const q = `{ a(first: 2) { nodes { b(first: 3) { nodes { c(first: 4) { nodes { id } } } } } } }`;
    expect(only(q).total).toBe(15);
  });

  it("estimates each operation in a document separately", () => {
    const ests = estimateQuery(`query A { shop { id } } query B { products(first: 1) { nodes { id } } }`);
    expect(ests.map((e) => [e.operationName, e.total])).toEqual([
      ["A", 1],
      ["B", 3],
    ]);
  });
});
