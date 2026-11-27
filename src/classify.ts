// Decides what kind of field each FieldNode is, using only the query text (no schema).
//
// Shopify prices fields by kind (scalar, object, connection), so this guess drives the cost.
// It is deliberately a separate, swappable function: a schema-aware version could replace
// it later using the introspection file saved by the measurement step.

import type { FieldNode } from "./parse.ts";

export type FieldKind = "scalar" | "object" | "connection";

/** Children that only exist inside a Relay-style connection. */
const CONNECTION_CHILDREN = new Set(["edges", "nodes", "pageInfo"]);

/**
 * `returnType` is the field's type name from the schema, when one was given. With it there is
 * no guessing: Relay connection types are named `...Connection`.
 */
export function classify(field: FieldNode, returnType?: string): FieldKind {
  // A leaf like `title` or `status` has no `{ ... }`: scalar or enum, both priced the same.
  if (!field.hasSelectionSet) return "scalar";

  if (returnType !== undefined) return returnType.endsWith("Connection") ? "connection" : "object";

  // Only a Relay-style connection has edges/nodes/pageInfo children. Measured: plain lists
  // that also take `first` (Product.options, Order.fulfillments) are priced like objects,
  // not multiplied by page size (e.g. options(first: 3) { name } costs 1). So `first`/`last`
  // alone does NOT make a connection. See docs/pricing-notes.md.
  if (field.children.some((c) => CONNECTION_CHILDREN.has(c.name))) return "connection";

  return "object";
}
