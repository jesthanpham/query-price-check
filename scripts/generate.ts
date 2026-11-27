// Generates a large, varied, reproducible set of read-only Admin API queries.
//
//   npm run generate            -> writes corpus/generated/q0001.graphql ... (default 320)
//   npm run generate -- 400     -> a different count
//
// Reproducible: the same SEED always produces the same queries, so anyone can regenerate
// the corpus and get identical files.
//
// The field catalogue below is written from Shopify's Admin API reference as best known on
// 2026-11-27. It has NOT yet been checked against the live schema: `npm run measure`
// downloads the schema first and drops any query that doesn't validate, reporting how many.

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { estimateQuery } from "../src/estimate.ts";
import { normalizeQuery } from "../src/corpus.ts";
import { MAX_QUERY_COST } from "../src/rules.ts";

const SEED = 20261127;
const OUT_DIR = "corpus/generated";
const PAGE_SIZES = [1, 5, 10, 25, 50, 100, 250];

// ---- A tiny seeded random number generator (mulberry32) -------------------------------
// Math.random can't be seeded, and reproducibility matters more than randomness quality.
function makeRng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
    /** `count` different items, in catalogue order. */
    some: <T>(items: readonly T[], count: number): T[] => {
      const chosen = new Set<number>();
      while (chosen.size < Math.min(count, items.length)) chosen.add(Math.floor(next() * items.length));
      return [...chosen].sort((x, y) => x - y).map((i) => items[i]!);
    },
  };
}
type Rng = ReturnType<typeof makeRng>;

// ---- The catalogue of types and fields ------------------------------------------------
interface TypeDef {
  scalars: string[];
  /** Single nested objects: field name -> type (and optional fixed arguments). */
  objects?: Record<string, string | { type: string; args: string }>;
  /** Paginated connections (take first/last, select edges/nodes): field name -> item type. */
  connections?: Record<string, string>;
  /** Plain lists that take a `first` argument but have no edges/nodes. */
  limitedLists?: Record<string, string>;
}

const TYPES: Record<string, TypeDef> = {
  Product: {
    scalars: ["id", "title", "handle", "status", "vendor", "productType", "createdAt", "updatedAt", "tags", "totalInventory", "descriptionHtml"],
    objects: { priceRangeV2: "ProductPriceRangeV2", seo: "SEO", featuredMedia: "Media" },
    connections: { variants: "ProductVariant", collections: "Collection", metafields: "Metafield", media: "Media" },
    limitedLists: { options: "ProductOption" },
  },
  ProductVariant: {
    scalars: ["id", "title", "sku", "price", "compareAtPrice", "barcode", "inventoryQuantity", "position", "availableForSale", "taxable", "createdAt"],
    objects: { product: "Product", inventoryItem: "InventoryItem" },
    connections: { metafields: "Metafield" },
  },
  InventoryItem: {
    scalars: ["id", "sku", "tracked", "requiresShipping", "createdAt", "countryCodeOfOrigin"],
    objects: { unitCost: "MoneyV2", variant: "ProductVariant" },
    connections: { inventoryLevels: "InventoryLevel" },
  },
  InventoryLevel: {
    scalars: ["id", "updatedAt", "canDeactivate"],
    objects: {
      location: "Location",
      item: "InventoryItem",
      quantities: { type: "InventoryQuantity", args: `(names: ["available", "on_hand"])` },
    },
  },
  InventoryQuantity: { scalars: ["name", "quantity"] },
  Location: {
    scalars: ["id", "name", "isActive", "fulfillsOnlineOrders", "createdAt"],
    objects: { address: "LocationAddress" },
    connections: { inventoryLevels: "InventoryLevel" },
  },
  LocationAddress: { scalars: ["address1", "city", "country", "countryCode", "zip"] },
  Collection: {
    scalars: ["id", "title", "handle", "updatedAt", "descriptionHtml", "sortOrder"],
    objects: { image: "Image", seo: "SEO", productsCount: "Count" },
    connections: { products: "Product", metafields: "Metafield" },
  },
  Customer: {
    scalars: ["id", "displayName", "firstName", "lastName", "createdAt", "updatedAt", "numberOfOrders", "tags", "note", "verifiedEmail"],
    objects: { amountSpent: "MoneyV2", defaultAddress: "MailingAddress" },
    connections: { orders: "Order", metafields: "Metafield" },
    limitedLists: { addresses: "MailingAddress" },
  },
  Order: {
    scalars: ["id", "name", "createdAt", "processedAt", "displayFinancialStatus", "displayFulfillmentStatus", "note", "tags", "currencyCode", "test"],
    objects: { customer: "Customer", totalPriceSet: "MoneyBag", subtotalPriceSet: "MoneyBag", shippingAddress: "MailingAddress" },
    connections: { lineItems: "LineItem", metafields: "Metafield" },
    limitedLists: { fulfillments: "Fulfillment" },
  },
  LineItem: {
    scalars: ["id", "title", "quantity", "sku", "name", "vendor", "requiresShipping", "currentQuantity"],
    objects: { originalUnitPriceSet: "MoneyBag", variant: "ProductVariant", product: "Product", image: "Image" },
  },
  Fulfillment: { scalars: ["id", "status", "createdAt", "name"] },
  Metafield: { scalars: ["id", "namespace", "key", "value", "type", "createdAt"] },
  MoneyBag: { scalars: [], objects: { shopMoney: "MoneyV2", presentmentMoney: "MoneyV2" } },
  MoneyV2: { scalars: ["amount", "currencyCode"] },
  MailingAddress: { scalars: ["address1", "city", "country", "countryCodeV2", "zip", "province"] },
  Image: { scalars: ["id", "url", "altText", "width", "height"] },
  SEO: { scalars: ["title", "description"] },
  Count: { scalars: ["count", "precision"] },
  ProductPriceRangeV2: { scalars: [], objects: { minVariantPrice: "MoneyV2", maxVariantPrice: "MoneyV2" } },
  ProductOption: { scalars: ["id", "name", "position"] },
  Media: { scalars: ["alt", "id", "mediaContentType", "status"], objects: { preview: "MediaPreviewImage" } },
  MediaPreviewImage: { scalars: ["status"], objects: { image: "Image" } },
  Shop: {
    scalars: ["name", "email", "myshopifyDomain", "currencyCode", "ianaTimezone", "contactEmail"],
    objects: { primaryDomain: "Domain" },
  },
  Domain: { scalars: ["id", "host", "url", "sslEnabled"] },
};

/** Root connections that support a search `query:` argument. */
const ROOT_CONNECTIONS: Record<string, string> = {
  products: "Product",
  productVariants: "ProductVariant",
  collections: "Collection",
  customers: "Customer",
  orders: "Order",
  locations: "Location",
  inventoryItems: "InventoryItem",
};
/** Root single-object lookups. IDs don't need to exist: requested cost ignores the data. */
const ROOT_OBJECTS: Record<string, { type: string; args: string }> = {
  shop: { type: "Shop", args: "" },
  product: { type: "Product", args: `(id: "gid://shopify/Product/1")` },
  order: { type: "Order", args: `(id: "gid://shopify/Order/1")` },
  customer: { type: "Customer", args: `(id: "gid://shopify/Customer/1")` },
  collection: { type: "Collection", args: `(id: "gid://shopify/Collection/1")` },
  location: { type: "Location", args: `(id: "gid://shopify/Location/1")` },
};
const SEARCHABLE = new Set(["products", "productVariants", "collections", "customers", "orders"]);

// ---- Building one query ---------------------------------------------------------------

/** How deep nested (non-scalar) fields go, counting the root field as level 1. */
type Depth = number;

class QueryBuilder {
  /** Named fragments used by this query, by fragment name. */
  readonly fragments = new Map<string, string>();

  constructor(private readonly rng: Rng) {}

  /**
   * The `{ ... }` body for a value of `typeName`. `levelsLeft` limits further nesting;
   * when `mustGoDeeper` is set, at least one child continues the chain so the query
   * really reaches its target depth.
   */
  selection(typeName: string, levelsLeft: Depth, mustGoDeeper: boolean, indent: string): string {
    const type = TYPES[typeName]!;
    const lines: string[] = [];
    const inner = indent + "  ";

    // Some plain fields, sometimes wrapped in a named fragment.
    const scalars = this.rng.some(type.scalars, this.rng.int(1, 4));
    if (scalars.length > 0 && this.rng.chance(0.15)) {
      const name = `${typeName}Fields${this.fragments.size + 1}`;
      this.fragments.set(name, `fragment ${name} on ${typeName} {\n${scalars.map((s) => `  ${s}`).join("\n")}\n}`);
      lines.push(`${inner}...${name}`);
    } else {
      lines.push(...scalars.map((s) => `${inner}${s}`));
    }

    if (levelsLeft > 0) {
      // Every nested field this type offers, as [field, kind].
      const nested: [string, "object" | "connection" | "list"][] = [
        ...Object.keys(type.objects ?? {}).map((f) => [f, "object"] as [string, "object"]),
        ...Object.keys(type.connections ?? {}).map((f) => [f, "connection"] as [string, "connection"]),
        ...Object.keys(type.limitedLists ?? {}).map((f) => [f, "list"] as [string, "list"]),
      ];
      const count = mustGoDeeper ? this.rng.int(1, 2) : this.rng.int(0, 2);
      const chosen = this.rng.some(nested, count);
      chosen.forEach(([field, kind], i) => {
        const deeper = mustGoDeeper && i === 0;
        lines.push(this.nestedField(type, field, kind, levelsLeft - 1, deeper, inner));
      });
    }

    // GraphQL needs at least one field in every selection.
    if (lines.length === 0) lines.push(`${inner}__typename`);
    return `{\n${lines.join("\n")}\n${indent}}`;
  }

  private nestedField(
    type: TypeDef,
    field: string,
    kind: "object" | "connection" | "list",
    levelsLeft: Depth,
    mustGoDeeper: boolean,
    indent: string,
  ): string {
    if (kind === "object") {
      const def = type.objects![field]!;
      const [childType, args] = typeof def === "string" ? [def, ""] : [def.type, def.args];
      return `${indent}${field}${args} ${this.selection(childType, levelsLeft, mustGoDeeper, indent)}`;
    }
    if (kind === "list") {
      const childType = type.limitedLists![field]!;
      const size = this.rng.pick([1, 3, 5, 10]);
      return `${indent}${field}(first: ${size}) ${this.selection(childType, levelsLeft, mustGoDeeper, indent)}`;
    }
    return this.connection(field, type.connections![field]!, "", levelsLeft, mustGoDeeper, indent);
  }

  /** A connection field, in either the edges/node or the nodes form, sized by first or last. */
  connection(
    field: string,
    itemType: string,
    extraArgs: string,
    levelsLeft: Depth,
    mustGoDeeper: boolean,
    indent: string,
  ): string {
    const paging = this.rng.chance(0.8) ? "first" : "last";
    const size = this.rng.pick(PAGE_SIZES);
    const inner = indent + "  ";
    const lines: string[] = [];

    if (this.rng.chance(0.25)) lines.push(`${inner}pageInfo {\n${inner}  hasNextPage\n${inner}  endCursor\n${inner}}`);
    if (this.rng.chance(0.5)) {
      const nodeIndent = inner + "  ";
      const cursor = this.rng.chance(0.3) ? `${nodeIndent}cursor\n` : "";
      lines.push(
        `${inner}edges {\n${cursor}${nodeIndent}node ${this.selection(itemType, levelsLeft, mustGoDeeper, nodeIndent)}\n${inner}}`,
      );
    } else {
      lines.push(`${inner}nodes ${this.selection(itemType, levelsLeft, mustGoDeeper, inner)}`);
    }
    return `${indent}${field}(${paging}: ${size}${extraArgs}) {\n${lines.join("\n")}\n${indent}}`;
  }

  /** One root field (a top-level connection or object) reaching `depth` levels. */
  rootField(depth: Depth, alias?: string): string {
    const prefix = alias ? `${alias}: ` : "";
    if (this.rng.chance(0.75)) {
      const field = this.rng.pick(Object.keys(ROOT_CONNECTIONS));
      const extra = SEARCHABLE.has(field) && this.rng.chance(0.2) ? `, query: "updated_at:>2020-01-01"` : "";
      const text = this.connection(field, ROOT_CONNECTIONS[field]!, extra, depth - 1, depth > 1, "  ");
      return `  ${prefix}${text.trimStart()}`;
    }
    const field = this.rng.pick(Object.keys(ROOT_OBJECTS));
    const { type, args } = ROOT_OBJECTS[field]!;
    return `  ${prefix}${field}${args} ${this.selection(type, depth - 1, depth > 1, "  ")}`;
  }
}

function generateOne(rng: Rng, index: number): string {
  const builder = new QueryBuilder(rng);
  const depth = rng.int(1, 4);
  // Most queries have one root field; some have two aliased ones, like a dashboard would.
  const roots = rng.chance(0.15)
    ? [builder.rootField(depth, "first"), builder.rootField(rng.int(1, depth), "second")]
    : [builder.rootField(depth)];
  const name = `Generated${String(index).padStart(4, "0")}`;
  const fragments = [...builder.fragments.values()];
  return [`query ${name} {\n${roots.join("\n")}\n}`, ...fragments].join("\n\n") + "\n";
}

// ---- Main -----------------------------------------------------------------------------

function main(): void {
  const target = Number(process.argv[2] ?? 320);
  const rng = makeRng(SEED);
  const seen = new Set<string>();
  const queries: string[] = [];
  let rejected = 0;

  while (queries.length < target) {
    const text = generateOne(rng, queries.length + 1);
    // Keep only queries our own estimate puts under Shopify's limit; Shopify rejects the rest.
    if (estimateQuery(text)[0]!.total > MAX_QUERY_COST) {
      rejected++;
      continue;
    }
    // Skip exact duplicates (ignoring the operation name, which always differs).
    const key = normalizeQuery(text.replace(/query Generated\d+/, "query Q"));
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(text);
  }

  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  queries.forEach((text, i) => {
    writeFileSync(`${OUT_DIR}/q${String(i + 1).padStart(4, "0")}.graphql`, `# Generated by scripts/generate.ts (seed ${SEED}). Do not edit.\n${text}`);
  });
  console.log(`Wrote ${queries.length} queries to ${OUT_DIR}/ (skipped ${rejected} estimated over ${MAX_QUERY_COST}).`);
}

main();
