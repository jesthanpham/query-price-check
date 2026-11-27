// Scores the HOLDOUT set: the queries the rules were never tuned on.
//
//   npm run accuracy
//
// Run this once, when you have finished tuning on the training set. It records each run in
// fixtures/holdout-score.json (date, git commit, a hash of src/rules.ts) so there is a
// trail. If the rules change after a holdout score, say so in RESULTS.md and start a fresh
// holdout set (each held-out set is scored once).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { scoreTotals } from "../src/compare.ts";
import { sha256 } from "../src/corpus.ts";
import { estimateQuery } from "../src/estimate.ts";
import { loadMeasured } from "./fixtures.ts";

const SCORE_PATH = "fixtures/holdout-score.json";

const { fixtures, total } = loadMeasured("holdout");
if (fixtures.length === 0) {
  console.error("No holdout measurements yet. Run npm run measure first (see SETUP.md).");
  process.exit(1);
}

const history = existsSync(SCORE_PATH) ? JSON.parse(readFileSync(SCORE_PATH, "utf8")) : [];
if (history.length > 0) {
  const last = history[history.length - 1];
  console.warn(
    `NOTE: the holdout set was already scored on ${last.scoredAt} (commit ${last.gitCommit}). ` +
      "If rules changed since then, this score is no longer a clean held-out result; say so in RESULTS.md.\n",
  );
}

const score = scoreTotals(
  fixtures.map((fx) => ({ id: fx.file, predicted: estimateQuery(fx.query)[0]!.total, actual: fx.requestedQueryCost })),
);

console.log(`Holdout set: ${fixtures.length} of ${total} queries measured.`);
console.log(`API versions: ${[...new Set(fixtures.map((f) => f.apiVersion))].join(", ")}`);
console.log(`Exact match:        ${score.exactMatches}/${score.count} (${score.exactPct.toFixed(1)}%)`);
console.log(`Within +/-1:        ${score.within1Pct.toFixed(1)}%`);
console.log(`Mean absolute error: ${score.meanAbsoluteError.toFixed(2)} points`);
console.log("\n10 worst queries:");
for (const w of score.worst) {
  console.log(`  off by ${String(w.error).padStart(4)}  ours ${w.predicted}, Shopify ${w.actual}  ${w.id}`);
}

history.push({
  scoredAt: new Date().toISOString(),
  gitCommit: git(["rev-parse", "--short", "HEAD"]),
  uncommittedChanges: git(["status", "--porcelain", "src"]) !== "",
  rulesSha256: sha256(readFileSync("src/rules.ts", "utf8")),
  measured: fixtures.length,
  score,
});
writeFileSync(SCORE_PATH, JSON.stringify(history, null, 2) + "\n");

function git(args: string[]): string {
  try {
    return execFileSync("git", args, { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}
