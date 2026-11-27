// One test (or more) per rule in src/rules.ts, using small hand-checkable queries.
import { describe, expect, it } from "vitest";
import { estimateQuery } from "../src/estimate.ts";
import { MAX_PAGE_SIZE, MAX_QUERY_COST, pageSize } from "../src/rules.ts";

function cost(query: string, manualCosts?: Record<string, number>): number {
  return estimateQuery(query, manualCosts ? { manualCosts } : {})[0]!.total;
}

describe("SCALAR_COST: scalars and enums are free", () => {
  it("a query of only root scalars costs 0", () => {
    expect(cost(`{ __typename }`)).toBe(0);
  });
  it("adding scalars to an object does not change its cost", () => {
    expect(cost(`{ shop { name } }`)).toBe(cost(`{ shop { name email currencyCode } }`));
  });
});

describe("OBJECT_COST: each object costs 1", () => {
  it("one object", () => {
    expect(cost(`{ shop { name } }`)).toBe(1);
  });
  it("nested objects add up", () => {
    // shop (1) + primaryDomain (1)
    expect(cost(`{ shop { primaryDomain { host } } }`)).toBe(2);
  });
});

describe("CONNECTION_COST and page size multiply", () => {
  it("connection = 2 + page size x per-item cost (edges/node form)", () => {
    // 2 + 10 x (edges 0 + node 1)
    expect(cost(`{ products(first: 10) { edges { node { title } } } }`)).toBe(12);
  });
  it("the nodes shortcut prices the same as edges/node", () => {
    expect(cost(`{ products(first: 10) { nodes { title } } }`)).toBe(12);
  });
  it("nested connections multiply", () => {
    // per variant item: 1. variants: 2 + 5 x 1 = 7. per product: node 1 + 7 = 8.
    // products: 2 + 10 x 8 = 82
    expect(
      cost(`{ products(first: 10) { edges { node { variants(first: 5) { edges { node { id } } } } } } }`),
    ).toBe(82);
  });
  it("a connection with no edges/nodes multiplies all its children", () => {
    // options(first: 3) { name } : 2 + 3 x 0
    expect(cost(`{ product(id: "1") { options(first: 3) { name } } }`)).toBe(1 + 2);
  });
});

describe("CONNECTION_PLUMBING_COST: edges and pageInfo are free", () => {
  it("pageInfo adds nothing and is not multiplied", () => {
    expect(cost(`{ products(first: 10) { pageInfo { hasNextPage } nodes { id } } }`)).toBe(12);
  });
  it("cursor inside edges adds nothing", () => {
    expect(cost(`{ products(first: 10) { edges { cursor node { id } } } }`)).toBe(12);
  });
});

describe("pageSize: first vs last", () => {
  it("uses last when only last is given", () => {
    expect(cost(`{ products(last: 3) { nodes { id } } }`)).toBe(2 + 3);
  });
  it("uses the larger of first and last when both are given", () => {
    expect(pageSize({ first: 3, last: 7 }, [], "x")).toBe(7);
  });
  it("assumes the maximum and warns when a variable has no value", () => {
    const [est] = estimateQuery(`query ($n: Int) { products(first: $n) { nodes { id } } }`);
    expect(est!.total).toBe(2 + MAX_PAGE_SIZE);
    expect(est!.warnings[0]).toMatch(/no known value/);
  });
  it("uses the variable's value when one is given", () => {
    const [est] = estimateQuery(`query ($n: Int) { products(first: $n) { nodes { id } } }`, {
      variables: { n: 4 },
    });
    expect(est!.total).toBe(6);
  });
  it("assumes the maximum and warns when neither first nor last is given", () => {
    const [est] = estimateQuery(`{ products { nodes { id } } }`);
    expect(est!.total).toBe(2 + MAX_PAGE_SIZE);
    expect(est!.warnings[0]).toMatch(/without first\/last/);
  });
});

describe("combineChildCosts: interfaces and unions take the most expensive branch", () => {
  it("only the costliest type branch counts", () => {
    // node 1 + max(Product: featuredImage 1 + variants (2 + 2 x 1) = 5, Collection: image 1)
    expect(
      cost(`{ node(id: "1") {
        id
        ... on Product { featuredImage { url } variants(first: 2) { nodes { id } } }
        ... on Collection { image { url } }
      } }`),
    ).toBe(1 + 5);
  });
});

describe("MANUAL_COSTS: manual per-field costs override the defaults", () => {
  it("a manual cost replaces the default for that owner.field", () => {
    expect(cost(`{ shop { name } }`, { "query.shop": 5 })).toBe(5);
  });
  it("fields inside a connection are keyed by the connection's name", () => {
    // variants defined cost 7 instead of 2: per product 1 + (7 + 1 x 1) = 9; total 2 + 2 x 9
    expect(
      cost(`{ products(first: 2) { nodes { variants(first: 1) { nodes { id } } } } }`, {
        "products.variants": 7,
      }),
    ).toBe(20);
  });
});

describe("MAX_QUERY_COST", () => {
  it("is Shopify's documented 1,000 point limit", () => {
    expect(MAX_QUERY_COST).toBe(1000);
  });
});
