// The `qpc` command line tool.
//
//   qpc estimate <files, folders or globs...> [--json] [--schema <schema.json>]
//   qpc check    <files, folders or globs...> [--max <points>] [--json] [--schema <schema.json>]
//
// Reads .graphql/.gql files and queries written inline in JS/TS (`#graphql` or gql`...`).
// Mutations and subscriptions are skipped and listed: only queries are priced.
//
// Exit codes: 0 = fine, 1 = a query is over budget (check only), 2 = usage or input error, or a
// query that couldn't be fully read because of a `${...}` (check only).
// `runCli` takes the arguments and output functions as parameters so tests can call it
// directly, without spawning a shell.

import { existsSync, globSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Kind,
  KnownFragmentNamesRule,
  NoUnusedFragmentsRule,
  NoUnusedVariablesRule,
  parse,
  print,
  specifiedRules,
  validate,
  type FragmentDefinitionNode,
  type GraphQLError,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type ValidationRule,
} from "graphql";
import pkg from "../package.json" with { type: "json" };
import { estimateQuery, type Estimate } from "./estimate.ts";
import { FragmentIndex, UnreadableFragmentError, type FragmentSource, type SourceDocument, type UnreadableDocument } from "./fragments.ts";
import { annotation } from "./github.ts";
import { checkNesting, NestingError } from "./nesting.ts";
import { MAX_QUERY_COST } from "./rules.ts";
import { loadSchema } from "./schema.ts";
import { documentsIn, incompleteDefinitions, isCodeFile, isGraphqlFile, mayHoldQuery, type Snippet } from "./sources.ts";

export interface Output {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reads standard input, for `-`. Injected so tests don't need a real stdin. */
  readStdin?: () => string;
}

const USAGE = `Usage:
  qpc estimate <files, folders or globs...> [--json] [--schema <schema.json>]
  qpc check <files, folders or globs...> [--max <points>] [--json | --format github] [--schema <schema.json>]
  qpc estimate --query '{ products(first: 50) { nodes { title } } }'
  qpc estimate -            (reads a query from standard input)
  qpc --version

Predicts the requested cost of Shopify Admin GraphQL queries. Reads .graphql/.gql files and
queries written inline in JS/TS files: template strings starting with #graphql, tagged
gql/graphql or after a /* GraphQL */ comment, and strings passed to graphql(...). Other strings
that look like queries get a warning and are not priced. Mutations and subscriptions are skipped; only queries are priced. Folders are
searched recursively, skipping node_modules, build, dist and dot-folders.
A \${...} is fine outside all braces and parentheses, where it adds a fragment, and inside a
quoted string, which doesn't change the cost. Anywhere else its value is unknown: 'estimate'
warns that the price is incomplete, 'check' reports the query as UNCHECKED and fails.
'check' exits with code 0 if every query is within --max (default ${MAX_QUERY_COST}), 1 if one costs more,
and 2 if one couldn't be checked or the input has an error.
'check --format github' prints GitHub Actions annotations (::error, ::warning) instead; it can't be combined with --json.
'check' prices variables at their worst case: declared defaults are ignored, so an unknown
page size counts as 250 and @include/@skip on a variable counts as included.
--schema uses an Admin API introspection JSON for type-aware pricing, and reports what
Shopify would reject: anything that isn't valid GraphQL for that schema, such as unknown
fields, wrong argument values, undeclared variables and objects without a selection.`;

/** How many of the most expensive fields `estimate` lists per query. */
const TOP_N = 5;

interface Skipped {
  query: string;
  operation: string;
}

interface FileResult {
  /** The file, or `file:line` for a query written inline in JS/TS. */
  file: string;
  estimates: Estimate[];
  /** Mutations/subscriptions found next to the queries; present only when there are some. */
  skipped?: Skipped[];
}

/** Something that stopped a file or query from being checked (syntax, schema, unreadable...). */
interface Problem {
  /** The label printed on stderr: the file, or `file:line` for an inline query. */
  where: string;
  file: string | null;
  line: number | null;
  message: string;
}

/** A query `check` couldn't check, because part of it is behind a `${...}`. */
interface Unchecked extends Where {
  /** The label: the file, or `file:line`, plus the operation name if it could be read. */
  query: string;
  reason: string;
}

/** The file and the start line of each query, in the order of the result's estimates. */
interface Place {
  file: string;
  lines: (number | null)[];
}

/** The line in the file for a 1-based line in a document (inline documents start mid-file). */
function lineIn(doc: SourceDocument, line: number | undefined): number | null {
  return line === undefined ? null : (doc.line ?? 1) + line - 1;
}

/** Folders never searched when a folder is passed (globs are taken as written). */
const SKIPPED_FOLDERS = new Set(["node_modules", "build", "dist", "coverage"]);

export function runCli(argv: string[], io: Output): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: "boolean", default: false },
        format: { type: "string" },
        max: { type: "string" },
        schema: { type: "string" },
        query: { type: "string", short: "q", multiple: true },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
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
  if (parsed.values.version) {
    io.out(pkg.version);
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

  const format = parsed.values.format ?? "human";
  if (format !== "human" && format !== "github") {
    io.err(`--format must be "human" or "github", got "${format}".`);
    return 2;
  }
  const github = format === "github";
  if (github && command !== "check") {
    io.err("--format github applies to check only.");
    return 2;
  }
  if (github && parsed.values.json) {
    io.err("--format github can't be combined with --json: pick one output format.");
    return 2;
  }

  // For `check --json`, a run that stops early still prints a document, so stdout is never empty.
  const stop = (message: string, shown = message): number => {
    if (command === "check" && parsed.values.json) {
      const budget = /^\d+$/.test(parsed.values.max ?? "") ? Number(parsed.values.max) : MAX_QUERY_COST;
      io.out(JSON.stringify(checkReport(budget, 0, [], [], [], [], [{ where: "", file: null, line: null, message }]), null, 2));
    }
    io.err(shown);
    return 2;
  };

  let budget = MAX_QUERY_COST;
  if (parsed.values.max !== undefined) {
    // A strict check: Number("") is 0, so an unset $BUDGET in CI would otherwise fail everything.
    if (!/^\d+$/.test(parsed.values.max)) {
      return stop(`--max must be a whole number of points, got "${parsed.values.max}".`);
    }
    budget = Number(parsed.values.max);
  }

  let schema: GraphQLSchema | undefined;
  if (parsed.values.schema !== undefined) {
    try {
      schema = loadSchema(parsed.values.schema);
    } catch (e) {
      return stop(`Could not load schema "${parsed.values.schema}": ${(e as Error).message}`);
    }
  }

  // Queries typed on the command line (--query) or piped in (-), next to any files.
  const typed: Snippet[] = (parsed.values.query ?? []).map((text) => ({ label: "--query", text, hadPlaceholders: false }));
  if (patterns.includes("-")) {
    let text: string;
    try {
      text = (io.readStdin ?? (() => readFileSync(0, "utf8")))();
    } catch (e) {
      return stop(`Could not read standard input: ${(e as Error).message}`);
    }
    typed.push({ label: "stdin", text, hadPlaceholders: false });
  }

  const empty = typed.find((t) => t.text.trim() === "");
  if (empty) {
    return stop(`${empty.label === "stdin" ? "Standard input" : "--query"} is empty: give it a GraphQL query.`);
  }

  let files: string[];
  try {
    files = expandPatterns(patterns.filter((p) => p !== "-"));
  } catch (e) {
    return stop((e as Error).message);
  }
  if (files.length === 0 && typed.length === 0) return stop("No files or queries given.", USAGE);

  // Parse every document first, so a fragment defined in one file can be used in another.
  const errors: Problem[] = [];
  const problem = (where: string, file: string, line: number | null, message: string) =>
    errors.push({ where, file, line, message });
  const notes: string[] = [];
  const docs: SourceDocument[] = [];
  const unreadable: UnreadableDocument[] = [];
  const unmarked: string[] = [];
  const unchecked: Unchecked[] = [];
  const snippets: (Snippet & { file: string })[] = typed.map((t) => ({ ...t, file: t.label }));
  for (const file of files) {
    try {
      const found = documentsIn(file, readFileSync(file, "utf8"));
      for (const s of found.snippets) snippets.push({ ...s, file });
      unmarked.push(...found.unmarked);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      problem(file, file, null, err.code === "ENOENT" ? "file not found" : err.message);
    }
  }
  // Said before anything else can return: a query that wasn't checked must not go unnoticed.
  for (const where of github ? [] : unmarked) {
    io.err(`WARN ${where}: looks like a GraphQL query, not checked. If it's for the Admin API, start its template string with #graphql.`);
  }
  for (const snippet of snippets) {
    try {
      const { label, file, hadPlaceholders } = snippet;
      checkNesting(snippet.text); // before the recursive parser, and for placeholders too
      const document = parse(snippet.text);
      const incomplete = incompleteDefinitions(document, snippet.placeholders);
      docs.push({ label, file, hadPlaceholders, document, incomplete, line: snippet.line });
    } catch (e) {
      const message = (e as Error).message;
      // A syntax error says where it is; the text's first line is `snippet.line` in the file.
      const at = (e as GraphQLError).locations?.[0]?.line;
      const line = at !== undefined ? (snippet.line ?? 1) + at - 1 : (snippet.line ?? null);
      if (e instanceof NestingError) {
        // Always an error, even next to ${...} placeholders: more of them can't make it shallower.
        problem(snippet.label, snippet.file, snippet.line ?? null, message);
      } else if (snippet.hadPlaceholders) {
        // ${...} can stand for anything (a page size, a field list); without it the text may
        // not parse. That's a limit of reading source code, not an error in the user's query.
        const reason = `can't read it without its \${...} values (${message})`;
        if (command === "check" && mayHoldQuery(snippet.text)) {
          unchecked.push({ query: snippet.label, reason, file: snippet.file, line: snippet.line ?? null, operation: null });
        } else notes.push(`${snippet.label}: skipped, ${reason}`);
        unreadable.push(snippet);
      } else problem(snippet.label, snippet.file, line, message);
    }
  }

  const fragments = new FragmentIndex(docs, unreadable);
  const usedFragments = new Set<FragmentSource>();

  const results: FileResult[] = [];
  // Where each result came from (not part of the JSON that `estimate` prints).
  const places = new Map<FileResult, Place>();
  let queryCount = 0;
  for (const doc of docs) {
    const { label: where, document } = doc;
    const operations = document.definitions.filter(
      (d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION,
    );
    const queries = operations.filter((op) => op.operation === "query");
    const skipped = operations
      .filter((op) => op.operation !== "query")
      .map((op) => ({ query: op.name ? `${where} (${op.name.value})` : where, operation: op.operation }));
    if (queries.length === 0) {
      if (skipped.length > 0) results.push({ file: where, estimates: [], skipped });
      continue; // a fragment-only file has nothing to price on its own
    }
    queryCount += queries.length;
    const ownFragments = document.definitions.filter((d) => d.kind === Kind.FRAGMENT_DEFINITION);

    let used: FragmentSource[];
    try {
      used = fragments.usedBy(doc);
    } catch (e) {
      const reason = (e as Error).message;
      if (command === "check" && e instanceof UnreadableFragmentError) {
        unchecked.push({ query: where, reason, file: doc.file, line: doc.line ?? null, operation: null });
      } else problem(where, doc.file, doc.line ?? null, reason);
      continue;
    }
    for (const f of used) usedFragments.add(f);

    if (schema) {
      const problems = schemaProblems(schema, doc, queries, used);
      if (problems.length > 0) {
        for (const p of problems) problem(where, doc.file, p.line, p.message);
        continue;
      }
    }

    try {
      const text = print({ kind: Kind.DOCUMENT, definitions: [...queries, ...ownFragments] });
      // `check` prices variables at their worst case (see ParseOptions.useDefaults).
      const estimates = estimateQuery(text, {
        schema,
        sharedFragments: new Map(used.map((f) => [f.name, f.node!])),
        useVariableDefaults: command === "estimate",
      });
      // One estimate per query, in the same order. `check` leaves out the incomplete ones.
      const complete: Estimate[] = [];
      const lines: (number | null)[] = [];
      for (const [i, est] of estimates.entries()) {
        const line = lineIn(doc, queries[i]!.loc?.startToken.line);
        const gap = missingPart(fragments, doc, queries[i]!);
        if (gap && command === "check") {
          const reason = `${gap}, so its cost is unknown (${points(est.total)} without it)`;
          unchecked.push({ query: label(where, est), reason, file: doc.file, line, operation: est.operationName ?? null });
          continue;
        }
        if (gap) est.warnings.unshift(`incomplete: ${gap}, so this price may be too low.`);
        complete.push(est);
        lines.push(line);
      }
      const result: FileResult = { file: where, estimates: complete, ...(skipped.length > 0 ? { skipped } : {}) };
      results.push(result);
      places.set(result, { file: doc.file, lines });
    } catch (e) {
      problem(where, doc.file, doc.line ?? null, (e as Error).message);
    }
  }

  // Fragments no query uses aren't priced, but a typo in one is still worth reporting.
  if (schema && queryCount > 0) {
    for (const f of fragments.all) {
      if (!f.node || usedFragments.has(f)) continue;
      for (const p of unusedFragmentProblems(schema, f.node)) problem(f.where, f.file, null, p);
    }
  }

  if (queryCount === 0 && errors.length === 0 && unchecked.length === 0 && !results.some((r) => r.skipped)) {
    const message =
      files.length > 0
        ? `No GraphQL queries found in ${files.length} file${files.length === 1 ? "" : "s"}.`
        : "No GraphQL query found in the input.";
    // With --json or --format github the CI step reads stdout, so say it there as well.
    if (github) {
      io.out(annotation({ level: "error", title: "No queries found", message }));
      return 2;
    }
    if (command === "check" && parsed.values.json) {
      io.out(JSON.stringify(checkReport(budget, 0, [], [], [], [], [{ where: "", file: null, line: null, message }]), null, 2));
    }
    io.err(message);
    return 2;
  }

  const code =
    command === "estimate"
      ? printEstimates(results, parsed.values.json, io)
      : check({ results, places, unmarked, unchecked, errors, budget, json: parsed.values.json, github }, io);
  for (const n of notes) io.err(`note: ${n}`);
  if (!github) for (const e of errors) io.err(`${e.where}: ${e.message}`);
  return errors.length > 0 ? 2 : code;
}

/** Says which `${...}` left a query incomplete: one inside it, or inside a fragment it uses. */
function missingPart(fragments: FragmentIndex, doc: SourceDocument, query: OperationDefinitionNode): string | undefined {
  if (doc.incomplete.has(query)) return "a ${...} inside it was dropped";
  const fragment = fragments.usedBy(doc, query).find((f) => f.source!.incomplete.has(f.node!));
  return fragment && `a \${...} inside fragment "${fragment.name}" (${fragment.where}) was dropped`;
}

/** Every standard GraphQL check, except that shared fragments may go unused. */
const SCHEMA_RULES: readonly ValidationRule[] = specifiedRules.filter((r) => r !== NoUnusedFragmentsRule);

/**
 * With a schema, reports what Shopify would reject: anything that isn't valid GraphQL, such as
 * unknown fields, wrong argument values (e.g. an enum value like `sortKey: PRICE` that isn't
 * allowed) and undeclared variables. A typo fails loudly instead of being priced.
 */
function schemaProblems(
  schema: GraphQLSchema,
  doc: SourceDocument,
  queries: OperationDefinitionNode[],
  used: FragmentSource[],
): { message: string; line: number | null }[] {
  // Identical copies from other files count once; two in the query's own document are an error.
  const own = used.filter((f) => f.source === doc);
  const others = new Map(used.filter((f) => f.source !== doc).map((f) => [f.name, f]));
  const definitions = [...queries, ...[...own, ...others.values()].map((f) => f.node!)];
  // A variable that looks unused may be used inside a ${...} we had to drop.
  const incomplete = doc.hadPlaceholders || used.some((f) => f.source?.hadPlaceholders);
  const rules = incomplete ? SCHEMA_RULES.filter((r) => r !== NoUnusedVariablesRule) : SCHEMA_RULES;
  return validate(schema, { kind: Kind.DOCUMENT, definitions }, rules).map((e) => {
    const hint = /^Unknown fragment /.test(e.message)
      ? " If it is defined in another file, pass that file or its folder too."
      : "";
    // Only a location in this document's own text is a line in this file.
    const own = e.source !== undefined && e.source === doc.document.loc?.source;
    return { message: `${e.message}${hint} (checked against --schema)`, line: own ? lineIn(doc, e.locations?.[0]?.line) : null };
  });
}

/** The same for a fragment no query uses. Fragments it spreads are checked on their own. */
function unusedFragmentProblems(schema: GraphQLSchema, node: FragmentDefinitionNode): string[] {
  const rules = SCHEMA_RULES.filter((r) => r !== KnownFragmentNamesRule);
  return validate(schema, { kind: Kind.DOCUMENT, definitions: [node] }, rules).map(
    (e) => `${e.message} (checked against --schema)`,
  );
}

/**
 * Turns file names, folders and globs into a sorted list of files that can hold queries:
 * .graphql/.gql, and JS/TS files (searched for inline queries). A path that exists is taken
 * literally, so a route like `routes/[id].tsx` is not read as a glob. Folders skip node_modules,
 * build output and dot-folders. Throws if a glob or folder matches nothing, or if a file named
 * directly can't hold queries: in CI a typo in a path should fail loudly, not silently check
 * fewer files.
 */
export function expandPatterns(patterns: string[]): string[] {
  const files = new Set<string>();
  const canHoldQueries = (f: string) => (isGraphqlFile(f) || isCodeFile(f)) && !isDirectory(f);
  for (const pattern of patterns) {
    let matches: string[];
    if (/[*?[{]/.test(pattern) && !existsSync(pattern)) {
      matches = globSync(pattern).filter((f) => canHoldQueries(f) && !f.split(/[\\/]/).includes("node_modules"));
    } else if (isDirectory(pattern)) {
      matches = globSync("**/*", {
        cwd: pattern, // not part of the glob: the folder's own name may contain brackets
        exclude: (entry) => {
          const name = basename(String(entry));
          return SKIPPED_FOLDERS.has(name) || (name.startsWith(".") && name.length > 1);
        },
      })
        .map((f) => join(pattern, f))
        .filter(canHoldQueries);
    } else if (existsSync(pattern) && !canHoldQueries(pattern)) {
      // Named on purpose, so don't drop it quietly: `qpc check q.txt app` would otherwise
      // check every file except the one asked for.
      throw new Error(`"${pattern}" is not a .graphql, .gql or JS/TS file, so it can't hold queries.`);
    } else {
      matches = [pattern]; // a missing file is reported when we try to read it
    }
    if (matches.length === 0) throw new Error(`No .graphql, .gql or JS/TS files matched "${pattern}".`);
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
  for (const { file, estimates, skipped } of results) {
    for (const s of skipped ?? []) io.out(`${s.query}: skipped (${s.operation}; qpc prices queries only)`);
    for (const est of estimates) {
      io.out(`${label(file, est)}: ${points(est.total)}`);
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

interface CheckInput {
  results: FileResult[];
  places: Map<FileResult, Place>;
  unmarked: string[];
  unchecked: Unchecked[];
  errors: Problem[];
  budget: number;
  json: boolean;
  github: boolean;
}

/** Where one query is, for CI: its file (without `:line`), the line it starts on, its name. */
interface Where {
  file: string;
  line: number | null;
  operation: string | null;
}

function check({ results, places, unmarked, unchecked, errors, budget, json, github }: CheckInput, io: Output): number {
  const failures: { query: string; total: number; reason: string; warnings: string[]; level: "hard" | "budget"; where: Where }[] = [];
  // Passing queries print only what Shopify will likely reject and fields whose cost was never
  // measured (the price may be too low), not every guess we made.
  const warnings: { query: string; likelyRejected: string[]; unmeasured: string[]; where: Where }[] = [];
  let count = 0;
  for (const result of results) {
    const { file, estimates } = result;
    const place = places.get(result);
    estimates.forEach((est, i) => {
      count++;
      const where: Where = { file: place?.file ?? file, line: place?.lines[i] ?? null, operation: est.operationName ?? null };
      if (est.total > MAX_QUERY_COST) {
        failures.push({
          query: label(file, est),
          total: est.total,
          reason: `over Shopify's hard limit of ${MAX_QUERY_COST}; Shopify will reject it`,
          warnings: est.warnings,
          level: "hard",
          where,
        });
      } else if (est.total > budget) {
        failures.push({
          query: label(file, est),
          total: est.total,
          reason: `over budget of ${budget}`,
          warnings: est.warnings,
          level: "budget",
          where,
        });
      } else if (est.likelyRejected.length + est.unmeasured.length > 0) {
        warnings.push({ query: label(file, est), likelyRejected: est.likelyRejected, unmeasured: est.unmeasured, where });
      }
    });
  }

  const skipped = results.flatMap((r) => r.skipped ?? []);
  let summary = `${count} quer${count === 1 ? "y" : "ies"} checked, ${failures.length} over budget (max ${budget}).`;
  if (skipped.length > 0) summary += ` Skipped ${describeSkipped(skipped)} (only queries are priced).`;
  if (unchecked.length > 0) {
    summary += ` ${unchecked.length} quer${unchecked.length === 1 ? "y" : "ies"} not checked (see ${github ? "the errors" : "UNCHECKED"}).`;
  }
  if (unmarked.length > 0) {
    summary += ` ${unmarked.length} possible quer${unmarked.length === 1 ? "y" : "ies"} not checked (see WARN).`;
  }

  if (json) {
    io.out(
      JSON.stringify(
        checkReport(
          budget,
          count,
          failures.map(({ level: _level, where, ...f }) => ({ ...f, ...where })),
          skipped,
          warnings.map((w) => ({ query: w.query, warnings: [...w.likelyRejected, ...w.unmeasured], ...w.where })),
          unmarked,
          errors,
          unchecked,
        ),
        null,
        2,
      ),
    );
  } else if (github) {
    for (const f of failures) {
      const detail = f.warnings.map((w) => `\nwarning: ${w}`).join("");
      io.out(
        annotation({
          level: "error",
          title: f.level === "hard" ? "Query over Shopify's limit" : "Query over budget",
          message: `${f.where.operation ?? "query"}: ${points(f.total)}, ${f.reason}${detail}`,
          file: f.where.file,
          line: f.where.line,
        }),
      );
    }
    for (const u of unchecked) {
      io.out(annotation({ level: "error", title: "Query not checked", message: `${u.operation ?? "query"}: ${u.reason}`, file: u.file, line: u.line }));
    }
    for (const { likelyRejected, unmeasured, where } of warnings) {
      for (const [title, messages] of [
        ["Shopify will likely reject this query", likelyRejected],
        ["Price is a guess", unmeasured],
      ] as const) {
        if (messages.length === 0) continue;
        io.out(annotation({ level: "warning", title, message: messages.join("\n"), file: where.file, line: where.line }));
      }
    }
    for (const where of unmarked) {
      const [, file, line] = /^(.*):(\d+)$/.exec(where) ?? [undefined, where, undefined];
      io.out(
        annotation({
          level: "warning",
          title: "Possible query not checked",
          message: "Looks like a GraphQL query, not checked. If it's for the Admin API, start its template string with #graphql.",
          file,
          line: line === undefined ? null : Number(line),
        }),
      );
    }
    for (const e of errors) {
      io.out(annotation({ level: "error", title: "qpc could not check this", message: e.message, file: e.file, line: e.line }));
    }
    io.out(summary);
  } else {
    for (const f of failures) {
      io.err(`FAIL ${f.query}: ${points(f.total)}, ${f.reason}`);
      // Warnings explain guesses (e.g. a page size assumed to be 250) that may cause the failure.
      for (const w of f.warnings) io.err(`  warning: ${w}`);
    }
    for (const u of unchecked) io.err(`UNCHECKED ${u.query}: ${u.reason}`);
    for (const { query, likelyRejected, unmeasured } of warnings) {
      for (const w of [...likelyRejected, ...unmeasured]) io.err(`WARN ${query}: ${w}`);
    }
    (failures.length + unchecked.length > 0 ? io.err : io.out)(summary);
  }
  if (unchecked.length > 0) return 2;
  return failures.length > 0 ? 1 : 0;
}

/**
 * The JSON `check --json` prints. The first six keys are the original ones; every failure and
 * warning also carries `file`, `line` and `operation`, and `errors` lists what stopped a file
 * from being checked, so a red exit code never comes with a document that looks clean.
 */
function checkReport(
  budget: number,
  checked: number,
  failures: object[],
  skipped: Skipped[],
  warnings: object[],
  unchecked: string[],
  errors: Problem[],
  uncheckedQueries: Unchecked[] = [],
) {
  return {
    budget,
    checked,
    failures,
    skipped,
    warnings,
    // `unchecked` holds strings that only look like queries; `uncheckedQueries` fail the check.
    unchecked,
    uncheckedQueries,
    errors: errors.map(({ file, line, message }) => ({ file, line, message })),
  };
}

function points(n: number): string {
  return `${n} point${n === 1 ? "" : "s"}`;
}

/** "2 mutations", or "1 mutation and 1 subscription". */
function describeSkipped(skipped: Skipped[]): string {
  const counts = new Map<string, number>();
  for (const s of skipped) counts.set(s.operation, (counts.get(s.operation) ?? 0) + 1);
  return [...counts].map(([op, n]) => `${n} ${op}${n === 1 ? "" : "s"}`).join(" and ");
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
