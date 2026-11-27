// Imports REAL Admin API queries written by other people, as an external test set.
//
//   npx tsx scripts/import-external.ts <folder of downloaded .graphql files> <source note>
//
// Source used: Microsoft's Business Central Shopify connector (github.com/microsoft/BCApps,
// src/Apps/W1/Shopify/App/.resources/graphql/, MIT licence). Each file there is JSON,
// {"query": "..."}, with {{Placeholders}} filled in at runtime. This script:
//   - skips mutations (qpc is read-only),
//   - removes `after: "{{After}}"` cursors (a cursor doesn't change the cost, and a fake one
//     would make Shopify return an error),
//   - fills the few bare placeholders with fixed values (FIXED below),
//   - fills every other placeholder (they are inside strings: IDs, dates, search text) with 1,
//   - keeps only queries valid against the 2026-10 schema, and logs why others were dropped.
// Writes corpus-external/queries/*.graphql and corpus-external/split.json (set "external").
// Commit both BEFORE measuring.

import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parse, validate } from "graphql";
import { EXTERNAL_SPLIT_PATH, queryHash, type SplitFile } from "../src/corpus.ts";
import { loadSchema } from "../src/schema.ts";

const OUT_DIR = "corpus-external/queries";
/** Placeholders that need a specific value (most are bare enums/numbers outside quotes). */
const FIXED: Record<string, string> = {
  OwnerType: "PRODUCT",
  WebhookTopic: "ORDERS_CREATE",
  OrderLines: "50",
  MaxLengthDescription: "250",
  // Inside strings, but "1" isn't a valid value for them (found when the first import was
  // measured: Shopify rejected "1" as a timestamp, a resource type and a global id).
  Time: "2026-01-01T00:00:00Z",
  LastSync: "2026-01-01T00:00:00Z",
  ResourceType: "Product",
  FulfillOrderId: "gid://shopify/ReverseFulfillmentOrder/1",
  // Stands for extra fields BC inserts into the selection; left out.
  StaffMember: "",
};

const [inDir, source] = process.argv.slice(2);
if (!inDir || !source) throw new Error("usage: import-external.ts <folder> <source note>");
if (existsSync(EXTERNAL_SPLIT_PATH)) throw new Error(`${EXTERNAL_SPLIT_PATH} exists; the external set is fixed.`);

const schema = loadSchema("fixtures/schema.json");
const kept: { file: string; text: string }[] = [];
const dropped: Record<string, string> = {};

for (const path of globSync(join(inDir, "*.graphql")).sort()) {
  const raw = readFileSync(path, "utf8");
  const json = raw.slice(raw.indexOf("{"));
  let query: string;
  try {
    query = (JSON.parse(json) as { query: string }).query;
  } catch {
    dropped[basename(path)] = "not JSON";
    continue;
  }
  if (/^\s*mutation/.test(query)) {
    dropped[basename(path)] = "mutation";
    continue;
  }
  query = query
    .replace(/,\s*after:\s*"\{\{After\}\}"/g, "")
    .replace(/after:\s*"\{\{After\}\}"\s*,?\s*/g, "")
    .replace(/\{\{(\w+)\}\}/g, (_, name: string) => FIXED[name] ?? "1");

  let errors: string[];
  try {
    errors = validate(schema, parse(query)).map((e) => e.message);
  } catch (e) {
    errors = [(e as Error).message];
  }
  if (errors.length > 0) {
    dropped[basename(path)] = `invalid for 2026-10: ${errors[0]}`;
    continue;
  }
  kept.push({ file: `${OUT_DIR}/${basename(path)}`, text: `# From ${source}: ${basename(path)}\n${query}\n` });
}

mkdirSync(OUT_DIR, { recursive: true });
for (const q of kept) writeFileSync(q.file, q.text);
const split: SplitFile = {
  seed: `external: ${source}`,
  holdoutFraction: 1,
  createdAt: new Date().toISOString(),
  counts: { external: kept.length },
  queries: kept.map((q) => ({ file: q.file, hash: queryHash(q.text), set: "external" as const })),
};
writeFileSync(EXTERNAL_SPLIT_PATH, JSON.stringify(split, null, 2) + "\n");
writeFileSync("corpus-external/dropped.json", JSON.stringify(dropped, null, 2) + "\n");
console.log(`Kept ${kept.length}, dropped ${Object.keys(dropped).length} (corpus-external/dropped.json).`);
