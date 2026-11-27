// Scores a held-out set: queries the rules were never tuned on.
//
//   npm run accuracy                  the original holdout (corpus/split.json)
//   npm run accuracy -- --set fresh   the fresh holdout of unseen fields and page sizes
//   npm run accuracy -- --set fresh2  the second fresh holdout, made after the field sweep
//   npm run accuracy -- --set adversarial  30 handwritten queries aimed at blind spots
//   npm run accuracy -- --set external     real queries written by other people
//
// Each run scores two ways: schema-free (the default CLI) and schema-aware (--schema),
// if fixtures/schema.json exists. A set that was already scored is refused unless you
// pass --rescore, because a second score after rule changes is no longer held-out.
//
// Run this once, when you have finished tuning on the training set. It records each run in
// fixtures/holdout-score.json (date, git commit, a hash of src/rules.ts) so there is a
// trail. If the rules change after a holdout score, say so in RESULTS.md and start a fresh
// holdout set (each held-out set is scored once).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { scoreTotals, type MeasuredFixture, type Score } from "../src/compare.ts";
import { sha256, type SetName } from "../src/corpus.ts";
import { estimateQuery } from "../src/estimate.ts";
import { loadSchema } from "../src/schema.ts";
import type { GraphQLSchema } from "graphql";
import { loadMeasured } from "./fixtures.ts";

const SCORE_PATH = "fixtures/holdout-score.json";
const SCHEMA_PATH = "fixtures/schema.json";
const ESTIMATOR_FILES = ["src/parse.ts", "src/classify.ts", "src/rules.ts", "src/estimate.ts", "src/schema.ts"];

const args = process.argv.slice(2);
const setIndex = args.indexOf("--set");
const set = (setIndex >= 0 ? args[setIndex + 1] : "holdout") as SetName;
const HELD_OUT: SetName[] = ["holdout", "fresh", "fresh2", "adversarial", "external", "last", "args", "scopes"];
if (!HELD_OUT.includes(set)) {
  console.error(`accuracy only scores held-out sets (${HELD_OUT.join(", ")}), got "${set}".`);
  process.exit(1);
}

const { fixtures, total } = loadMeasured(set);
if (fixtures.length === 0) {
  console.error("No holdout measurements yet. Run npm run measure first (see SETUP.md).");
  process.exit(1);
}

const history = existsSync(SCORE_PATH) ? JSON.parse(readFileSync(SCORE_PATH, "utf8")) : [];
// Entries from before the fresh set existed have no "set" field; they were the holdout.
const earlier = history.filter((h: { set?: string }) => (h.set ?? "holdout") === set);
if (earlier.length > 0) {
  const last = earlier[earlier.length - 1];
  // A held-out set is scored once. Re-scoring after rule changes isn't a held-out result.
  if (!args.includes("--rescore")) {
    console.error(
      `The ${set} set was already scored on ${last.scoredAt} (commit ${last.gitCommit}). ` +
        "Pass --rescore to score it again, and say in RESULTS.md that the new number is not held-out.",
    );
    process.exit(1);
  }
  console.warn(`NOTE: re-scoring ${set}; this is NOT a held-out result (see RESULTS.md).\n`);
}

function score(schema: GraphQLSchema | undefined): Score {
  return scoreTotals(
    fixtures.map((fx: MeasuredFixture) => ({
      id: fx.file,
      predicted: estimateQuery(fx.query, { schema })[0]!.total,
      actual: fx.requestedQueryCost,
    })),
  );
}

function report(label: string, s: Score): void {
  console.log(`\n${label}`);
  console.log(`  Exact match:         ${s.exactMatches}/${s.count} (${s.exactPct.toFixed(1)}%)`);
  console.log(`  Within +/-1:         ${s.within1Pct.toFixed(1)}%`);
  console.log(`  Mean absolute error: ${s.meanAbsoluteError.toFixed(2)} points`);
  console.log("  10 worst queries:");
  for (const w of s.worst) {
    console.log(`    off by ${String(w.error).padStart(4)}  ours ${w.predicted}, Shopify ${w.actual}  ${w.id}`);
  }
}

console.log(`${set} set: ${fixtures.length} of ${total} queries measured.`);
console.log(`API versions: ${[...new Set(fixtures.map((f) => f.apiVersion))].join(", ")}`);
const schemaFree = score(undefined);
report("Schema-free (default):", schemaFree);
const schemaAware = existsSync(SCHEMA_PATH) ? score(loadSchema(SCHEMA_PATH)) : undefined;
// The schema-aware mode was written after the original holdout had been scored, so on that
// set it is not a held-out result.
const awareLabel =
  set === "holdout"
    ? "Schema-aware (NOT held-out on this set: built after it was scored):"
    : "Schema-aware (--schema fixtures/schema.json):";
if (schemaAware) report(awareLabel, schemaAware);

history.push({
  set,
  scoredAt: new Date().toISOString(),
  gitCommit: git(["rev-parse", "--short", "HEAD"]),
  uncommittedChanges: git(["status", "--porcelain", "src"]) !== "",
  rulesSha256: sha256(readFileSync("src/rules.ts", "utf8")),
  // Predictions depend on every estimator file, not only the rules.
  estimatorSha256: sha256(ESTIMATOR_FILES.map((f) => readFileSync(f, "utf8")).join("\n")),
  measured: fixtures.length,
  score: schemaFree,
  schemaAwareScore: schemaAware ?? null,
});
writeFileSync(SCORE_PATH, JSON.stringify(history, null, 2) + "\n");

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}
