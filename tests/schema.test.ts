// Schema-aware pricing, using the real Admin API 2026-10 schema saved by `npm run measure`.
import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.ts";
import { estimateQuery } from "../src/estimate.ts";
import { parseQuery } from "../src/parse.ts";
import { loadSchema, returnTypeName } from "../src/schema.ts";
import { runCli } from "../src/cli.ts";

const schema = loadSchema("fixtures/schema.json");

function cost(query: string, withSchema = true): number {
  return estimateQuery(query, withSchema ? { schema } : {})[0]!.total;
}

describe("returnTypeName", () => {
  it("looks up a field's type, unwrapping lists and non-null", () => {
    expect(returnTypeName(schema, "QueryRoot", "products")).toBe("ProductConnection");
    expect(returnTypeName(schema, "Product", "options")).toBe("ProductOption");
    expect(returnTypeName(schema, "Product", "noSuchField")).toBeUndefined();
    expect(returnTypeName(schema, "NoSuchType", "id")).toBeUndefined();
  });
});

describe("classify with a known return type", () => {
  it("uses the type name instead of guessing", () => {
    const field = parseQuery(`{ products(first: 1) { nodes { id } } }`)[0]!.fields[0]!;
    expect(classify(field, "ProductConnection")).toBe("connection");
    expect(classify(field, "Product")).toBe("object");
  });
});

describe("TYPE_COSTS: money is free by type", () => {
  it("prices a money field that was never measured at 0 (schema-free guesses 1)", () => {
    // Order.totalDiscountsSet is a MoneyBag that no corpus query uses.
    const q = `{ order(id: "1") { totalDiscountsSet { shopMoney { amount } } } }`;
    expect(cost(q)).toBe(1); // order 1 + MoneyBag 0 + MoneyV2 0
    expect(cost(q, false)).toBe(2); // the name isn't in MANUAL_COSTS, so it defaults to 1
  });
});

describe("TYPE_FIELD_COSTS: per Type.field", () => {
  it("customer addresses are free, an order's shipping address is not", () => {
    expect(cost(`{ customer(id: "1") { defaultAddress { city } addresses(first: 5) { city } } }`)).toBe(1);
    expect(cost(`{ order(id: "1") { shippingAddress { city } } }`)).toBe(2);
  });
  it("canDeactivate costs 1", () => {
    expect(cost(`{ location(id: "1") { inventoryLevels(first: 1) { nodes { canDeactivate } } } }`)).toBe(5);
  });
});

describe("[FRESH] type rules", () => {
  it("InventoryItemMeasurement and Weight are free; Product.productComponentsCount costs 10", () => {
    expect(cost(`{ inventoryItems(first: 40) { nodes { measurement { id weight { unit } } } } }`)).toBe(9);
    expect(cost(`{ products(first: 75) { nodes { productComponentsCount { count } } } }`)).toBe(90);
    // Collection.productsCount is also a Count but costs the normal 1
    expect(cost(`{ collection(id: "1") { productsCount { count } } }`)).toBe(2);
  });
});

describe("fragments and type conditions", () => {
  it("fields inside `... on Order` are looked up on Order", () => {
    expect(cost(`{ node(id: "1") { ... on Order { totalPriceSet { shopMoney { amount } } } } }`)).toBe(1);
  });
});

describe("agrees with schema-free pricing on the measured shapes", () => {
  it("examples give the same totals both ways", () => {
    for (const q of [
      `{ products(first: 10) { nodes { variants(first: 5) { nodes { id } } } } }`,
      `{ product(id: "1") { options(first: 3) { name } } }`,
      `{ shop { primaryDomain { host } } }`,
    ]) {
      expect(cost(q)).toBe(cost(q, false));
    }
  });
});

describe("qpc --schema", () => {
  it("accepts a schema file and rejects a missing one", () => {
    const out: string[] = [];
    const io = { out: (l: string) => out.push(l), err: (l: string) => out.push(l) };
    expect(runCli(["estimate", "examples/queries/shop-info.graphql", "--schema", "fixtures/schema.json"], io)).toBe(0);
    expect(runCli(["estimate", "examples/queries/shop-info.graphql", "--schema", "missing.json"], io)).toBe(2);
  });
});

describe("interfaces: fragments that apply to the same concrete type add up", () => {
  // Measured on Shopify: fixtures/probes.json
  const both = `{ product(id: "1") { ...P ...M } }
    fragment P on Product { featuredMedia { alt } }
    fragment M on HasMetafields { metafields(first: 10) { nodes { id } } }`;
  it("with a schema: Product and HasMetafields both apply, so 1 + 1 + 6 = 8 (Shopify: 8)", () => {
    expect(cost(both)).toBe(8);
  });
  it("without a schema: priced as alternatives (7) with a warning to use --schema", () => {
    const [est] = estimateQuery(both);
    expect(est!.total).toBe(7);
    expect(est!.warnings.join(" ")).toMatch(/--schema/);
  });
  it("union of two object types still takes the max (Shopify: 3)", () => {
    const q = `{ node(id: "1") { ... on Product { featuredMedia { alt } } ... on Collection { image { url } seo { title } } } }`;
    expect(cost(q)).toBe(3);
    expect(cost(q, false)).toBe(3);
  });
});
