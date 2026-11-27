// Re-measures the root fields the full sweep skipped because Shopify rejected a placeholder
// argument (not the access-denied ones, which no placeholder can fix). Each field is sent
// alone, with the improved placeholders in scripts/placeholders.ts. Shopify computes a
// query's cost before running it, so when the only error is about the DATA (e.g. "Segment
// does not exist"), the cost breakdown is still valid and is kept, with the error noted.
// Results are merged into fixtures/sweep.json.
//
//   npx tsx scripts/sweep-retry.ts

import { readFileSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { getNamedType, parse, validate } from "graphql";
import { loadSchema } from "../src/schema.ts";
import { ShopifyClient, loadConfig } from "../src/shopify.ts";
import { connectionItem, kindOf, render } from "./placeholders.ts";

const PATH = "fixtures/sweep.json";
const sweep = JSON.parse(readFileSync(PATH, "utf8"));
const schema = loadSchema("fixtures/schema.json");
const root = schema.getQueryType()!;
loadDotenv({ quiet: true });
const client = new ShopifyClient(loadConfig(process.env));

const retry = (sweep.skipped as { field: string; reason: string }[]).filter(
  (s) => s.field.startsWith(`${root.name}.`) && !s.reason.includes("Access denied"),
);
const stillSkipped: { field: string; reason: string }[] = [];
for (const s of retry) {
  const field = root.getFields()[s.field.split(".")[1]!]!;
  const query = `query SweepRetry { ${render(field)} }`;
  const invalid = validate(schema, parse(query));
  if (invalid.length > 0) {
    stillSkipped.push({ field: s.field, reason: `invalid: ${invalid[0]!.message}` });
    continue;
  }
  try {
    const { body, cost } = await client.runQuery(query, 20);
    const own = cost.fields.find((f) => f.path.length === 1 && f.path[0] === field.name);
    const errors = (body.errors ?? []).map((e) => e.message);
    const kind = kindOf(field);
    // Not kept: access denied (the app can't use the field at all), or a missing/null own
    // cost on a non-connection (Shopify refused the arguments, so the breakdown is partial).
    const denied = errors.find((m) => /access denied/i.test(m));
    if (!own || denied || (own.definedCost === null && kind !== "connection")) {
      stillSkipped.push({ field: s.field, reason: denied ?? errors[0] ?? "no cost in breakdown" });
      continue;
    }
    const item = kind === "connection" ? cost.fields.find((f) => f.path.join(".") === [field.name, ...connectionItem(field).itemPath].join(".")) : undefined;
    sweep.costs[s.field] = {
      kind,
      returnType: getNamedType(field.type).name,
      definedCost: own.definedCost,
      ...(kind === "connection" ? { nodesCost: item?.definedCost ?? null } : {}),
      ...(errors.length > 0 ? { note: `measured with a data error: ${errors[0]}` } : {}),
    };
    console.log(`${s.field}: ${own.definedCost}${errors.length ? ` (data error: ${errors[0]!.slice(0, 50)})` : ""}`);
  } catch (e) {
    stillSkipped.push({ field: s.field, reason: (e as Error).message });
  }
}

const retried = new Set(retry.map((s) => s.field));
sweep.skipped = [...sweep.skipped.filter((s: { field: string }) => !retried.has(s.field)), ...stillSkipped];
sweep.costs = Object.fromEntries(Object.entries(sweep.costs).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(PATH, JSON.stringify(sweep, null, 2) + "\n");
console.log(`Retried ${retry.length}: measured ${retry.length - stillSkipped.length}, still skipped ${stillSkipped.length}.`);
for (const s of stillSkipped) console.log(`  ${s.field}: ${s.reason.slice(0, 100)}`);
