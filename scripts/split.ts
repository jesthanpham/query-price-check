// Assigns every corpus query to "train" (80%) or "holdout" (20%) and writes corpus/split.json.
//
// Run this ONCE, and commit corpus/split.json BEFORE measuring anything, so git history
// proves the split was fixed before any results were seen. It refuses to overwrite an
// existing split unless you pass --force (and if you do, say so in RESULTS.md).

import { existsSync, writeFileSync } from "node:fs";
import {
  HOLDOUT_FRACTION,
  SPLIT_PATH,
  SPLIT_SEED,
  assignSet,
  loadCorpus,
  type SplitFile,
} from "../src/corpus.ts";

if (existsSync(SPLIT_PATH) && !process.argv.includes("--force")) {
  console.error(`${SPLIT_PATH} already exists. The split must stay fixed; use --force only to start a fresh holdout.`);
  process.exit(1);
}

const corpus = loadCorpus();
const seenHashes = new Set<string>();
const queries: SplitFile["queries"] = [];
for (const q of corpus) {
  // The same query text in two files would land in the same set twice; keep the first.
  if (seenHashes.has(q.hash)) {
    console.warn(`Skipping duplicate query ${q.file}`);
    continue;
  }
  seenHashes.add(q.hash);
  queries.push({ file: q.file, hash: q.hash, set: assignSet(q.text) });
}

const split: SplitFile = {
  seed: SPLIT_SEED,
  holdoutFraction: HOLDOUT_FRACTION,
  createdAt: new Date().toISOString(),
  counts: {
    train: queries.filter((q) => q.set === "train").length,
    holdout: queries.filter((q) => q.set === "holdout").length,
  },
  queries,
};
writeFileSync(SPLIT_PATH, JSON.stringify(split, null, 2) + "\n");
console.log(`Wrote ${SPLIT_PATH}: ${split.counts.train} train, ${split.counts.holdout} holdout.`);
