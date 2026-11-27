// API version drift: re-sends a sample of already-measured queries to ANOTHER API version
// and compares Shopify's costs with the saved 2026-10 measurements.
//
//   npx tsx scripts/drift.ts 2027-01
//
// The version is a command-line argument, so .env is never changed, and nothing in
// fixtures/measured/ is touched. The sample is seeded: 40 train, 30 fresh2, 30 external.
// Writes fixtures/drift-<version>.json: each query's cost in both versions and every field
// whose own cost (definedCost) changed. Rules are NOT changed for the new version.

import { writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { ShopifyClient, loadConfig } from "../src/shopify.ts";
import type { MeasuredFixture } from "../src/compare.ts";
import type { SetName } from "../src/corpus.ts";
import { loadMeasured } from "./fixtures.ts";
import { makeRng } from "./rng.ts";

const version = process.argv[2];
if (!version || !/^\d{4}-\d{2}$/.test(version)) throw new Error("usage: drift.ts <api version, e.g. 2027-01>");
const SAMPLE: [SetName, number][] = [["train", 40], ["fresh2", 30], ["external", 30]];

loadDotenv({ quiet: true });
// Only the version differs from .env; the store and allow-list checks are unchanged.
const client = new ShopifyClient({ ...loadConfig(process.env), apiVersion: version });
const rng = makeRng(20261209);

interface Row {
  file: string;
  base: number;
  other: number | null;
  error?: string;
  changedFields?: { path: string; base: number | null; other: number | null }[];
}
const rows: Row[] = [];
const served = new Set<string>();
for (const [set, count] of SAMPLE) {
  const { fixtures } = loadMeasured(set);
  for (const fx of rng.some(fixtures, count) as MeasuredFixture[]) {
    const row: Row = { file: fx.file, base: fx.requestedQueryCost, other: null };
    try {
      const { body, cost, servedVersion } = await client.runQuery(fx.query, fx.requestedQueryCost);
      served.add(servedVersion ?? "unknown");
      if (body.errors?.length) row.error = body.errors[0]!.message;
      row.other = cost.requestedQueryCost;
      const before = new Map(fx.fields.map((f) => [f.path.join("."), f.definedCost]));
      row.changedFields = cost.fields
        .filter((f) => before.has(f.path.join(".")) && before.get(f.path.join(".")) !== f.definedCost)
        .map((f) => ({ path: f.path.join("."), base: before.get(f.path.join("."))!, other: f.definedCost }));
    } catch (e) {
      row.error = (e as Error).message;
    }
    rows.push(row);
  }
}

const compared = rows.filter((r) => r.other !== null && !r.error);
const changed = compared.filter((r) => r.other !== r.base || (r.changedFields ?? []).length > 0);
writeFileSync(
  `fixtures/drift-${version}.json`,
  JSON.stringify({ baseVersion: "2026-10", version, servedVersions: [...served], comparedAt: new Date().toISOString(), compared: compared.length, changed: changed.length, rows }, null, 2) + "\n",
);
console.log(`Shopify answered with version(s): ${[...served].join(", ")}`);
console.log(`${version}: compared ${compared.length} of ${rows.length}; ${changed.length} differ from 2026-10.`);
for (const r of rows.filter((r) => r.error)) console.log(`  error ${r.file}: ${r.error!.slice(0, 100)}`);
for (const r of changed) console.log(`  ${r.file}: ${r.base} -> ${r.other} ${JSON.stringify(r.changedFields)}`);
