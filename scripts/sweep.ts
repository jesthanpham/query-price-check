// Field sweep: measures the cost Shopify sets on each field ON ITS OWN (definedCost), many
// fields per query, so hand-set costs are found systematically instead of by accident.
//
//   npm run sweep -- --dry-run   build and validate the queries, send nothing
//   npm run sweep                send them (read-only) and write fixtures/sweep.json
//
// How: starting from the root connections the app can read, each object type gets ONE query
// that selects every field of that type callable without arguments, each as cheaply as it
// can be selected:
//   scalar/enum             title
//   object/interface/union  featuredMedia { __typename }    (__typename is free)
//   connection              variants(first: 1) { nodes { __typename } }
// Shopify's per-field breakdown then gives each field's definedCost directly. The types
// those fields return are queued and swept the same way (breadth-first, up to MAX_DEPTH).
// If Shopify rejects a query (usually "Access denied for X field" because the app lacks a
// scope), the named fields are dropped and the query is retried; if no field is named,
// the field list is split in half until the bad field is isolated.

import { writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import {
  getNamedType,
  getNullableType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  isUnionType,
  parse,
  validate,
  type GraphQLField,
} from "graphql";
import { loadSchema } from "../src/schema.ts";
import { ShopifyClient, loadConfig } from "../src/shopify.ts";

const OUT_PATH = "fixtures/sweep.json";
/** The root fields the app's read scopes cover (same as scripts/generate-fresh.ts) + shop. */
const ROOTS = ["products", "productVariants", "collections", "customers", "orders", "locations", "inventoryItems", "shop"];
/** QueryRoot is depth 0, Product depth 1, ProductVariant (via Product.variants) depth 2... */
const MAX_DEPTH = 3;
/** Hard cap on queries sent, so a mistake can't burn through the rate limit. */
const MAX_QUERIES = 400;

const schema = loadSchema("fixtures/schema.json");
const dryRun = process.argv.includes("--dry-run");

type Field = GraphQLField<unknown, unknown>;
type Kind = "scalar" | "object" | "connection";

/** One step on the way from the root to the type being swept, e.g. products(first: 1) { nodes { ... */
interface Step {
  field: string;
  args: string;
  connection: boolean;
}

interface Measured {
  kind: Kind;
  returnType: string;
  /** Shopify's own cost for this field. Null for connections (Shopify reports null). */
  definedCost: number | null;
  /** Connections only: definedCost of `nodes` (the cost of one item object). */
  nodesCost?: number | null;
}

const costs: Record<string, Measured> = {};
const skipped: { field: string; reason: string }[] = [];
let queriesSent = 0;

function kindOf(field: Field): Kind {
  const named = getNamedType(field.type);
  if (isScalarType(named) || isEnumType(named)) return "scalar";
  return named.name.endsWith("Connection") ? "connection" : "object";
}

/** Same filter as scripts/generate-fresh.ts: no required arguments without a default. */
function callableBare(field: Field): boolean {
  return field.args.every((a) => !isNonNullType(a.type) || a.defaultValue !== undefined);
}

const takesFirst = (field: Field) => field.args.some((a) => a.name === "first");

/** The cheapest way to select a field (see the header comment). */
function render(field: Field): string {
  const kind = kindOf(field);
  if (kind === "scalar") return field.name;
  if (kind === "connection") return `${field.name}${takesFirst(field) ? "(first: 1)" : ""} { nodes { __typename } }`;
  const isList = isListType(getNullableType(field.type));
  return `${field.name}${isList && takesFirst(field) ? "(first: 1)" : ""} { __typename }`;
}

/** Wraps `inner` in the steps that lead to the swept type. Returns the query and the path prefix. */
function wrap(steps: Step[], inner: string): { query: string; prefix: string[] } {
  let body = inner;
  const prefix: string[] = [];
  for (const s of steps) prefix.push(s.field, ...(s.connection ? ["nodes"] : []));
  for (const s of [...steps].reverse()) {
    body = s.connection ? `${s.field}${s.args} { nodes { ${body} } }` : `${s.field}${s.args} { ${body} }`;
  }
  return { query: `query Sweep { ${body} }`, prefix };
}

/** Field names Shopify blames in its error messages, e.g. "Access denied for risks field." */
function blamedFields(messages: string[], candidates: string[]): string[] {
  const named = messages.flatMap((m) => [...m.matchAll(/Access denied for (\w+) field/g)].map((x) => x[1]!));
  return candidates.filter((c) => named.includes(c));
}

/**
 * Measures `fields` of `typeName` in one query (or several, after errors). Returns the
 * fields that were measured, so their types can be swept next.
 */
async function measureFields(client: ShopifyClient | undefined, typeName: string, steps: Step[], fields: Field[]): Promise<Field[]> {
  if (fields.length === 0) return [];
  const { query, prefix } = wrap(steps, fields.map(render).join(" "));
  const invalid = validate(schema, parse(query));
  if (invalid.length > 0) throw new Error(`Sweep built an invalid query for ${typeName}: ${invalid[0]!.message}`);
  if (!client) return fields; // dry run
  if (queriesSent >= MAX_QUERIES) {
    for (const f of fields) skipped.push({ field: `${typeName}.${f.name}`, reason: "query cap reached" });
    return [];
  }

  queriesSent++;
  let messages: string[];
  let breakdown: Map<string, { definedCost: number | null }> | undefined;
  try {
    const { body, cost } = await client.runQuery(query, 50);
    messages = (body.errors ?? []).map((e) => e.message);
    breakdown = new Map(cost.fields.map((f) => [f.path.join("."), f]));
  } catch (e) {
    // Errors with no cost at all (e.g. ACCESS_DENIED) are thrown by runQuery.
    messages = [(e as Error).message];
  }

  if (messages.length === 0 && breakdown) {
    for (const f of fields) {
      const path = [...prefix, f.name].join(".");
      const entry: Measured = {
        kind: kindOf(f),
        returnType: getNamedType(f.type).name,
        definedCost: breakdown.get(path)?.definedCost ?? null,
      };
      if (entry.kind === "connection") entry.nodesCost = breakdown.get(`${path}.nodes`)?.definedCost ?? null;
      costs[`${typeName}.${f.name}`] = entry;
    }
    return fields;
  }

  // Something failed. Drop the fields Shopify named and retry; otherwise split the list.
  const blamed = blamedFields(messages, fields.map((f) => f.name));
  if (blamed.length > 0) {
    for (const name of blamed) skipped.push({ field: `${typeName}.${name}`, reason: messages.find((m) => m.includes(name))! });
    return measureFields(client, typeName, steps, fields.filter((f) => !blamed.includes(f.name)));
  }
  if (fields.length === 1) {
    skipped.push({ field: `${typeName}.${fields[0]!.name}`, reason: messages[0]! });
    return [];
  }
  const half = Math.ceil(fields.length / 2);
  return [
    ...(await measureFields(client, typeName, steps, fields.slice(0, half))),
    ...(await measureFields(client, typeName, steps, fields.slice(half))),
  ];
}

async function main(): Promise<void> {
  let client: ShopifyClient | undefined;
  if (!dryRun) {
    loadDotenv({ quiet: true });
    client = new ShopifyClient(loadConfig(process.env));
  }

  // Breadth-first over types, so each type is swept via its shortest path from the root.
  const queue: { typeName: string; steps: Step[]; only?: string[] }[] = [
    { typeName: schema.getQueryType()!.name, steps: [], only: ROOTS },
  ];
  const queued = new Set(queue.map((q) => q.typeName));
  while (queue.length > 0) {
    const { typeName, steps, only } = queue.shift()!;
    const type = schema.getType(typeName);
    if (!isObjectType(type) && !isInterfaceType(type)) continue;

    const all = Object.values(type.getFields()).filter((f) => !only || only.includes(f.name));
    for (const f of all) {
      if (!callableBare(f)) skipped.push({ field: `${typeName}.${f.name}`, reason: "needs arguments" });
      else if (f.deprecationReason) skipped.push({ field: `${typeName}.${f.name}`, reason: "deprecated" });
    }
    const fields = all.filter((f) => callableBare(f) && !f.deprecationReason);
    const measured = await measureFields(client, typeName, steps, fields);
    console.log(`${typeName} (depth ${steps.length}): ${measured.length}/${fields.length} fields`);

    if (steps.length >= MAX_DEPTH) continue;
    for (const f of measured) {
      const kind = kindOf(f);
      // A connection's items are the `nodes` type; anything else is the field's own type.
      let next = getNamedType(f.type).name;
      if (kind === "connection") next = getNamedType((schema.getType(next) as { getFields(): Record<string, Field> }).getFields().nodes!.type).name;
      const nextType = schema.getType(next);
      if (kind === "scalar" || queued.has(next) || isUnionType(nextType)) continue;
      queued.add(next);
      const isList = isListType(getNullableType(f.type));
      const args = takesFirst(f) && (kind === "connection" || isList) ? "(first: 1)" : "";
      queue.push({ typeName: next, steps: [...steps, { field: f.name, args, connection: kind === "connection" }] });
    }
  }

  if (dryRun) {
    console.log(`Dry run: ${queued.size} types would be swept.`);
    return;
  }
  const sorted = Object.fromEntries(Object.entries(costs).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    OUT_PATH,
    JSON.stringify({ apiVersion: process.env.API_VERSION, sweptAt: new Date().toISOString(), queriesSent, maxDepth: MAX_DEPTH, costs: sorted, skipped }, null, 2) + "\n",
  );
  console.log(`Sent ${queriesSent} queries. Measured ${Object.keys(costs).length} fields, skipped ${skipped.length}. Wrote ${OUT_PATH}.`);
}

await main();
