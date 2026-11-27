// Schema-aware pricing, using the real Admin API 2026-10 schema saved by `npm run measure`.
import { describe, expect, it } from "vitest";
import { classify } from "../src/classify.ts";
import { estimateQuery } from "../src/estimate.ts";
import { parseQuery } from "../src/parse.ts";
import { loadSchema, returnTypeName } from "../src/schema.ts";
import { runCli } from "../src/cli.ts";
import { readFileSync } from "node:fs";
import { CONNECTION_COST, definedCost } from "../src/rules.ts";
import type { FieldNode } from "../src/parse.ts";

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
  it("prices money at 0 by its type, even with no field names known", () => {
    // An empty name table: without a schema the money field defaults to 1; with one, its
    // type (MoneyBag) makes it 0. (The full sweep left no unmeasured money field to use.)
    const q = `{ abandonedCheckouts(first: 1) { nodes { lineItems(first: 1) { nodes { discountedTotalPriceSet { shopMoney { amount } } } } } } }`;
    // 2 + 1 x (checkout 1 + lineItems (2 + 1 x (item 1 + MoneyBag 0 + MoneyV2 0)))
    expect(estimateQuery(q, { schema, manualCosts: {} })[0]!.total).toBe(6);
    // schema-free: 2 + 1 x (1 + (2 + 1 x (1 + 1 + 1)))
    expect(estimateQuery(q, { manualCosts: {} })[0]!.total).toBe(8);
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

describe("[SWEEP] fixtures/sweep.json", () => {
  interface Swept {
    kind: "scalar" | "object" | "connection";
    returnType: string;
    definedCost: number | null;
    nodesCost?: number | null;
  }
  const sweep = JSON.parse(readFileSync("fixtures/sweep.json", "utf8")) as { costs: Record<string, Swept> };

  it("every swept field's own cost matches the rules (schema-aware)", () => {
    const wrong: string[] = [];
    for (const [key, swept] of Object.entries(sweep.costs)) {
      const [parentType, name] = key.split(".") as [string, string];
      // definedCost only looks at the field's name; the rest of FieldNode doesn't matter here.
      const field = { name } as FieldNode;
      // Same parent kinds the estimator uses: root fields, plumbing under a connection, objects.
      const parentKind = parentType === "QueryRoot" ? "root" : parentType.endsWith("Connection") ? "connection" : "object";
      // The one connection that reports a definedCost of 1 instead of null (not encoded; see
      // docs/pricing-notes.md).
      if (key === "OnlineStoreTheme.files") continue;
      // Connections of plain strings (productTags, ...) are labelled "object" by the sweep,
      // but Shopify reports them like connections (null), and so do we (CONNECTION_COST).
      const isConnection = swept.kind === "connection" || (swept.definedCost === null && swept.returnType.endsWith("Connection"));
      const ours = definedCost(field, isConnection ? "connection" : swept.kind, parentKind, undefined, { parentType, returnType: swept.returnType });
      // Shopify reports a connection's own cost as null; we price it as CONNECTION_COST,
      // and one item (`nodes`) as an object (1).
      const expected = isConnection ? CONNECTION_COST : swept.definedCost;
      if (ours !== expected) wrong.push(`${key}: ours ${ours}, Shopify ${swept.definedCost}`);
      if (swept.kind === "connection" && swept.nodesCost !== 1) wrong.push(`${key}.nodes: Shopify ${swept.nodesCost}`);
    }
    expect(wrong).toEqual([]);
    expect(Object.keys(sweep.costs).length).toBeGreaterThan(5000);
  });

  it("Count fields cost 1, 10 or 0 depending on the field", () => {
    // 2 + 1 x (node 1 + transactionsCount 10) = 13
    expect(cost(`{ orders(first: 1) { nodes { transactionsCount { count } } } }`)).toBe(13);
    // subscriptionContract 1 + linesCount 0 (a Count that is free)
    expect(cost(`{ subscriptionContract(id: "1") { linesCount { count } } }`)).toBe(1);
  });

  it("small value objects are free by type", () => {
    // shop 1 + currencyFormats 0 + shopAddress 0
    expect(cost(`{ shop { currencyFormats { moneyFormat } shopAddress { city } } }`)).toBe(1);
  });

  it("InventoryLevel.deactivationAlert is a String that costs 1", () => {
    expect(cost(`{ location(id: "1") { inventoryLevels(first: 1) { nodes { deactivationAlert } } } }`)).toBe(5);
  });
});

describe("[ADVERSARIAL] root counts with a schema", () => {
  it("top-level counts cost 10 with the schema too", () => {
    expect(cost(`{ productsCount(query: "status:active") { count } ordersCount { count } customersCount { count } }`)).toBe(30);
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
