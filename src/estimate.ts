// Predicts a query's requested cost by walking the FieldNode tree and applying src/rules.ts.
//
// The output mirrors Shopify's own debug breakdown (`extensions.cost.fields`), using the
// same property names, so scripts/compare.ts can line them up path by path.

import { classify, type FieldKind } from "./classify.ts";
import { parseQuery, type FieldNode } from "./parse.ts";
import {
  MANUAL_COSTS,
  combineChildCosts,
  definedCost,
  isPerItemChild,
  pageSize,
} from "./rules.ts";

export interface FieldCost {
  path: string[];
  /** How we classified the field (not in Shopify's breakdown; helps explain mismatches). */
  kind: FieldKind;
  /** The "owner.field" key this field would have in rules.ts MANUAL_COSTS. */
  manualCostKey: string;
  /** The field's own cost (Shopify: definedCost). */
  definedCost: number;
  /** Cost of everything below it (Shopify: requestedChildrenCost). */
  requestedChildrenCost: number;
  /** definedCost + requestedChildrenCost (Shopify: requestedTotalCost). */
  requestedTotalCost: number;
}

export interface Estimate {
  operationName: string | undefined;
  /** Predicted `requestedQueryCost`. */
  total: number;
  /**
   * One entry per selected field. Costs for a field inside a connection are for ONE item,
   * not multiplied by the page size; the multiplying happens at the connection.
   */
  fields: FieldCost[];
  /** Things the estimate had to guess about (e.g. an unknown page size). */
  warnings: string[];
}

export interface EstimateOptions {
  variables?: Record<string, unknown>;
  /** Override the manual cost table (used by tests). */
  manualCosts?: Readonly<Record<string, number>>;
}

/** Estimates every operation in a query document. */
export function estimateQuery(source: string, options: EstimateOptions = {}): Estimate[] {
  return parseQuery(source, options.variables).map((op) => {
    const pricer = new Pricer(options.manualCosts ?? MANUAL_COSTS);
    // The root query object itself is free; only the fields under it cost anything.
    const total = combineChildCosts(op.fields, (f) => pricer.price(f, "root", "query"));
    return { operationName: op.name, total, fields: pricer.fields, warnings: pricer.warnings };
  });
}

class Pricer {
  readonly fields: FieldCost[] = [];
  readonly warnings: string[] = [];

  constructor(private readonly manualCosts: Readonly<Record<string, number>>) {}

  /**
   * Returns the total cost of `field` and records its breakdown.
   * `owner` is the name of the nearest real (non-plumbing) field above, for manual costs.
   */
  price(field: FieldNode, parentKind: FieldKind | "root" | "edges", owner: string): number {
    // `node` and `cursor` inside `edges` are classified normally; only the connection's own
    // direct children get the plumbing treatment (see rules.ts).
    const kind = classify(field);
    const ruleParent = parentKind === "edges" ? "object" : parentKind;
    const own = definedCost(field, kind, ruleParent, owner, this.manualCosts);

    let children = 0;
    if (kind === "connection") {
      children = this.priceConnectionChildren(field);
    } else if (kind === "object") {
      // Inside a connection, `edges` and `node` belong to the connection for manual-cost
      // lookups; every other object becomes the owner of its own children.
      const isPlumbing = parentKind === "connection" || parentKind === "edges";
      const childOwner = isPlumbing ? owner : field.name;
      const childParent = parentKind === "connection" && field.name === "edges" ? "edges" : kind;
      children = combineChildCosts(field.children, (c) => this.price(c, childParent, childOwner));
    }

    this.fields.push({
      path: field.path,
      kind,
      manualCostKey: `${owner}.${field.name}`,
      definedCost: own,
      requestedChildrenCost: children,
      requestedTotalCost: own + children,
    });
    return own + children;
  }

  /** A connection's children: per-item ones are multiplied by the page size. */
  private priceConnectionChildren(field: FieldNode): number {
    const size = pageSize(field.args, this.warnings, field.path.join("."));
    return combineChildCosts(field.children, (child) => {
      const cost = this.price(child, "connection", field.name);
      return isPerItemChild(child, field.children) ? cost * size : cost;
    });
  }
}
