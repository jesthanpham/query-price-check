// The `qpc` command line tool.
//
//   qpc estimate <files or globs...> [--json] [--schema <schema.json>]
//   qpc check    <files or globs...> [--max <points>] [--json] [--schema <schema.json>]
//
// Exit codes: 0 = fine, 1 = a query is over budget (check only), 2 = usage or input error.
// `runCli` takes the arguments and output functions as parameters so tests can call it
// directly, without spawning a shell.

import { globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { GraphQLSchema } from "graphql";
import type { FragmentDefinitionNode } from "graphql";
import { estimateQuery, type Estimate } from "./estimate.ts";
import { fragmentsIn } from "./parse.ts";
import { MAX_QUERY_COST } from "./rules.ts";
import { loadSchema } from "./schema.ts";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = `Usage:
  qpc estimate <files or globs...> [--json] [--schema <schema.json>]
  qpc check <files or globs...> [--max <points>] [--json] [--schema <schema.json>]

Predicts the requested cost of Shopify Admin GraphQL queries in .graphql files.
'check' exits with code 1 if any query costs more than --max (default ${MAX_QUERY_COST}).
'check' prices variables at their worst case: declared defaults are ignored, so an unknown
page size counts as 250 and @include/@skip on a variable counts as included.
--schema uses a saved Admin API schema (e.g. fixtures/schema.json) for type-aware pricing.`;

/** How many of the most expensive fields `estimate` lists per query. */
const TOP_N = 5;

interface FileResult {
  file: string;
  estimates: Estimate[];
}

export function runCli(argv: string[], io: Output): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        max: { type: "string" },
        schema: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (e) {
    io.err(`${(e as Error).message}\n\n${USAGE}`);
    return 2;
  }

  const [command, ...patterns] = parsed.positionals;
  if (parsed.values.help) {
    io.out(USAGE);
    return 0;
  }
  if (!command) {
    io.err(USAGE);
    return 2;
  }
  if (command !== "estimate" && command !== "check") {
    io.err(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  let budget = MAX_QUERY_COST;
  if (parsed.values.max !== undefined) {
    // A strict check: Number("") is 0, so an unset $BUDGET in CI would otherwise fail everything.
    if (!/^\d+$/.test(parsed.values.max)) {
      io.err(`--max must be a whole number of points, got "${parsed.values.max}".`);
      return 2;
    }
    budget = Number(parsed.values.max);
  }

  let schema: GraphQLSchema | undefined;
  if (parsed.values.schema !== undefined) {
    try {
      schema = loadSchema(parsed.values.schema);
    } catch (e) {
      io.err(`Could not load schema "${parsed.values.schema}": ${(e as Error).message}`);
      return 2;
    }
  }

  let files: string[];
  try {
    files = expandPatterns(patterns);
  } catch (e) {
    io.err((e as Error).message);
    return 2;
  }
  if (files.length === 0) {
    io.err("No .graphql files matched.");
    return 2;
  }

  // Read every file first, so a fragment defined in one file can be used in another.
  const sources = new Map<string, string>();
  const sharedFragments: Map<string, FragmentDefinitionNode> = new Map();
  for (const file of files) {
    try {
      const text = readFileSync(file, "utf8");
      sources.set(file, text);
      for (const [name, def] of fragmentsIn(text)) sharedFragments.set(name, def);
    } catch (e) {
      io.err(`${file}: ${(e as Error).message}`);
      return 2;
    }
  }

  const results: FileResult[] = [];
  for (const [file, text] of sources) {
    try {
      // `check` prices variables at their worst case (see ParseOptions.useDefaults).
      const estimates = estimateQuery(text, {
        schema,
        sharedFragments,
        useVariableDefaults: command === "estimate",
      });
      // A file with only fragments has nothing to price on its own.
      if (estimates.length > 0) results.push({ file, estimates });
    } catch (e) {
      io.err(`${file}: ${(e as Error).message}`);
      return 2;
    }
  }

  return command === "estimate" ? printEstimates(results, parsed.values.json, io) : check(results, budget, parsed.values.json, io);
}

/**
 * Turns file names, directories and globs into a sorted list of .graphql files.
 * Throws if a glob or folder matches nothing: in CI a typo in a path should fail loudly,
 * not silently check fewer files.
 */
export function expandPatterns(patterns: string[]): string[] {
  const files = new Set<string>();
  for (const pattern of patterns) {
    let matches: string[];
    if (/[*?[{]/.test(pattern)) {
      matches = globSync(pattern).filter((f) => f.endsWith(".graphql") && !isDirectory(f));
    } else if (isDirectory(pattern)) {
      matches = globSync(join(pattern, "**/*.graphql"));
    } else {
      matches = [pattern]; // a missing file is reported when we try to read it
    }
    if (matches.length === 0) throw new Error(`No .graphql files matched "${pattern}".`);
    for (const f of matches) files.add(f);
  }
  return [...files].sort();
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** A short label for one query: the file, plus the operation name if it has one. */
function label(file: string, est: Estimate): string {
  return est.operationName ? `${file} (${est.operationName})` : file;
}

function printEstimates(results: FileResult[], json: boolean, io: Output): number {
  if (json) {
    io.out(JSON.stringify(results, null, 2));
    return 0;
  }
  for (const { file, estimates } of results) {
    for (const est of estimates) {
      io.out(`${label(file, est)}: ${est.total} points`);
      io.out(`  most expensive fields (inside a connection, the cost of one item):`);
      const top = [...est.fields]
        .filter((f) => f.requestedTotalCost > 0)
        .sort((a, b) => b.requestedTotalCost - a.requestedTotalCost)
        .slice(0, TOP_N);
      for (const f of top) io.out(`  ${String(f.requestedTotalCost).padStart(5)}  ${f.path.join(".")}`);
      for (const w of est.warnings) io.out(`  warning: ${w}`);
    }
  }
  return 0;
}

function check(results: FileResult[], budget: number, json: boolean, io: Output): number {
  const failures: { query: string; total: number; reason: string; warnings: string[] }[] = [];
  let count = 0;
  for (const { file, estimates } of results) {
    for (const est of estimates) {
      count++;
      if (est.total > MAX_QUERY_COST) {
        failures.push({
          query: label(file, est),
          total: est.total,
          reason: `over Shopify's hard limit of ${MAX_QUERY_COST}; Shopify will reject it`,
          warnings: est.warnings,
        });
      } else if (est.total > budget) {
        failures.push({
          query: label(file, est),
          total: est.total,
          reason: `over budget of ${budget}`,
          warnings: est.warnings,
        });
      }
    }
  }

  if (json) {
    io.out(JSON.stringify({ budget, checked: count, failures }, null, 2));
  } else {
    for (const f of failures) {
      io.err(`FAIL ${f.query}: ${f.total} points, ${f.reason}`);
      // Warnings explain guesses (e.g. a page size assumed to be 250) that may cause the failure.
      for (const w of f.warnings) io.err(`  warning: ${w}`);
    }
    const summary = `${count} quer${count === 1 ? "y" : "ies"} checked, ${failures.length} over budget (max ${budget}).`;
    (failures.length > 0 ? io.err : io.out)(summary);
  }
  return failures.length > 0 ? 1 : 0;
}

// Run only when executed directly (`tsx src/cli.ts ...`, or the bundled `qpc` bin, which npm
// may call through a symlink), not when imported by tests.
function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = runCli(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
}
