// Times the offline estimator. No network, and nothing is written to disk.
//
//   npm run bench
//
// Reports three things, each as median and p95:
//   - one estimateQuery() call (parse + classify + price) on every measured query, with and
//     without the schema, after warm-up rounds
//   - loading fixtures/schema.json (read, JSON.parse, build the schema), in this process
//   - the bundled CLI (bin/qpc.mjs) as a new process, next to an empty Node process
//
// The numbers depend on the machine and on what else it is running, so this is not a CI
// gate. Run it on an idle machine before quoting it.

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { arch, cpus, loadavg, platform, release, totalmem } from "node:os";
import { join } from "node:path";
import type { GraphQLSchema } from "graphql";
import type { MeasuredFixture } from "../src/compare.ts";
import { estimateQuery } from "../src/estimate.ts";
import { loadSchema } from "../src/schema.ts";

const MEASURED_DIR = "fixtures/measured";
const SCHEMA_PATH = "fixtures/schema.json";
const EXAMPLE = "examples/queries/products-with-variants.graphql";
const WARMUP_ROUNDS = 10;
const ROUNDS = 50;
const PROCESS_RUNS = 30;

function time(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

function repeat(runs: number, fn: () => void): number[] {
  return Array.from({ length: runs }, () => time(fn));
}

/** The value at or below which a fraction `p` of the samples fall (nearest rank). */
function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

function report(label: string, samplesMs: number[], unit: "ms" | "us"): void {
  const show = (ms: number) => (unit === "us" ? `${(ms * 1000).toFixed(1)} us` : `${ms.toFixed(1)} ms`);
  console.log(
    `${label.padEnd(40)} median ${show(percentile(samplesMs, 0.5)).padStart(9)}` +
      `   p95 ${show(percentile(samplesMs, 0.95)).padStart(9)}   n=${samplesMs.length}`,
  );
}

function timeEstimates(queries: string[], schema?: GraphQLSchema): number[] {
  const samples: number[] = [];
  for (let round = 0; round < WARMUP_ROUNDS + ROUNDS; round++) {
    for (const query of queries) {
      const ms = time(() => estimateQuery(query, { schema }));
      if (round >= WARMUP_ROUNDS) samples.push(ms);
    }
  }
  return samples;
}

function runNode(...args: string[]): void {
  execFileSync(process.execPath, args, { stdio: ["ignore", "ignore", "inherit"] });
}

const queries = readdirSync(MEASURED_DIR)
  .filter((name) => name.endsWith(".json") && !name.startsWith("_"))
  .map((name) => (JSON.parse(readFileSync(join(MEASURED_DIR, name), "utf8")) as MeasuredFixture).query);

console.log(`${cpus()[0]?.model ?? "unknown CPU"}, ${cpus().length} cores, ${Math.round(totalmem() / 2 ** 30)} GB`);
console.log(`${platform()} ${release()} ${arch()}, Node ${process.version}`);
console.log(`load average at start: ${loadavg()[0]!.toFixed(1)}\n`);

console.log(`Estimate one query (${queries.length} queries x ${ROUNDS} rounds, after ${WARMUP_ROUNDS} warm-up rounds)`);
report("  without schema", timeEstimates(queries), "us");
report("  with schema", timeEstimates(queries, loadSchema(SCHEMA_PATH)), "us");

console.log(`\nLoad ${SCHEMA_PATH}`);
report("  loadSchema()", repeat(PROCESS_RUNS, () => loadSchema(SCHEMA_PATH)), "ms");

console.log(`\nWhole process, start to exit (${EXAMPLE})`);
report("  node -e 0 (baseline)", repeat(PROCESS_RUNS, () => runNode("-e", "0")), "ms");
report("  qpc estimate", repeat(PROCESS_RUNS, () => runNode("bin/qpc.mjs", "estimate", EXAMPLE)), "ms");
report("  qpc estimate --schema", repeat(PROCESS_RUNS, () => runNode("bin/qpc.mjs", "estimate", EXAMPLE, "--schema", SCHEMA_PATH)), "ms");

console.log(`\nload average at end: ${loadavg()[0]!.toFixed(1)}`);
