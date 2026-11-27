// Field sweep: measures the cost Shopify sets on each field ON ITS OWN (definedCost), many
// fields per query, so hand-set costs are found systematically instead of by accident.
//
//   npm run sweep -- --dry-run   build and validate the queries, send nothing
//   npm run sweep                send them (read-only) and write fixtures/sweep.json
//
// How: starting from EVERY root field, each object/interface type gets ONE query that
// selects every field of that type (deprecated ones too), each as cheaply as it can be
// selected:
//   scalar/enum             title
//   object/interface/union  featuredMedia { __typename }    (__typename is free)
//   connection              variants(first: 1) { nodes { __typename } }
// Required arguments get placeholder values (exampleValue below: IDs like
// "gid://shopify/Product/1", the first enum value, ...). A fake ID just returns null, and the
// cost is computed from the query before anything runs, so the cost is still measured.
// Shopify's per-field breakdown then gives each field's definedCost directly. The types
// those fields return are queued and swept the same way, breadth-first, with no depth
// limit. For interfaces and unions, each possible concrete type is reached with `... on X`.
// If Shopify rejects a query (usually "Access denied for X field" because the app lacks a
// scope), the named fields are dropped and the query is retried; if no field is named,
// the field list is split in half until the bad field is isolated.

import { writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import {
  getNamedType,
  isInputObjectType,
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
  type GraphQLInputType,
} from "graphql";
import { loadSchema } from "../src/schema.ts";
import { ShopifyClient, loadConfig } from "../src/shopify.ts";

const OUT_PATH = "fixtures/sweep.json";
/** Hard cap on queries sent, so a mistake can't burn through the rate limit. */
const MAX_QUERIES = 3000;

const schema = loadSchema("fixtures/schema.json");
const dryRun = process.argv.includes("--dry-run");

type Field = GraphQLField<unknown, unknown>;
type Kind = "scalar" | "object" | "connection";

/** One step on the way from the root to the type being swept, e.g. products(first: 1) { nodes { ... */
interface Step {
  field: string;
  args: string;
  /** For a connection, how to reach one item: ["nodes"], or ["edges", "node"] when there's no `nodes`. */
  itemPath: string[];
  /** Set when the swept type is one possible type of an interface/union: `... on X { }`. */
  onType?: string;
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
  if (!named.name.endsWith("Connection")) return "object";
  // A few "...Connection" types list plain strings, with no items to select: price them as objects.
  const nodes = (named as { getFields(): Record<string, Field> }).getFields().nodes;
  const plain = nodes && (isScalarType(getNamedType(nodes.type)) || isEnumType(getNamedType(nodes.type)));
  return plain ? "object" : "connection";
}

/** For a connection field: the path to one item and the item's type name. */
function connectionItem(field: Field): { itemPath: string[]; itemType: string } {
  const fields = (getNamedType(field.type) as { getFields(): Record<string, Field> }).getFields();
  if (fields.nodes) return { itemPath: ["nodes"], itemType: getNamedType(fields.nodes.type).name };
  const edgeFields = (getNamedType(fields.edges!.type) as { getFields(): Record<string, Field> }).getFields();
  return { itemPath: ["edges", "node"], itemType: getNamedType(edgeFields.node!.type).name };
}

/** `a { b { inner } }` for path ["a", "b"]. */
const nest = (path: string[], inner: string) => path.reduceRight((body, name) => `${name} { ${body} }`, inner);

const takesFirst = (field: Field) => field.args.some((a) => a.name === "first");

/** "inventoryItemId" -> "InventoryItem": the type an ID argument most likely points at. */
function idType(argName: string, field: Field): string {
  const stem = argName.replace(/Ids?$/, "");
  if (stem !== "" && stem !== argName) return stem[0]!.toUpperCase() + stem.slice(1);
  return getNamedType(field.type).name.replace(/Connection$/, "");
}

/** A placeholder value for a required argument, as GraphQL text, or undefined if we can't make one. */
function exampleValue(type: GraphQLInputType, argName: string, field: Field, depth = 0): string | undefined {
  const t = getNullableType(type);
  if (isListType(t)) {
    const item = exampleValue(t.ofType, argName, field, depth);
    return item === undefined ? undefined : `[${item}]`;
  }
  if (isEnumType(t)) return t.getValues()[0]?.name;
  if (isInputObjectType(t)) {
    if (depth > 3) return undefined;
    const parts: string[] = [];
    for (const f of Object.values(t.getFields())) {
      if (!isNonNullType(f.type) || f.defaultValue !== undefined) continue;
      const v = exampleValue(f.type, f.name, field, depth + 1);
      if (v === undefined) return undefined;
      parts.push(`${f.name}: ${v}`);
    }
    return `{ ${parts.join(", ")} }`;
  }
  switch (t.name) {
    case "ID": return `"gid://shopify/${idType(argName, field)}/1"`;
    case "Int": return "1";
    case "Float": return "1.0";
    case "Boolean": return "false";
    case "DateTime": return `"2026-01-01T00:00:00Z"`;
    case "Date": return `"2026-01-01"`;
    case "URL": return `"https://example.com"`;
    default: return `"1"`; // String, Decimal, Money, JSON, ... all accept a string
  }
}

/** Argument text for a field: placeholders for required args, `first: 1` for lists. Undefined if impossible. */
function argsFor(field: Field): string | undefined {
  const parts: string[] = [];
  for (const a of field.args) {
    if (!isNonNullType(a.type) || a.defaultValue !== undefined) continue;
    const v = exampleValue(a.type, a.name, field);
    if (v === undefined) return undefined;
    parts.push(`${a.name}: ${v}`);
  }
  const listy = kindOf(field) === "connection" || isListType(getNullableType(field.type));
  if (takesFirst(field) && listy && !parts.some((p) => p.startsWith("first:"))) parts.push("first: 1");
  return parts.length > 0 ? `(${parts.join(", ")})` : "";
}

/** The cheapest way to select a field (see the header comment). */
function render(field: Field): string {
  const kind = kindOf(field);
  const args = argsFor(field) ?? "";
  if (kind === "scalar") return `${field.name}${args}`;
  if (kind === "connection") return `${field.name}${args} { ${nest(connectionItem(field).itemPath, "__typename")} }`;
  return `${field.name}${args} { __typename }`;
}

/** Wraps `inner` in the steps that lead to the swept type. Returns the query and the path prefix. */
function wrap(steps: Step[], inner: string): { query: string; prefix: string[] } {
  let body = inner;
  const prefix: string[] = [];
  for (const s of steps) prefix.push(s.field, ...s.itemPath);
  for (const s of [...steps].reverse()) {
    const inner = s.onType ? `... on ${s.onType} { ${body} }` : body;
    body = `${s.field}${s.args} { ${nest(s.itemPath, inner)} }`;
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
      if (entry.kind === "connection") {
        entry.nodesCost = breakdown.get(`${path}.${connectionItem(f).itemPath.join(".")}`)?.definedCost ?? null;
      }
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
  const queue: { typeName: string; steps: Step[] }[] = [{ typeName: schema.getQueryType()!.name, steps: [] }];
  const queued = new Set(queue.map((q) => q.typeName));
  const enqueue = (typeName: string, step: Step, steps: Step[]) => {
    if (queued.has(typeName)) return;
    queued.add(typeName);
    queue.push({ typeName, steps: [...steps, step] });
  };
  while (queue.length > 0) {
    const { typeName, steps } = queue.shift()!;
    const type = schema.getType(typeName);
    if (!isObjectType(type) && !isInterfaceType(type)) continue;

    const all = Object.values(type.getFields());
    for (const f of all) {
      if (argsFor(f) === undefined) skipped.push({ field: `${typeName}.${f.name}`, reason: "needs arguments we can't fill" });
    }
    const fields = all.filter((f) => argsFor(f) !== undefined);
    const measured = await measureFields(client, typeName, steps, fields);
    console.log(`${typeName} (depth ${steps.length}): ${measured.length}/${fields.length} fields`);

    for (const f of measured) {
      const kind = kindOf(f);
      if (kind === "scalar") continue;
      // A connection's items are the `nodes` (or `edges.node`) type; anything else is the field's own type.
      const item = kind === "connection" ? connectionItem(f) : { itemPath: [], itemType: getNamedType(f.type).name };
      const next = item.itemType;
      const nextType = schema.getType(next)!;
      const step: Step = { field: f.name, args: argsFor(f)!, itemPath: item.itemPath };
      // An interface's own fields are swept on the interface; a union has none.
      if (!isUnionType(nextType)) enqueue(next, step, steps);
      // Each possible concrete type of an interface or union, through `... on X`.
      if (isUnionType(nextType) || isInterfaceType(nextType)) {
        for (const possible of schema.getPossibleTypes(nextType)) enqueue(possible.name, { ...step, onType: possible.name }, steps);
      }
    }
  }

  if (dryRun) {
    console.log(`Dry run: ${queued.size} types would be swept.`);
    return;
  }
  const sorted = Object.fromEntries(Object.entries(costs).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(
    OUT_PATH,
    JSON.stringify({ apiVersion: process.env.API_VERSION, sweptAt: new Date().toISOString(), queriesSent, typesSwept: queued.size, costs: sorted, skipped }, null, 2) + "\n",
  );
  console.log(`Sent ${queriesSent} queries. Measured ${Object.keys(costs).length} fields, skipped ${skipped.length}. Wrote ${OUT_PATH}.`);
}

await main();
