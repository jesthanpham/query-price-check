// Placeholder values for arguments, shared by the field sweep (scripts/sweep.ts) and the
// args test set (scripts/generate-fresh.ts --set args). A placeholder only has to be valid
// for its type: the cost is computed from the query before anything runs, and a fake ID just
// returns null.

import {
  getNamedType,
  getNullableType,
  isEnumType,
  isInputObjectType,
  isListType,
  isNonNullType,
  isScalarType,
  type GraphQLField,
  type GraphQLInputType,
} from "graphql";

export type Field = GraphQLField<unknown, unknown>;
export type Kind = "scalar" | "object" | "connection";

export function kindOf(field: Field): Kind {
  const named = getNamedType(field.type);
  if (isScalarType(named) || isEnumType(named)) return "scalar";
  if (!named.name.endsWith("Connection")) return "object";
  // A few "...Connection" types list plain strings, with no items to select: price them as objects.
  const nodes = (named as { getFields(): Record<string, Field> }).getFields().nodes;
  const plain = nodes && (isScalarType(getNamedType(nodes.type)) || isEnumType(getNamedType(nodes.type)));
  return plain ? "object" : "connection";
}

/** For a connection field: the path to one item and the item's type name. */
export function connectionItem(field: Field): { itemPath: string[]; itemType: string } {
  const fields = (getNamedType(field.type) as { getFields(): Record<string, Field> }).getFields();
  if (fields.nodes) return { itemPath: ["nodes"], itemType: getNamedType(fields.nodes.type).name };
  const edgeFields = (getNamedType(fields.edges!.type) as { getFields(): Record<string, Field> }).getFields();
  return { itemPath: ["edges", "node"], itemType: getNamedType(edgeFields.node!.type).name };
}

/** `a { b { inner } }` for path ["a", "b"]. */
export const nest = (path: string[], inner: string) => path.reduceRight((body, name) => `${name} { ${body} }`, inner);

export const takesFirst = (field: Field) => field.args.some((a) => a.name === "first");

/**
 * Where the argument name or field name doesn't say what an ID points at. Found when the
 * first full sweep's placeholders were rejected ("Invalid id: gid://shopify/Node/1").
 */
const ID_TYPES: Record<string, string> = {
  node: "Product", // any Node works; a Product id is the simplest
  automaticDiscount: "DiscountAutomaticNode",
  event: "BasicEvent",
  productOperation: "ProductSetOperation",
  productResourceFeedback: "Product",
  marketLocalizableResource: "Metafield",
  marketLocalizableResourcesByIds: "Metafield",
  translatableResource: "Product",
  translatableResourcesByIds: "Product",
  customerOne: "Customer",
  customerTwo: "Customer",
  subscriptionBillingCycle: "SubscriptionContract",
  subscriptionBillingCycles: "SubscriptionContract",
};

/** "inventoryItemId" -> "InventoryItem": the type an ID argument most likely points at. */
function idType(argName: string, field: Field): string {
  const byField = ID_TYPES[field.name];
  if (byField && (argName === "id" || argName === "ids" || argName === "resourceId" || argName === "resourceIds" || argName === "contractId")) return byField;
  const stem = argName.replace(/Ids?$/, "");
  if (ID_TYPES[stem]) return ID_TYPES[stem]!;
  if (stem !== "" && stem !== argName) return stem[0]!.toUpperCase() + stem.slice(1);
  return getNamedType(field.type).name.replace(/Connection$/, "");
}

/** A placeholder value for a required argument, as GraphQL text, or undefined if we can't make one. */
export function exampleValue(type: GraphQLInputType, argName: string, field: Field, depth = 0): string | undefined {
  const t = getNullableType(type);
  if (isListType(t)) {
    const item = exampleValue(t.ofType, argName, field, depth);
    return item === undefined ? undefined : `[${item}]`;
  }
  if (isEnumType(t)) return t.getValues()[0]?.name;
  if (isInputObjectType(t)) {
    if (depth > 3) return undefined;
    // A "oneOf" input (e.g. ProductIdentifierInput) takes exactly one of its fields. Shopify's
    // saved introspection doesn't mark them, so any input with no required field gets just
    // its first field (valid for an ordinary all-optional input too).
    if (t.isOneOf || Object.values(t.getFields()).every((f) => !isNonNullType(f.type))) {
      const first = Object.values(t.getFields())[0]!;
      const v = exampleValue(first.type, first.name, field, depth + 1);
      return v === undefined ? undefined : `{ ${first.name}: ${v} }`;
    }
    const parts: string[] = [];
    for (const f of Object.values(t.getFields())) {
      if (!isNonNullType(f.type) || f.defaultValue !== undefined) continue;
      const v = exampleValue(f.type, f.name, field, depth + 1);
      if (v === undefined) return undefined;
      parts.push(`${f.name}: ${v}`);
    }
    return `{ ${parts.join(", ")} }`;
  }
  switch (t.name) {
    case "ID": return `"gid://shopify/${idType(argName, field)}/1"`;
    case "Int": return "1";
    case "Float": return "1.0";
    case "Boolean": return "false";
    case "DateTime": return `"2026-01-01T00:00:00Z"`;
    case "Date": return `"2026-01-01"`;
    case "URL": return `"https://example.com"`;
    default: return `"1"`; // String, Decimal, Money, JSON, ... all accept a string
  }
}

/** Realistic values for arguments Shopify checks when the query runs, by argument name. */
const NAMED_VALUES: Record<string, string> = {
  names: `["available"]`, // InventoryLevel.quantities
  namespace: `"custom"`,
  key: `"care_guide"`,
  keys: `["custom.care_guide"]`,
};

/** `name: value` for every required argument, or undefined if one can't be filled. */
export function requiredArgParts(field: Field): string[] | undefined {
  const parts: string[] = [];
  for (const a of field.args) {
    if (!isNonNullType(a.type) || a.defaultValue !== undefined) continue;
    const v = NAMED_VALUES[a.name] ?? exampleValue(a.type, a.name, field);
    if (v === undefined) return undefined;
    parts.push(`${a.name}: ${v}`);
  }
  return parts;
}

/** Argument text for a field: placeholders for required args, `first: 1` for lists. Undefined if impossible. */
export function argsFor(field: Field): string | undefined {
  const parts = requiredArgParts(field);
  if (parts === undefined) return undefined;
  // Lists and every "...Connection" (even ones of plain strings, like productTags) need a size.
  const listy = getNamedType(field.type).name.endsWith("Connection") || isListType(getNullableType(field.type));
  if (takesFirst(field) && listy && !parts.some((p) => p.startsWith("first:"))) parts.push("first: 1");
  return parts.length > 0 ? `(${parts.join(", ")})` : "";
}


/** The cheapest way to select a field (see the header comment). */
export function render(field: Field): string {
  const kind = kindOf(field);
  const args = argsFor(field) ?? "";
  if (kind === "scalar") return `${field.name}${args}`;
  if (kind === "connection") return `${field.name}${args} { ${nest(connectionItem(field).itemPath, "__typename")} }`;
  return `${field.name}${args} { __typename }`;
}

