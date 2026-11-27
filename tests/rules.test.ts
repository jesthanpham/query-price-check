// One test (or more) per rule in src/rules.ts, using small hand-checkable queries.
// Expected numbers follow the rules as measured on the training set (API 2026-10).
import { describe, expect, it } from "vitest";
import { estimateQuery } from "../src/estimate.ts";
import { MANUAL_COSTS, MAX_PAGE_SIZE, MAX_QUERY_COST, pageSize, pageSizeMultiplier } from "../src/rules.ts";
import { readFileSync } from "node:fs";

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
    // shop (1) + primaryDomain (1); measured 2 in fixture b600962c3f21acf9
    expect(cost(`{ shop { primaryDomain { host } } }`)).toBe(2);
  });
});

describe("pageSizeMultiplier: max(1, floor(2 x ln(size)))", () => {
  it("predicted unseen sizes correctly on the fresh set (40, 75, 200)", () => {
    expect([40, 75, 200].map(pageSizeMultiplier)).toEqual([7, 8, 10]);
  });
  it("matches every page size measured in the training set", () => {
    const measured: [number, number][] = [
      [1, 1], [2, 1], [3, 2], [5, 3], [10, 4], [20, 5], [25, 6], [50, 7], [100, 9], [250, 11],
    ];
    for (const [size, multiplier] of measured) expect(pageSizeMultiplier(size)).toBe(multiplier);
  });
  it("never goes below 1", () => {
    expect(pageSizeMultiplier(0)).toBe(1);
  });
});

describe("CONNECTION_COST: 2 + multiplier x cost of one item", () => {
  it("edges/node form", () => {
    // 2 + 4 x (edges 0 + node 1)
    expect(cost(`{ products(first: 10) { edges { node { title } } } }`)).toBe(6);
  });
  it("the nodes shortcut prices the same as edges/node", () => {
    expect(cost(`{ products(first: 10) { nodes { title } } }`)).toBe(6);
  });
  it("matches the measured big page: first 250 costs 13", () => {
    // fixture 60398d532a55b9f7
    expect(cost(`{ products(first: 250) { nodes { id handle updatedAt } } }`)).toBe(13);
  });
  it("nested connections multiply through the per-item cost", () => {
    // variants: 2 + 3 x 1 = 5. one product: node 1 + 5 = 6. products: 2 + 4 x 6 = 26
    expect(
      cost(`{ products(first: 10) { edges { node { variants(first: 5) { edges { node { id } } } } } } }`),
    ).toBe(26);
  });
});

describe("CONNECTION_PLUMBING_COST: edges and pageInfo are free", () => {
  it("pageInfo adds nothing and is not multiplied", () => {
    expect(cost(`{ products(first: 10) { pageInfo { hasNextPage } nodes { id } } }`)).toBe(6);
  });
  it("cursor inside edges adds nothing", () => {
    expect(cost(`{ products(first: 10) { edges { cursor node { id } } } }`)).toBe(6);
  });
});

describe("plain lists that take first are priced like objects", () => {
  it("options(first: 3) costs 1, not multiplied", () => {
    // product 1 + options 1 (measured: options definedCost 1, e.g. fixture ac157c4cc8d3d9c1)
    expect(cost(`{ product(id: "1") { options(first: 3) { name } } }`)).toBe(2);
  });
  it("page size does not change a plain list's cost", () => {
    expect(cost(`{ order(id: "1") { fulfillments(first: 10) { id } } }`)).toBe(
      cost(`{ order(id: "1") { fulfillments(first: 1) { id } } }`),
    );
  });
});

describe("pageSize: first vs last", () => {
  it("uses last when only last is given", () => {
    // 2 + multiplier(3) = 2 x 1. (Shopify only accepts last together with before.)
    expect(cost(`{ products(last: 3, before: "x") { nodes { id } } }`)).toBe(4);
  });
  it("uses the larger of first and last when both are given", () => {
    expect(pageSize({ first: 3, last: 7 }, [], "x")).toBe(7);
  });
  it("assumes the maximum and warns when a variable has no value", () => {
    const [est] = estimateQuery(`query ($n: Int) { products(first: $n) { nodes { id } } }`);
    expect(est!.total).toBe(2 + pageSizeMultiplier(MAX_PAGE_SIZE));
    expect(est!.warnings[0]).toMatch(/no known value/);
  });
  it("uses the variable's value when one is given", () => {
    const [est] = estimateQuery(`query ($n: Int) { products(first: $n) { nodes { id } } }`, {
      variables: { n: 5 },
    });
    expect(est!.total).toBe(2 + 3);
  });
  it("assumes the maximum and warns when neither first nor last is given", () => {
    const [est] = estimateQuery(`{ products { nodes { id } } }`);
    expect(est!.total).toBe(2 + pageSizeMultiplier(MAX_PAGE_SIZE));
    expect(est!.warnings[0]).toMatch(/without first\/last/);
  });
});

describe("combineChildCosts: interfaces and unions take the most expensive branch", () => {
  it("only the costliest type branch counts", () => {
    // node 1 + max(Product: featuredImage 1 + variants (2 + 1 x 1) = 4, Collection: image 1)
    expect(
      cost(`{ node(id: "1") {
        id
        ... on Product { featuredImage { url } variants(first: 2) { nodes { id } } }
        ... on Collection { image { url } }
      } }`),
    ).toBe(1 + 4);
  });
});

describe("MANUAL_COSTS: measured per-field costs", () => {
  it("money fields cost 0", () => {
    expect(cost(`{ order(id: "1") { totalPriceSet { shopMoney { amount } presentmentMoney { amount } } } }`)).toBe(1);
    expect(cost(`{ customer(id: "1") { amountSpent { amount } } }`)).toBe(1);
  });
  it("customer and location addresses cost 0", () => {
    expect(cost(`{ customer(id: "1") { defaultAddress { city } addresses(first: 5) { city } } }`)).toBe(1);
    expect(cost(`{ location(id: "1") { address { city } } }`)).toBe(1);
  });
  it("an order's shippingAddress still costs 1", () => {
    expect(cost(`{ order(id: "1") { shippingAddress { city } } }`)).toBe(2);
  });
  it("canDeactivate is a scalar that costs 1", () => {
    // location 1 + inventoryLevels (2 + 1 x (node 1 + canDeactivate 1))
    expect(cost(`{ location(id: "1") { inventoryLevels(first: 1) { nodes { canDeactivate } } } }`)).toBe(5);
  });
  it("[FRESH] more money names, measurement and weight cost 0", () => {
    expect(cost(`{ productVariants(first: 1) { nodes { unitPrice { amount } } } }`)).toBe(3);
    expect(cost(`{ order(id: "1") { totalShippingPriceSet { shopMoney { amount } } } }`)).toBe(1);
    // inventoryItems(first: 40): 2 + 7 x (node 1 + measurement 0 + weight 0) = 9, measured in 485ab858b27fb709
    expect(cost(`{ inventoryItems(first: 40) { nodes { measurement { id weight { unit } } } } }`)).toBe(9);
  });
  it("[FRESH] productComponentsCount costs 10, hasUnfulfilledOrders costs 1", () => {
    // 2 + 8 x (node 1 + 10) = 90, measured in fa3bfdb7d6c84941
    expect(cost(`{ products(first: 75) { nodes { productComponentsCount { count } } } }`)).toBe(90);
    // 2 + 10 x (node 1 + 1) = 22, measured in 73d88b1116247504
    expect(cost(`{ locations(first: 200) { nodes { hasUnfulfilledOrders } } }`)).toBe(22);
  });
  it("[SWEEP] Count names that cost 10, money names that cost 0 (schema-free)", () => {
    // 2 + 1 x (node 1 + transactionsCount 10 + totalOutstandingSet 0 + shopMoney 0) = 13
    expect(cost(`{ orders(first: 1) { nodes { transactionsCount { count } totalOutstandingSet { shopMoney { amount } } } } }`)).toBe(13);
    // productsCount is NOT in the table: 1 on Collection but 10 on Channel. Without a schema we guess 1.
    expect(cost(`{ collection(id: "1") { productsCount { count } } }`)).toBe(2);
  });
  it("[SWEEP] every name in MANUAL_COSTS agrees with every swept field of that name", () => {
    const sweep = JSON.parse(readFileSync("fixtures/sweep.json", "utf8")) as {
      costs: Record<string, { definedCost: number | null }>;
    };
    // Known collisions, kept on purpose: Location.address and Customer.defaultAddress cost 0
    // (common in app queries); a few rarer types charge 1 for the same names.
    const knownCollisions = new Set(["address", "defaultAddress"]);
    const disagreements: string[] = [];
    for (const [key, swept] of Object.entries(sweep.costs)) {
      const name = key.split(".")[1]!;
      const ours = MANUAL_COSTS[name];
      if (ours !== undefined && ours !== swept.definedCost && !knownCollisions.has(name)) {
        disagreements.push(`${key}: table ${ours}, Shopify ${swept.definedCost}`);
      }
    }
    expect(disagreements).toEqual([]);
  });
  it("[ADVERSARIAL] top-level counts cost 10; the same names deeper down cost 1", () => {
    // 3 x 10, measured as 30 in adversarial query a02
    expect(cost(`{ productsCount { count } ordersCount { count } customersCount { count } }`)).toBe(30);
    expect(cost(`{ pendingOrdersCount { count } }`)).toBe(1);
    expect(cost(`{ collection(id: "1") { productsCount { count } } }`)).toBe(2);
    // an alias doesn't change which field it is
    expect(cost(`{ n: productsCount { count } }`)).toBe(10);
  });
  it("[SWEEP] top-level counts opened by the extra scopes cost 10", () => {
    expect(cost(`{ draftOrdersCount { count } discountNodesCount { count } }`)).toBe(20);
  });
  it("connections of plain strings cost 2 at any size (fixtures/probes.json, stringConnections)", () => {
    expect(cost(`{ productTags(first: 250) { nodes } }`)).toBe(2);
    expect(cost(`{ products(first: 5) { nodes { id } } productTags(first: 100) { nodes } }`)).toBe(7);
  });
  it("[ADVERSARIAL] deprecated totalTipReceived is money (0)", () => {
    expect(cost(`{ order(id: "1") { totalTipReceived { amount } } }`)).toBe(1);
  });
  it("a table passed in replaces the default one", () => {
    expect(cost(`{ shop { name } }`, { shop: 5 })).toBe(5);
    // variants defined cost 7: per product 1 + (7 + 1 x 1) = 9; products 2 + 1 x 9
    expect(cost(`{ products(first: 2) { nodes { variants(first: 1) { nodes { id } } } } }`, { variants: 7 })).toBe(11);
  });
});

describe("MAX_QUERY_COST", () => {
  it("is Shopify's documented 1,000 point limit", () => {
    expect(MAX_QUERY_COST).toBe(1000);
  });
});

describe("[MEASURED] last + before", () => {
  it("last is sized like first (corpus-last, 31/31)", () => {
    expect(cost(`{ products(last: 40, before: "c") { nodes { id } } }`)).toBe(cost(`{ products(first: 40) { nodes { id } } }`));
  });
  it("warns when first and last are used together, which Shopify rejects", () => {
    const warnings: string[] = [];
    pageSize({ first: 5, last: 10 }, warnings, "products");
    expect(warnings.join()).toMatch(/rejects "first" and "last" together/);
  });
});

describe("pageSize warnings", () => {
  it("warns about page sizes Shopify won't accept", () => {
    const warnings: string[] = [];
    pageSize({ first: 1000 }, warnings, "products");
    pageSize({ first: -5 }, warnings, "orders");
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/outside 0-250/);
  });
});
