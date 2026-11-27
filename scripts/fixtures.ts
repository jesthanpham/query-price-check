// Reads the measured fixtures for one set (train, holdout, fresh or fresh2). Shared by compare and accuracy.

import { existsSync, readFileSync } from "node:fs";
import { loadSet, type SetName } from "../src/corpus.ts";
import type { MeasuredFixture } from "../src/compare.ts";

export function loadMeasured(set: SetName): { fixtures: MeasuredFixture[]; total: number } {
  const queries = loadSet(set);
  const fixtures: MeasuredFixture[] = [];
  for (const q of queries) {
    const path = `fixtures/measured/${q.hash}.json`;
    if (existsSync(path)) fixtures.push(JSON.parse(readFileSync(path, "utf8")));
  }
  return { fixtures, total: queries.length };
}
