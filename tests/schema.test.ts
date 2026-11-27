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
  it("prices a money field the corpus never measured at 0 (schema-free guesses 1)", () => {
    const q = `{ products(first: 1) { nodes { compareAtPriceRange { minVariantCompareAtPrice { amount } } } } }`;
    // product 1 + compareAtPriceRange 1 + MoneyV2 0 -> 2 + 1 x 2 = 4 with the schema
    expect(cost(q)).toBe(4);
    // without the schema, minVariantCompareAtPrice isn't in the name table, so it costs 1
    expect(cost(q, false)).toBe(5);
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
