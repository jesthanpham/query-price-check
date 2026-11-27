// Sends every corpus query to YOUR practice store and saves what Shopify says it costs.
//
//   npm run measure                  measure everything (resumable)
//   npm run measure -- --schema-only download the schema and list invalid corpus queries,
//                                    without measuring anything. Run this first.
//
// Needs a filled-in .env (see SETUP.md). Safe to stop and re-run: queries that already
// have a fixture are skipped. What it saves per query, in fixtures/measured/<hash>.json:
// the query text, API version, requestedQueryCost, actualQueryCost and the per-field
// breakdown. It never saves the response data (store contents) or any token.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { config as loadDotenv } from "dotenv";
import { buildClientSchema, getIntrospectionQuery, parse, validate, type GraphQLSchema } from "graphql";
import { ADVERSARIAL_SPLIT_PATH, EXTERNAL_SPLIT_PATH, FRESH2_SPLIT_PATH, FRESH_SPLIT_PATH, loadSet, type CorpusQuery, type SetName } from "../src/corpus.ts";
import type { MeasuredFixture } from "../src/compare.ts";
import { estimateQuery } from "../src/estimate.ts";
import { ShopifyClient, loadConfig, type Config } from "../src/shopify.ts";

const MEASURED_DIR = "fixtures/measured";
const SCHEMA_PATH = "fixtures/schema.json";
const DROPPED_PATH = `${MEASURED_DIR}/_dropped.json`;

interface Dropped {
  file: string;
  hash: string;
  reason: string;
  errors: string[];
}

async function main(): Promise<void> {
  loadDotenv({ quiet: true });
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  console.log(`Measuring against ${config.shopDomain}, Admin API ${config.apiVersion}.`);

  const client = new ShopifyClient(config);
  mkdirSync(MEASURED_DIR, { recursive: true });
  const schema = await loadOrFetchSchema(client, config.apiVersion);

  const queries: (CorpusQuery & { set: SetName })[] = [
    ...loadSet("train").map((q) => ({ ...q, set: "train" as const })),
    ...loadSet("holdout").map((q) => ({ ...q, set: "holdout" as const })),
    // The fresh holdout, if it has been generated (scripts/generate-fresh.ts).
    ...(existsSync(FRESH_SPLIT_PATH) ? loadSet("fresh").map((q) => ({ ...q, set: "fresh" as const })) : []),
    // The second fresh holdout, made after the field sweep (scripts/generate-fresh.ts --set fresh2).
    ...(existsSync(FRESH2_SPLIT_PATH) ? loadSet("fresh2").map((q) => ({ ...q, set: "fresh2" as const })) : []),
    // Handwritten queries aimed at blind spots (corpus-adversarial/).
    ...(existsSync(ADVERSARIAL_SPLIT_PATH) ? loadSet("adversarial").map((q) => ({ ...q, set: "adversarial" as const })) : []),
    // Real queries written by other people (corpus-external/).
    ...(existsSync(EXTERNAL_SPLIT_PATH) ? loadSet("external").map((q) => ({ ...q, set: "external" as const })) : []),
  ];
  if (process.argv.includes("--schema-only")) {
    reportInvalid(schema, queries);
    return;
  }

  const dropped: Dropped[] = existsSync(DROPPED_PATH) ? JSON.parse(readFileSync(DROPPED_PATH, "utf8")) : [];
  const droppedHashes = new Set(dropped.map((d) => d.hash));
  let measured = 0;
  let skipped = 0;
  let failed = 0;

  for (const [i, q] of queries.entries()) {
    const out = `${MEASURED_DIR}/${q.hash}.json`;
    if (droppedHashes.has(q.hash) || isAlreadyMeasured(out, config.apiVersion)) {
      skipped++;
      continue;
    }

    // Check the query against the real schema first, so we don't spend rate limit on it.
    const invalid = validate(schema, parse(q.text)).map((e) => e.message);
    if (invalid.length > 0) {
      drop(dropped, droppedHashes, { file: q.file, hash: q.hash, reason: "invalid against schema", errors: invalid });
      continue;
    }

    const expected = estimateQuery(q.text)[0]!.total;
    let result;
    try {
      result = await client.runQuery(q.text, expected);
    } catch (e) {
      // Not saved and not dropped, so the next run tries this query again.
      console.warn(`  FAILED ${q.file}: ${(e as Error).message}`);
      failed++;
      continue;
    }
    const { body, cost } = result;
    if (body.errors && body.errors.length > 0) {
      const errors = body.errors.map((e) => e.message);
      drop(dropped, droppedHashes, { file: q.file, hash: q.hash, reason: "Shopify returned errors", errors });
      continue;
    }
    if (cost.fields.length === 0) {
      console.warn(`  ${q.file}: no per-field breakdown (is the cost debug header still honoured?)`);
    }

    const fixture: MeasuredFixture = {
      file: q.file,
      hash: q.hash,
      set: q.set,
      apiVersion: config.apiVersion,
      measuredAt: new Date().toISOString(),
      query: q.text,
      requestedQueryCost: cost.requestedQueryCost,
      actualQueryCost: cost.actualQueryCost,
      fields: cost.fields,
    };
    writeFileSync(out, JSON.stringify(fixture, null, 2) + "\n");
    measured++;
    // Only training costs are printed: whoever tunes the rules shouldn't see held-out answers.
    const shown = q.set === "train" ? `requested ${cost.requestedQueryCost}` : "saved";
    console.log(`  [${i + 1}/${queries.length}] ${q.file}: ${shown}`);
  }

  writeFileSync(DROPPED_PATH, JSON.stringify(dropped, null, 2) + "\n");
  console.log(
    `Done. Measured ${measured} new, skipped ${skipped} already done or dropped, ` +
      `${failed} failed (re-run to retry), ${dropped.length} dropped in total (see ${DROPPED_PATH}).`,
  );
}

/** Lists corpus queries that don't validate against the downloaded schema. */
function reportInvalid(schema: GraphQLSchema, queries: CorpusQuery[]): void {
  let bad = 0;
  for (const q of queries) {
    const errors = validate(schema, parse(q.text));
    if (errors.length === 0) continue;
    bad++;
    console.log(`${q.file}: ${errors.map((e) => e.message).join(" | ")}`);
  }
  console.log(`${bad} of ${queries.length} corpus queries are invalid against the ${SCHEMA_PATH} schema.`);
}

function isAlreadyMeasured(path: string, apiVersion: string): boolean {
  if (!existsSync(path)) return false;
  return (JSON.parse(readFileSync(path, "utf8")) as MeasuredFixture).apiVersion === apiVersion;
}

function drop(list: Dropped[], hashes: Set<string>, entry: Dropped): void {
  console.warn(`  DROPPED ${entry.file}: ${entry.reason}: ${entry.errors[0]}`);
  list.push(entry);
  hashes.add(entry.hash);
}

// `assumeValid` skips graphql's checks on the schema itself. Shopify's real schema breaks a
// strict rule added in graphql v17 (deprecated fields implementing non-deprecated interface
// fields), which would otherwise stop us validating any query. Queries are still validated.
const SCHEMA_OPTIONS = { assumeValid: true };

/** Downloads the Admin API schema once per API version (an introspection query is read-only). */
async function loadOrFetchSchema(client: ShopifyClient, apiVersion: string): Promise<GraphQLSchema> {
  if (existsSync(SCHEMA_PATH)) {
    const saved = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    if (saved.apiVersion === apiVersion) return buildClientSchema(saved.data, SCHEMA_OPTIONS);
  }
  console.log("Downloading the schema (introspection query)...");
  const { body } = await client.runQuery(getIntrospectionQuery());
  if (body.errors?.length) throw new Error(`Introspection failed: ${body.errors[0]!.message}`);
  writeFileSync(
    SCHEMA_PATH,
    JSON.stringify({ apiVersion, fetchedAt: new Date().toISOString(), data: body.data }) + "\n",
  );
  return buildClientSchema(body.data as Parameters<typeof buildClientSchema>[0], SCHEMA_OPTIONS);
}

await main();
