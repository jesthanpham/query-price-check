// Tests for the Shopify client. No network: `fetch` is replaced with a fake that records
// requests and replays saved response bodies from fixtures/responses/.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ShopifyClient,
  assertReadOnly,
  backoffMs,
  loadConfig,
  parseCost,
  refillMs,
  type Config,
} from "../src/shopify.ts";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(`fixtures/responses/${name}.json`, "utf8"));
}

const goodEnv = {
  SHOP_DOMAIN: "practice-store.myshopify.com",
  SHOP_CLIENT_ID: "id",
  SHOP_CLIENT_SECRET: "fake-secret-7f3a",
  API_VERSION: "2026-10",
  ALLOWED_SHOPS: "practice-store.myshopify.com, other-practice.myshopify.com",
};

describe("loadConfig", () => {
  it("reads all five settings", () => {
    expect(loadConfig(goodEnv)).toEqual({
      shopDomain: "practice-store.myshopify.com",
      clientId: "id",
      clientSecret: "fake-secret-7f3a",
      apiVersion: "2026-10",
      allowedShops: ["practice-store.myshopify.com", "other-practice.myshopify.com"],
    });
  });

  it("names every missing setting", () => {
    expect(() => loadConfig({ ...goodEnv, SHOP_CLIENT_SECRET: "", API_VERSION: undefined })).toThrow(
      /SHOP_CLIENT_SECRET, API_VERSION/,
    );
  });

  it("refuses a store that isn't on the allow-list", () => {
    expect(() => loadConfig({ ...goodEnv, SHOP_DOMAIN: "someone-else.myshopify.com" })).toThrow(
      /not listed in ALLOWED_SHOPS/,
    );
  });

  it("refuses domains that aren't *.myshopify.com, even if allow-listed", () => {
    for (const domain of ["example.com", "https://x.myshopify.com", "x.myshopify.com.evil.com"]) {
      expect(() => loadConfig({ ...goodEnv, SHOP_DOMAIN: domain, ALLOWED_SHOPS: domain })).toThrow(
        /myshopify\.com/,
      );
    }
  });

  it("checks the API version format", () => {
    expect(() => loadConfig({ ...goodEnv, API_VERSION: "latest" })).toThrow(/API_VERSION/);
  });
});

describe("parseCost", () => {
  it("reads the totals and the per-field breakdown", () => {
    const cost = parseCost(fixture("with-debug-fields"));
    expect(cost.requestedQueryCost).toBe(1);
    expect(cost.actualQueryCost).toBe(1);
    expect(cost.throttleStatus?.restoreRate).toBe(50);
    expect(cost.fields).toContainEqual({
      path: ["shop"],
      definedCost: 1,
      requestedTotalCost: 1,
      requestedChildrenCost: 0,
    });
  });

  it("returns an empty breakdown when the debug header wasn't honoured", () => {
    expect(parseCost(fixture("without-debug-fields")).fields).toEqual([]);
  });

  it("allows a null actualQueryCost (query not run)", () => {
    expect(parseCost(fixture("throttled")).actualQueryCost).toBeNull();
  });

  it("throws when cost information is missing", () => {
    expect(() => parseCost({ data: {} })).toThrow(/requestedQueryCost/);
    expect(() => parseCost(null)).toThrow();
  });

  it("accepts null definedCost/requestedChildrenCost, as Shopify really sends", () => {
    // This entry is copied from a real 2026-10 response (fixture 481852b1de883958).
    const real = { path: ["inventoryItems"], definedCost: null, requestedTotalCost: 11, requestedChildrenCost: 1 };
    const body = { extensions: { cost: { requestedQueryCost: 11, fields: [real] } } };
    expect(parseCost(body).fields).toEqual([real]);
  });

  it("throws on a breakdown entry with an unexpected shape", () => {
    const body = { extensions: { cost: { requestedQueryCost: 1, fields: [{ path: "shop" }] } } };
    expect(() => parseCost(body)).toThrow(/Unexpected entry/);
  });
});

describe("assertReadOnly", () => {
  it("allows queries and refuses mutations and subscriptions", () => {
    expect(() => assertReadOnly(`{ shop { name } }`)).not.toThrow();
    expect(() => assertReadOnly(`query A { shop { id } } mutation B { x }`)).toThrow(/read-only/);
    expect(() => assertReadOnly(`subscription { x }`)).toThrow(/read-only/);
  });
});

describe("throttle maths", () => {
  it("refillMs waits for the shortfall at the restore rate", () => {
    const status = { maximumAvailable: 1000, currentlyAvailable: 2, restoreRate: 50 };
    expect(refillMs(202, status)).toBe(4000); // 200 points short at 50/s
    expect(refillMs(1, status)).toBe(0);
    expect(refillMs(500, null)).toBe(0);
  });
  it("backoffMs doubles each attempt", () => {
    expect([1, 2, 3].map(backoffMs)).toEqual([1000, 2000, 4000]);
  });
});

// ---- The client, with a fake fetch -------------------------------------------------------

interface Recorded {
  url: string;
  init: RequestInit;
}

function fakeFetch(responses: { status?: number; body: unknown }[]) {
  const calls: Recorded[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const config: Config = loadConfig(goodEnv);
const token = { body: { access_token: "shpat_test", scope: "read_products", expires_in: 86399 } };

describe("ShopifyClient", () => {
  it("gets a token, then sends the query with the token and debug header", async () => {
    const { fn, calls } = fakeFetch([token, { body: fixture("with-debug-fields") }]);
    const client = new ShopifyClient(config, fn, async () => {});
    const result = await client.runQuery(`{ shop { name } }`);

    expect(result.cost.requestedQueryCost).toBe(1);
    expect(calls[0]!.url).toBe("https://practice-store.myshopify.com/admin/oauth/access_token");
    expect(String(calls[0]!.init.body)).toContain("grant_type=client_credentials");
    expect(calls[1]!.url).toBe("https://practice-store.myshopify.com/admin/api/2026-10/graphql.json");
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(headers["X-Shopify-Access-Token"]).toBe("shpat_test");
    expect(headers["Shopify-GraphQL-Cost-Debug"]).toBe("1");
  });

  it("reuses the token for later queries", async () => {
    const ok = { body: fixture("with-debug-fields") };
    const { fn, calls } = fakeFetch([token, ok, ok]);
    const client = new ShopifyClient(config, fn, async () => {});
    await client.runQuery(`{ shop { name } }`);
    await client.runQuery(`{ shop { name } }`);
    expect(calls.filter((c) => c.url.endsWith("access_token"))).toHaveLength(1);
  });

  it("waits and retries when throttled", async () => {
    const waits: number[] = [];
    const { fn } = fakeFetch([token, { body: fixture("throttled") }, { body: fixture("with-debug-fields") }]);
    const client = new ShopifyClient(config, fn, async (ms) => void waits.push(ms));
    const result = await client.runQuery(`{ shop { name } }`);
    expect(result.cost.actualQueryCost).toBe(1);
    expect(waits).toContain(4000); // (202 - 2) / 50 per second
  });

  it("retries on HTTP 429", async () => {
    const { fn } = fakeFetch([token, { status: 429, body: {} }, { body: fixture("with-debug-fields") }]);
    const client = new ShopifyClient(config, fn, async () => {});
    expect((await client.runQuery(`{ shop { name } }`)).cost.requestedQueryCost).toBe(1);
  });

  it("never sends a mutation", async () => {
    const { fn, calls } = fakeFetch([]);
    const client = new ShopifyClient(config, fn, async () => {});
    await expect(client.runQuery(`mutation { productDelete(input: {id: "1"}) { deletedProductId } }`)).rejects.toThrow(
      /read-only/,
    );
    expect(calls).toHaveLength(0);
  });

  it("never follows redirects (both requests use redirect: error)", async () => {
    const { fn, calls } = fakeFetch([token, { body: fixture("with-debug-fields") }]);
    await new ShopifyClient(config, fn, async () => {}).runQuery(`{ shop { name } }`);
    expect(calls.map((c) => c.init.redirect)).toEqual(["error", "error"]);
  });

  it("shows Shopify's error message when a response has errors but no cost", async () => {
    const denied = { body: { errors: [{ message: "Access denied for deliveryProfile field." }] } };
    const { fn } = fakeFetch([token, denied]);
    const client = new ShopifyClient(config, fn, async () => {});
    await expect(client.runQuery(`{ shop { name } }`)).rejects.toThrow(/Access denied for deliveryProfile/);
  });

  it("explains a failed token request without echoing the secret", async () => {
    const { fn } = fakeFetch([{ status: 400, body: { error: "shop_not_permitted" } }]);
    const client = new ShopifyClient(config, fn, async () => {});
    const err = await client.runQuery(`{ shop { name } }`).catch((e: Error) => e);
    expect(String(err)).toContain("shop_not_permitted");
    expect(String(err)).not.toContain("fake-secret-7f3a");
  });
});
