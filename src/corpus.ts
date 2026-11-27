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

/**
 * train/holdout: the original corpus (corpus/split.json).
 * fresh: a second, later holdout of queries deliberately using field names and page sizes
 * that never appear in the original corpus (corpus-fresh/split.json). Never used for tuning.
 * fresh2: a third holdout, made after the field sweep (scripts/sweep.ts) and the fresh set
 * were both used for tuning, preferring fields and page sizes none of the earlier sets used
 * (corpus-fresh2/split.json).
 * adversarial: 30 HANDWRITTEN queries aimed at the tool's likely blind spots (fields that
 * need arguments, deprecated fields, fragments, deep nesting, near-limit costs), written
 * after fresh2 was scored (corpus-adversarial/split.json).
 * external: real queries written by OTHER people, imported unchanged except for filling in
 * placeholders (scripts/import-external.ts, corpus-external/split.json).
 */
export type SetName = "train" | "holdout" | "fresh" | "fresh2" | "adversarial" | "external" | "last" | "args" | "scopes";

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
  counts: Partial<Record<SetName, number>>;
  queries: { file: string; hash: string; set: SetName }[];
}

export const SPLIT_PATH = "corpus/split.json";

/**
 * Every set after train/holdout lives in its own folder with its own split.json, written by
 * its generator and committed before measuring:
 *   last: `last: N, before: <cursor>` queries (scripts/generate-last.ts).
 *   args: queries using fields that need arguments (scripts/generate-fresh.ts --set args).
 *   scopes: queries starting from root connections opened by 14 extra read scopes
 *     (scripts/generate-fresh.ts --set scopes).
 */
export const EXTRA_SETS = {
  fresh: "corpus-fresh/split.json",
  fresh2: "corpus-fresh2/split.json",
  adversarial: "corpus-adversarial/split.json",
  external: "corpus-external/split.json",
  last: "corpus-last/split.json",
  args: "corpus-args/split.json",
  scopes: "corpus-scopes/split.json",
} as const satisfies Partial<Record<SetName, string>>;

export const FRESH_SPLIT_PATH = EXTRA_SETS.fresh;
export const FRESH2_SPLIT_PATH = EXTRA_SETS.fresh2;
export const ADVERSARIAL_SPLIT_PATH = EXTRA_SETS.adversarial;
export const EXTERNAL_SPLIT_PATH = EXTRA_SETS.external;
export const LAST_SPLIT_PATH = EXTRA_SETS.last;
export const ARGS_SPLIT_PATH = EXTRA_SETS.args;
export const SCOPES_SPLIT_PATH = EXTRA_SETS.scopes;

/** Which split file lists a given set. */
export function splitPathFor(set: SetName): string {
  return set in EXTRA_SETS ? EXTRA_SETS[set as keyof typeof EXTRA_SETS] : SPLIT_PATH;
}

/** Reads corpus/split.json and returns the queries in one set, with their text. */
export function loadSet(set: SetName, splitPath = splitPathFor(set)): CorpusQuery[] {
  const split = JSON.parse(readFileSync(splitPath, "utf8")) as SplitFile;
  const hashed = set === "train" || set === "holdout";
  if (hashed && split.seed !== SPLIT_SEED) {
    throw new Error(`${splitPath} was made with seed "${split.seed}", expected "${SPLIT_SEED}".`);
  }
  return split.queries
    .filter((q) => q.set === set)
    .map((q) => {
      const text = readFileSync(q.file, "utf8");
      const hash = queryHash(text);
      if (hash !== q.hash) {
        throw new Error(`${q.file} changed since the split was made (hash ${hash}, expected ${q.hash}).`);
      }
      // Catch a query moved between train and holdout by hand: its set must match its hash.
      if (hashed && assignSet(text) !== q.set) {
        throw new Error(`${q.file} is listed as ${q.set}, but its hash puts it in ${assignSet(text)}.`);
      }
      return { file: q.file, text, hash };
    });
}
