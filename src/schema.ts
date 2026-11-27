// Optional schema support. With the Admin API schema (saved by `npm run measure` to
// fixtures/schema.json), the estimator can look up what TYPE each field returns instead of
// guessing from the query's shape. That lets rules be written per type ("money is free")
// rather than per field name, so they also cover fields that were never measured.

import { readFileSync } from "node:fs";
import {
  buildClientSchema,
  getNamedType,
  isInterfaceType,
  isObjectType,
  type GraphQLSchema,
  type IntrospectionQuery,
} from "graphql";

/** Loads a schema file written by `npm run measure` ({ apiVersion, data }) or a raw introspection result. */
export function loadSchema(path: string): GraphQLSchema {
  const saved = JSON.parse(readFileSync(path, "utf8")) as { data?: IntrospectionQuery } & IntrospectionQuery;
  // assumeValid: Shopify's schema breaks a strict graphql v17 self-check (see scripts/measure.ts).
  return buildClientSchema(saved.data ?? saved, { assumeValid: true });
}

/** The name of the type that `parentType.fieldName` returns (lists unwrapped), if known. */
export function returnTypeName(
  schema: GraphQLSchema,
  parentType: string,
  fieldName: string,
): string | undefined {
  const type = schema.getType(parentType);
  if (!isObjectType(type) && !isInterfaceType(type)) return undefined;
  const field = type.getFields()[fieldName];
  return field ? getNamedType(field.type).name : undefined;
}
