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
  pageSizeMultiplier,
} from "./rules.ts";

export interface FieldCost {
  path: string[];
  /** How we classified the field (not in Shopify's breakdown; helps explain mismatches). */
  kind: FieldKind;
  /** The field's own cost (Shopify: definedCost). */
  definedCost: number;
  /** Cost of everything below it; for a connection, of one item (Shopify: requestedChildrenCost). */
  requestedChildrenCost: number;
  /**
   * The field's full cost (Shopify: requestedTotalCost). For objects this is
   * definedCost + requestedChildrenCost; for connections the per-item part is multiplied.
   */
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
    const total = combineChildCosts(op.fields, (f) => pricer.price(f, "root"));
    return { operationName: op.name, total, fields: pricer.fields, warnings: pricer.warnings };
  });
}

class Pricer {
  readonly fields: FieldCost[] = [];
  readonly warnings: string[] = [];

  constructor(private readonly manualCosts: Readonly<Record<string, number>>) {}

  /** Returns the total cost of `field` and records its breakdown. */
  price(field: FieldNode, parentKind: FieldKind | "root"): number {
    const kind = classify(field);
    const own = definedCost(field, kind, parentKind, this.manualCosts);

    // `children` follows Shopify's requestedChildrenCost: for a connection it is the cost of
    // ONE item (plus pageInfo), before the page-size multiplier is applied.
    let children = 0;
    let total = own;
    if (kind === "connection") {
      const size = pageSize(field.args, this.warnings, field.path.join("."));
      let perItem = 0;
      let once = 0;
      for (const child of field.children) {
        const cost = this.price(child, "connection");
        if (isPerItemChild(child)) perItem += cost;
        else once += cost;
      }
      children = perItem + once;
      total = own + pageSizeMultiplier(size) * perItem + once;
    } else if (kind === "object") {
      children = combineChildCosts(field.children, (c) => this.price(c, kind));
      total = own + children;
    }

    this.fields.push({
      path: field.path,
      kind,
      definedCost: own,
      requestedChildrenCost: children,
      requestedTotalCost: total,
    });
    return total;
  }
}
