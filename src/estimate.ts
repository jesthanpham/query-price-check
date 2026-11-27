// Predicts a query's requested cost by walking the FieldNode tree and applying src/rules.ts.
//
// The output mirrors Shopify's own debug breakdown (`extensions.cost.fields`), using the
// same property names, so scripts/compare.ts can line them up path by path.

import { classify, type FieldKind } from "./classify.ts";
import type { GraphQLSchema } from "graphql";
import { parseQuery, type FieldNode } from "./parse.ts";
import { returnTypeName } from "./schema.ts";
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
  /** The Admin API schema, for type-aware pricing (see src/schema.ts). Optional. */
  schema?: GraphQLSchema;
  /** Override the manual cost table (used by tests). */
  manualCosts?: Readonly<Record<string, number>>;
}

/** Estimates every operation in a query document. */
export function estimateQuery(source: string, options: EstimateOptions = {}): Estimate[] {
  return parseQuery(source, options.variables).map((op) => {
    const pricer = new Pricer(options.manualCosts ?? MANUAL_COSTS, options.schema);
    const rootType = options.schema?.getQueryType()?.name;
    // The root query object itself is free; only the fields under it cost anything.
    const total = combineChildCosts(op.fields, (f) => pricer.price(f, "root", rootType));
    return { operationName: op.name, total, fields: pricer.fields, warnings: pricer.warnings };
  });
}

class Pricer {
  readonly fields: FieldCost[] = [];
  readonly warnings: string[] = [];

  constructor(
    private readonly manualCosts: Readonly<Record<string, number>>,
    private readonly schema: GraphQLSchema | undefined,
  ) {}

  /**
   * Returns the total cost of `field` and records its breakdown. `parentType` is the type
   * name of the object this field belongs to; it's only known when a schema was given.
   */
  price(field: FieldNode, parentKind: FieldKind | "root", parentType?: string): number {
    // Inside `... on Product { }` the field belongs to Product, whatever the parent returns.
    const ownerType = field.typeCondition ?? parentType;
    const returnType =
      this.schema && ownerType ? returnTypeName(this.schema, ownerType, field.name) : undefined;
    const types = ownerType && returnType ? { parentType: ownerType, returnType } : undefined;

    const kind = classify(field, returnType);
    const own = definedCost(field, kind, parentKind, this.manualCosts, types);

    // `children` follows Shopify's requestedChildrenCost: for a connection it is the cost of
    // ONE item (plus pageInfo), before the page-size multiplier is applied.
    let children = 0;
    let total = own;
    if (kind === "connection") {
      const size = pageSize(field.args, this.warnings, field.path.join("."));
      let perItem = 0;
      let once = 0;
      for (const child of field.children) {
        const cost = this.price(child, "connection", returnType);
        if (isPerItemChild(child)) perItem += cost;
        else once += cost;
      }
      children = perItem + once;
      total = own + pageSizeMultiplier(size) * perItem + once;
    } else if (kind === "object") {
      children = combineChildCosts(field.children, (c) => this.price(c, kind, returnType));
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
