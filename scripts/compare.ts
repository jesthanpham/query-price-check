// Compares our estimates with Shopify's measurements, field by field, on the TRAINING set.
//
//   npm run compare -- --set train [--schema] [--verbose]
//
// --schema prices with the saved schema (fixtures/schema.json) instead of guessing types.
//
// Use the output to decide which rule in src/rules.ts to fix next. It refuses to look at
// the holdout set: peeking at holdout mismatches would make the final score dishonest.
// `--set fresh` is allowed only because the fresh set was already scored once (see
// RESULTS.md); after tuning on it, its score no longer counts as held-out.

import { compareFields, groupByPattern, scoreTotals } from "../src/compare.ts";
import { estimateQuery } from "../src/estimate.ts";
import { loadSchema } from "../src/schema.ts";
import { loadMeasured } from "./fixtures.ts";

const args = process.argv.slice(2);
const setIndex = args.indexOf("--set");
const set = setIndex >= 0 ? args[setIndex + 1] : "train";
if (set !== "train" && set !== "fresh") {
  console.error(`compare only runs on the training set (got "${set}"). Score the holdout with npm run accuracy.`);
  process.exit(1);
}
if (set === "fresh") {
  console.warn("NOTE: tuning on the fresh set. It was scored once already; later fresh scores are not held-out.\n");
}
const verbose = args.includes("--verbose");
const schema = args.includes("--schema") ? loadSchema("fixtures/schema.json") : undefined;

const { fixtures, total } = loadMeasured(set);
if (fixtures.length === 0) {
  console.error("No measurements for this set yet. Run npm run measure first (see SETUP.md).");
  process.exit(1);
}

const rows = [];
const totals = [];
for (const fx of fixtures) {
  const est = estimateQuery(fx.query, { schema })[0]!;
  totals.push({ id: fx.file, predicted: est.total, actual: fx.requestedQueryCost });
  for (const mismatch of compareFields(est, fx.fields)) rows.push({ fixture: fx.hash, mismatch });
  if (verbose && est.total !== fx.requestedQueryCost) {
    console.log(`${fx.file} (${fx.hash}): ours ${est.total}, Shopify ${fx.requestedQueryCost}`);
  }
}

const score = scoreTotals(totals);
console.log(`${set} set: ${fixtures.length} of ${total} queries measured (${schema ? "schema-aware" : "schema-free"}).`);
console.log(
  `Totals: ${score.exactMatches}/${score.count} exact (${score.exactPct.toFixed(1)}%), ` +
    `${score.within1Pct.toFixed(1)}% within 1, mean abs error ${score.meanAbsoluteError.toFixed(2)}.`,
);
console.log(`\nField mismatches by pattern (${rows.length} total):`);
for (const g of groupByPattern(rows)) {
  console.log(`  ${String(g.count).padStart(5)}  ${g.pattern}`);
  for (const ex of g.examples) console.log(`           e.g. ${ex}`);
}
