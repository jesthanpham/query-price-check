// Helpers shared by the corpus scripts (generate, split, measure, compare, accuracy).

import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { print, parse } from "graphql";

/**
 * The query in a standard layout (comments and spacing removed). Hashing this instead of
 * the raw file means reformatting a query, or editing its comment, doesn't change its ID.
 */
export function normalizeQuery(text: string): string {
  return print(parse(text));
}

/** A short, stable ID for a query: used for fixture file names. */
export function queryHash(text: string): string {
  return sha256(normalizeQuery(text)).slice(0, 16);
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export interface CorpusQuery {
  file: string;
  text: string;
  hash: string;
}

/** Every .graphql file under corpus/, in a stable (sorted) order. */
export function loadCorpus(root = "corpus"): CorpusQuery[] {
  return globSync(`${root}/**/*.graphql`)
    .sort()
    .map((file) => {
      const text = readFileSync(file, "utf8");
      return { file, text, hash: queryHash(text) };
    });
}

// ---- Train / holdout split ------------------------------------------------------------

export type SetName = "train" | "holdout";

/** Changing this seed reshuffles every query, so it is fixed for the life of the project. */
export const SPLIT_SEED = "qpc-split-v1";
export const HOLDOUT_FRACTION = 0.2;

/**
 * Puts a query in train or holdout using only a hash of its (normalized) text, so the
 * choice can't be influenced by anything we learn from measuring it, and anyone can
 * re-check it. The first 8 hex digits of the hash give a number in [0, 1).
 */
export function assignSet(text: string, seed = SPLIT_SEED): SetName {
  const fraction = parseInt(sha256(`${seed}\n${normalizeQuery(text)}`).slice(0, 8), 16) / 2 ** 32;
  return fraction < HOLDOUT_FRACTION ? "holdout" : "train";
}

export interface SplitFile {
  seed: string;
  holdoutFraction: number;
  createdAt: string;
  counts: Record<SetName, number>;
  queries: { file: string; hash: string; set: SetName }[];
}

export const SPLIT_PATH = "corpus/split.json";

/** Reads corpus/split.json and returns the queries in one set, with their text. */
export function loadSet(set: SetName, splitPath = SPLIT_PATH): CorpusQuery[] {
  const split = JSON.parse(readFileSync(splitPath, "utf8")) as SplitFile;
  return split.queries
    .filter((q) => q.set === set)
    .map((q) => {
      const text = readFileSync(q.file, "utf8");
      const hash = queryHash(text);
      if (hash !== q.hash) {
        throw new Error(`${q.file} changed since the split was made (hash ${hash}, expected ${q.hash}).`);
      }
      return { file: q.file, text, hash };
    });
}
