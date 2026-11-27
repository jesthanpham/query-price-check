// EVERY pricing rule lives in this file. Each rule cites its evidence:
//   [DOC]        Shopify's docs, "GraphQL Admin API rate limits", Cost calculation table:
//                https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits
//                (read 2026-11-27).
//   [HYPOTHESIS] Not stated in the current docs. A starting guess that the measurement step
//                (scripts/measure.ts, then scripts/compare.ts) must confirm or correct.
//                Once confirmed, the comment is updated to cite measured fixture IDs
//                and docs/pricing-notes.md gets a line explaining the change.
//
// No rule here has been checked against live measurements yet (see RESULTS.md).

import type { FieldKind } from "./classify.ts";
import type { FieldNode } from "./parse.ts";

/** [DOC] "Scalar: 0", "Enum: 0". Leaves are free. */
export const SCALAR_COST = 0;

/** [DOC] "Object: 1". Each object you select costs one point (plus its children). */
export const OBJECT_COST = 1;

/**
 * [HYPOTHESIS] The docs only say connections are "Sized by first and last arguments".
 * An older, widely quoted Shopify formula gives a connection a base cost of 2 plus
 * (page size x cost of one item). Developers report that formula may be out of date,
 * so this needs measuring.
 */
export const CONNECTION_COST = 2;

/**
 * [HYPOTHESIS] `edges` and `pageInfo` directly under a connection are plumbing, not data,
 * so they are assumed free. (Each item's `node` is still an object and costs 1.)
 */
export const CONNECTION_PLUMBING_COST = 0;

/** [DOC] "A single query may not exceed a cost of 1,000 points". */
export const MAX_QUERY_COST = 1000;

/**
 * [HYPOTHESIS] Shopify's largest allowed page size. Used as the conservative guess when the
 * page size is unknown (an unset variable) so a budget check over-estimates, never under.
 */
export const MAX_PAGE_SIZE = 250;

/**
 * Manual per-field costs Shopify sets ([DOC] Shopify "reserves the right to set manual
 * costs on fields"). Keyed by "owner.field", where owner is the field that holds it
 * (connection plumbing skipped), e.g. "products.variants" or "query.shop".
 * EMPTY until measurement shows a field whose definedCost differs from the defaults.
 */
export const MANUAL_COSTS: Readonly<Record<string, number>> = {};

/** How much a field costs on its own, before counting its children. */
export function definedCost(
  field: FieldNode,
  kind: FieldKind,
  parentKind: FieldKind | "root",
  owner: string,
  manualCosts: Readonly<Record<string, number>> = MANUAL_COSTS,
): number {
  const manual = manualCosts[`${owner}.${field.name}`];
  if (manual !== undefined) return manual;

  if (parentKind === "connection" && (field.name === "edges" || field.name === "pageInfo")) {
    return CONNECTION_PLUMBING_COST;
  }

  switch (kind) {
    case "scalar":
      return SCALAR_COST;
    case "object":
      return OBJECT_COST;
    case "connection":
      return CONNECTION_COST;
  }
}

/**
 * [DOC] connections are "Sized by first and last arguments".
 * [HYPOTHESIS] if both are given, the larger one is used; if neither is usable, we assume
 * MAX_PAGE_SIZE and add a warning (Shopify itself rejects connections with neither).
 */
export function pageSize(args: Record<string, unknown>, warnings: string[], path: string): number {
  const sizes: number[] = [];
  for (const name of ["first", "last"]) {
    if (!(name in args)) continue;
    const value = args[name];
    if (typeof value === "number") sizes.push(value);
    else if (value !== null) {
      warnings.push(`${path}: "${name}" has no known value; assuming ${MAX_PAGE_SIZE}.`);
      sizes.push(MAX_PAGE_SIZE);
    }
  }
  if (sizes.length === 0) {
    warnings.push(`${path}: connection without first/last; assuming ${MAX_PAGE_SIZE}.`);
    return MAX_PAGE_SIZE;
  }
  return Math.max(...sizes);
}

/**
 * [HYPOTHESIS] Which children of a connection are repeated once per item, and so get
 * multiplied by the page size: `edges` and `nodes`. If neither is selected (e.g. a plain
 * list with a `first` argument), all children are treated as per-item.
 */
export function isPerItemChild(child: FieldNode, siblings: FieldNode[]): boolean {
  const hasItemList = siblings.some((s) => s.name === "edges" || s.name === "nodes");
  if (!hasItemList) return child.name !== "pageInfo";
  return child.name === "edges" || child.name === "nodes";
}

/**
 * [DOC] Interface and union: "Maximum of possible selections". When a selection has
 * fields under several type conditions (`... on Product` / `... on Collection`), only the
 * most expensive branch counts, plus everything selected outside any type condition.
 */
export function combineChildCosts(
  children: FieldNode[],
  costOf: (child: FieldNode) => number,
): number {
  let shared = 0;
  const byType = new Map<string, number>();
  for (const child of children) {
    const cost = costOf(child);
    if (child.onType === undefined) shared += cost;
    else byType.set(child.onType, (byType.get(child.onType) ?? 0) + cost);
  }
  const mostExpensiveBranch = byType.size > 0 ? Math.max(...byType.values()) : 0;
  return shared + mostExpensiveBranch;
}
