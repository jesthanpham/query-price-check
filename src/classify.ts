// Decides what kind of field each FieldNode is, using only the query text (no schema).
//
// Shopify prices fields by kind (scalar, object, connection), so this guess drives the cost.
// It is deliberately a separate, swappable function: a schema-aware version could replace
// it later using the introspection file saved by the measurement step.

import type { FieldNode } from "./parse.ts";

export type FieldKind = "scalar" | "object" | "connection";

/** Children that only exist inside a Relay-style connection. */
const CONNECTION_CHILDREN = new Set(["edges", "nodes", "pageInfo"]);

export function classify(field: FieldNode): FieldKind {
  // A leaf like `title` or `status` has no `{ ... }`: scalar or enum, both priced the same.
  if (!field.hasSelectionSet) return "scalar";

  // `first`/`last` are the paging arguments Shopify sizes connections by.
  if ("first" in field.args || "last" in field.args) return "connection";

  // `products { edges { ... } }` without paging args is still a connection (Shopify will
  // reject it for missing first/last, but we should still recognise it).
  if (field.children.some((c) => CONNECTION_CHILDREN.has(c.name))) return "connection";

  return "object";
}
