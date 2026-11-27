// Compares our estimates with Shopify's measured costs. Pure functions (no files, no
// network) so they can be unit-tested; scripts/compare.ts and scripts/accuracy.ts wrap them.

import type { Estimate, FieldCost } from "./estimate.ts";
import type { MeasuredField } from "./shopify.ts";
import type { SetName } from "./corpus.ts";

/** What `npm run measure` saves for each query in fixtures/measured/<hash>.json. */
export interface MeasuredFixture {
  file: string;
  hash: string;
  set: SetName;
  apiVersion: string;
  measuredAt: string;
  query: string;
  requestedQueryCost: number;
  actualQueryCost: number | null;
  fields: MeasuredField[];
}

export interface FieldMismatch {
  path: string;
  /** A short description used to group similar mismatches together. */
  pattern: string;
  ours: FieldCost | undefined;
  theirs: MeasuredField | undefined;
}

/**
 * Lines up our per-field breakdown with Shopify's by path and returns every disagreement,
 * labelled with a pattern so mismatches can be grouped ("connection inside a connection",
 * "defined cost differs", ...). Fields only we list are ignored when we price them at 0,
 * since Shopify may simply leave free fields out of its breakdown.
 */
export function compareFields(estimate: Estimate, measured: MeasuredField[]): FieldMismatch[] {
  const ours = new Map(estimate.fields.map((f) => [f.path.join("."), f]));
  const theirs = new Map(measured.map((f) => [f.path.join("."), f]));
  const mismatches: FieldMismatch[] = [];

  for (const path of new Set([...ours.keys(), ...theirs.keys()])) {
    const o = ours.get(path);
    const t = theirs.get(path);
    let pattern: string | undefined;

    if (!o) pattern = "in Shopify's breakdown but not in ours";
    else if (!t) pattern = o.requestedTotalCost > 0 ? "in ours but not in Shopify's breakdown" : undefined;
    // Shopify sometimes reports definedCost as null; then only the totals can be compared.
    else if (t.definedCost !== null && o.definedCost !== t.definedCost) pattern = `defined cost differs (${o.kind}; manual cost?)`;
    else if (o.requestedTotalCost !== t.requestedTotalCost) pattern = shapePattern(o, ours);

    if (pattern) mismatches.push({ path, pattern, ours: o, theirs: t });
  }
  return mismatches;
}

/** Describes where a field sits, e.g. "connection inside a connection". */
function shapePattern(field: FieldCost, all: Map<string, FieldCost>): string {
  const insideConnection = field.path.some((_, i) => {
    if (i === field.path.length - 1) return false; // skip the field itself
    return all.get(field.path.slice(0, i + 1).join("."))?.kind === "connection";
  });
  return `total differs: ${field.kind}${insideConnection ? " inside a connection" : ""}`;
}

/** Groups mismatches by pattern, most common first. */
export function groupByPattern(
  rows: { fixture: string; mismatch: FieldMismatch }[],
): { pattern: string; count: number; examples: string[] }[] {
  const groups = new Map<string, { count: number; examples: string[] }>();
  for (const { fixture, mismatch } of rows) {
    const g = groups.get(mismatch.pattern) ?? { count: 0, examples: [] };
    g.count++;
    if (g.examples.length < 5) g.examples.push(`${fixture} ${mismatch.path}`);
    groups.set(mismatch.pattern, g);
  }
  return [...groups.entries()]
    .map(([pattern, g]) => ({ pattern, ...g }))
    .sort((a, b) => b.count - a.count);
}

export interface Scored {
  id: string;
  predicted: number;
  actual: number;
}

export interface Score {
  count: number;
  exactMatches: number;
  /** Percent of queries where predicted === actual. */
  exactPct: number;
  /** Percent where |predicted - actual| <= 1. */
  within1Pct: number;
  meanAbsoluteError: number;
  /** The 10 queries with the largest absolute error, worst first. */
  worst: (Scored & { error: number })[];
}

/** Accuracy of predicted totals against measured `requestedQueryCost`. */
export function scoreTotals(rows: Scored[]): Score {
  const withError = rows.map((r) => ({ ...r, error: Math.abs(r.predicted - r.actual) }));
  const n = rows.length;
  const exact = withError.filter((r) => r.error === 0).length;
  const within1 = withError.filter((r) => r.error <= 1).length;
  const totalError = withError.reduce((sum, r) => sum + r.error, 0);
  return {
    count: n,
    exactMatches: exact,
    exactPct: n === 0 ? 0 : (100 * exact) / n,
    within1Pct: n === 0 ? 0 : (100 * within1) / n,
    meanAbsoluteError: n === 0 ? 0 : totalError / n,
    worst: [...withError].sort((a, b) => b.error - a.error || a.id.localeCompare(b.id)).slice(0, 10),
  };
}
