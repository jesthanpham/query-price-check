// The ONLY file that talks to the network. Used by the measurement script, never by the CLI.
//
// Safety rules enforced here:
//   - It only ever contacts the store in SHOP_DOMAIN, and only if that store is listed in
//     ALLOWED_SHOPS (so a typo can't point it at someone else's store).
//   - It only sends queries. Anything containing a mutation or subscription is refused
//     before any request is made.
//   - The access token is kept in memory and never printed, logged or saved.
//
// Docs used (read 2026-11-27):
//   Client credentials grant:
//     https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant
//   Cost debug header and throttling:
//     https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits

import { Kind, parse } from "graphql";

export interface Config {
  shopDomain: string;
  clientId: string;
  clientSecret: string;
  apiVersion: string;
  allowedShops: string[];
}

/** The env variable behind each Config property, used in error messages. */
const ENV_NAMES = {
  shopDomain: "SHOP_DOMAIN",
  clientId: "SHOP_CLIENT_ID",
  clientSecret: "SHOP_CLIENT_SECRET",
  apiVersion: "API_VERSION",
  allowedShops: "ALLOWED_SHOPS",
} as const;

/** Reads and checks the five settings. Throws a friendly error instead of guessing. */
export function loadConfig(env: Record<string, string | undefined>): Config {
  const missing = Object.values(ENV_NAMES).filter((name) => !env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing setting${missing.length > 1 ? "s" : ""} in .env: ${missing.join(", ")}. ` +
        "Copy .env.example to .env and see SETUP.md.",
    );
  }

  const shopDomain = env.SHOP_DOMAIN!.trim().toLowerCase();
  const allowedShops = env.ALLOWED_SHOPS!.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  const apiVersion = env.API_VERSION!.trim();

  // A bare store hostname only: no scheme, path or port, and always a *.myshopify.com store.
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shopDomain)) {
    throw new Error(
      `SHOP_DOMAIN must look like "your-store.myshopify.com", got "${shopDomain}".`,
    );
  }
  if (!allowedShops.includes(shopDomain)) {
    throw new Error(
      `Refusing to run: SHOP_DOMAIN "${shopDomain}" is not listed in ALLOWED_SHOPS. ` +
        "Only add your own practice store there.",
    );
  }
  if (!/^\d{4}-\d{2}$/.test(apiVersion)) {
    throw new Error(`API_VERSION must look like "2026-10", got "${apiVersion}".`);
  }

  return {
    shopDomain,
    clientId: env.SHOP_CLIENT_ID!.trim(),
    clientSecret: env.SHOP_CLIENT_SECRET!.trim(),
    apiVersion,
    allowedShops,
  };
}

// ---------------------------------------------------------------------------------------
// Reading the cost out of a response
// ---------------------------------------------------------------------------------------

export interface ThrottleStatus {
  maximumAvailable: number;
  currentlyAvailable: number;
  restoreRate: number;
}

/**
 * One entry of Shopify's per-field breakdown (`extensions.cost.fields`).
 * Measured 2026-11-27 (API 2026-10): Shopify sends `definedCost: null` for some fields,
 * e.g. the connection in fixture 481852b1de883958, so the two parts can be null.
 */
export interface MeasuredField {
  path: string[];
  definedCost: number | null;
  requestedTotalCost: number;
  requestedChildrenCost: number | null;
}

export interface MeasuredCost {
  requestedQueryCost: number;
  /** Null when Shopify didn't run the query (e.g. it was throttled). */
  actualQueryCost: number | null;
  throttleStatus: ThrottleStatus | null;
  /** Empty when the cost-debug header wasn't honoured. */
  fields: MeasuredField[];
}

/** Pulls the cost information out of a GraphQL response body. Throws if it's missing. */
export function parseCost(body: unknown): MeasuredCost {
  const cost = (body as { extensions?: { cost?: Record<string, unknown> } })?.extensions?.cost;
  if (!cost || typeof cost.requestedQueryCost !== "number") {
    throw new Error("Response has no extensions.cost.requestedQueryCost.");
  }

  const fields: MeasuredField[] = [];
  for (const f of (cost.fields as unknown[] | undefined) ?? []) {
    const entry = f as Partial<MeasuredField>;
    if (
      !Array.isArray(entry.path) ||
      !isNumberOrNull(entry.definedCost) ||
      typeof entry.requestedTotalCost !== "number" ||
      !isNumberOrNull(entry.requestedChildrenCost)
    ) {
      throw new Error(`Unexpected entry in extensions.cost.fields: ${JSON.stringify(f)}`);
    }
    fields.push({
      path: entry.path.map(String),
      definedCost: entry.definedCost ?? null,
      requestedTotalCost: entry.requestedTotalCost,
      requestedChildrenCost: entry.requestedChildrenCost ?? null,
    });
  }

  return {
    requestedQueryCost: cost.requestedQueryCost,
    actualQueryCost: typeof cost.actualQueryCost === "number" ? cost.actualQueryCost : null,
    throttleStatus: (cost.throttleStatus as ThrottleStatus | undefined) ?? null,
    fields,
  };
}

function isNumberOrNull(value: unknown): boolean {
  return value === null || typeof value === "number";
}

// ---------------------------------------------------------------------------------------
// The client
// ---------------------------------------------------------------------------------------

export interface QueryResult {
  /** The full response body (data, errors, extensions). Contains no credentials. */
  body: { data?: unknown; errors?: { message: string; extensions?: { code?: string } }[] };
  cost: MeasuredCost;
  /**
   * The API version Shopify actually used (its X-Shopify-API-Version header). Shopify falls
   * back to another version when the requested one isn't available, so check this.
   */
  servedVersion?: string;
}

/** Throws unless every operation in `query` is a query (no mutations, no subscriptions). */
export function assertReadOnly(query: string): void {
  for (const def of parse(query).definitions) {
    if (def.kind === Kind.OPERATION_DEFINITION && def.operation !== "query") {
      throw new Error(`Refusing to send a ${def.operation}: this tool is read-only.`);
    }
  }
}

const MAX_ATTEMPTS = 5;
/** Refresh the token this long before Shopify says it expires. */
const TOKEN_MARGIN_MS = 60_000;

export class ShopifyClient {
  private token: string | undefined;
  private tokenExpiresAt = 0;
  /** The bucket status from the last response, used to pace the next request. */
  private lastThrottle: ThrottleStatus | null = null;

  constructor(
    private readonly config: Config,
    // Injected so tests can run without a network.
    private readonly fetchFn: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Sends one read-only query with the cost-debug header and returns the body and cost.
   * `expectedCost` (our own estimate) lets us wait for enough points before sending.
   */
  async runQuery(query: string, expectedCost = 0): Promise<QueryResult> {
    assertReadOnly(query);

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      await this.waitForPoints(expectedCost);

      const res = await this.fetchFn(
        `https://${this.config.shopDomain}/admin/api/${this.config.apiVersion}/graphql.json`,
        {
          method: "POST",
          // Never follow a redirect: the allow-list only checks the first URL, and a redirect
          // could carry the token (or a 307/308 the client secret) to another host.
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Access-Token": await this.getToken(),
            // Asks Shopify for the per-field breakdown at extensions.cost.fields.
            "Shopify-GraphQL-Cost-Debug": "1",
          },
          body: JSON.stringify({ query }),
        },
      );

      if (res.status === 429) {
        await this.sleep(backoffMs(attempt));
        continue;
      }
      if (!res.ok) throw new Error(`Shopify returned HTTP ${res.status}: ${await safeText(res)}`);

      const body = (await res.json()) as QueryResult["body"];
      // Some errors (e.g. ACCESS_DENIED) come back with no cost at all; show Shopify's message.
      const hasCost = (body as { extensions?: { cost?: unknown } }).extensions?.cost !== undefined;
      if (!hasCost && body.errors?.length) throw new Error(`Shopify error: ${body.errors[0]!.message}`);
      const cost = parseCost(body);
      this.lastThrottle = cost.throttleStatus;

      const throttled = body.errors?.some((e) => e.extensions?.code === "THROTTLED");
      if (!throttled) return { body, cost, servedVersion: res.headers?.get("x-shopify-api-version") ?? undefined };

      // Wait long enough for the bucket to refill to this query's cost, then try again
      // (no point waiting after the last attempt).
      if (attempt < MAX_ATTEMPTS) {
        await this.sleep(Math.max(refillMs(cost.requestedQueryCost, cost.throttleStatus), backoffMs(attempt)));
      }
    }
    throw new Error(`Still throttled after ${MAX_ATTEMPTS} attempts.`);
  }

  /** If the last response showed too few points left for this query, wait for a refill. */
  private async waitForPoints(expectedCost: number): Promise<void> {
    const wait = refillMs(expectedCost, this.lastThrottle);
    if (wait > 0) await this.sleep(wait);
  }

  /** Gets (and caches) an access token with the client credentials grant. */
  private async getToken(): Promise<string> {
    if (this.token && this.now() < this.tokenExpiresAt - TOKEN_MARGIN_MS) return this.token;

    const res = await this.fetchFn(`https://${this.config.shopDomain}/admin/oauth/access_token`, {
      method: "POST",
      redirect: "error", // see runQuery: never send credentials to a redirected host
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      }),
    });
    if (!res.ok) {
      // The error body is Shopify's message, not our secret, so it is safe to show.
      throw new Error(
        `Could not get an access token (HTTP ${res.status}): ${await safeText(res)}. ` +
          "Check the client ID/secret, and that the app is installed on this store in the same organization.",
      );
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!json.access_token) throw new Error("Token response had no access_token.");

    this.token = json.access_token;
    // Shopify documents expires_in as always 86399 (24h); assume that if it's missing, rather
    // than treating the token as already expired and fetching a new one for every query.
    this.tokenExpiresAt = this.now() + (json.expires_in ?? 86399) * 1000;
    return this.token;
  }
}

/** Milliseconds until the bucket holds `needed` points, given its restore rate per second. */
export function refillMs(needed: number, status: ThrottleStatus | null): number {
  if (!status || status.restoreRate <= 0) return 0;
  const shortfall = needed - status.currentlyAvailable;
  return shortfall > 0 ? Math.ceil((shortfall / status.restoreRate) * 1000) : 0;
}

/** 1s, 2s, 4s, 8s... between retries. */
export function backoffMs(attempt: number): number {
  return 1000 * 2 ** (attempt - 1);
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 300);
  } catch {
    return "(no body)";
  }
}
