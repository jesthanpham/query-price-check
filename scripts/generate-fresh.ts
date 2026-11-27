// Generates the FRESH holdout: queries built to test what the first holdout couldn't, namely
// field names and page sizes that never appear anywhere in the original corpus.
//
//   npm run generate:fresh
//
// Unlike scripts/generate.ts (a hand-written field catalogue), this walks the real Admin API
// schema saved by `npm run measure` (fixtures/schema.json), so it can reach any field.
// Every query is checked against the schema here, before anything is sent to Shopify.
// Writes corpus-fresh/queries/*.graphql and corpus-fresh/split.json (every query in set
// "fresh"). Commit both BEFORE measuring, like the original split.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import {
  getNamedType,
  getNullableType,
  isEnumType,
  isInterfaceType,
  isListType,
  isNonNullType,
  isObjectType,
  isScalarType,
  parse,
  validate,
  type GraphQLField,
  type GraphQLSchema,
} from "graphql";
import { FRESH_SPLIT_PATH, loadCorpus, queryHash, type SplitFile } from "../src/corpus.ts";
import { estimateQuery } from "../src/estimate.ts";
import { parseQuery, type FieldNode } from "../src/parse.ts";
import { MAX_QUERY_COST } from "../src/rules.ts";
import { loadSchema } from "../src/schema.ts";
import { makeRng, type Rng } from "./rng.ts";

const SEED = 20261128;
const COUNT = 100;
const OUT_DIR = "corpus-fresh/queries";

/** Page sizes the original corpus never used (checked below against the corpus). */
const FRESH_PAGE_SIZES = [4, 7, 8, 12, 30, 40, 60, 75, 120, 150, 200];

/**
 * Root connections to start from: the same resources the app has read scopes for
 * (read_products, read_orders, read_customers, read_inventory, read_locations).
 */
const ROOTS = ["products", "productVariants", "collections", "customers", "orders", "locations", "inventoryItems"];

/**
 * Fields that need scopes the app doesn't have, or are otherwise known to fail, so a query
 * containing them would only be dropped. Kept short and generic on purpose.
 */
const SKIP_FIELDS = new Set([
  "resourcePublications", "resourcePublicationsV2", "resourcePublicationOnCurrentPublication",
  "publishedOnCurrentPublication", "publishedOnPublication", "availablePublicationsCount",
  "publicationCount", "unpublishedPublications", "sellingPlanGroups", "sellingPlanGroupsCount",
  "paymentMethods", "returns", "fulfillmentOrders", "storeCreditAccounts", "companyContactProfiles",
  "risks", "disputes", "paymentTerms", "translations", "events", "agreements", "channelInformation",
  "contextualPricing", "productParents", "bundleComponents", "quantityPriceBreaks",
  "productPublications", "publications", "inCollection", "hasProduct", "metafieldDefinitions",
  "metafieldsSet", "mergeable", "subscriptionContracts", "lastOrder", "statistics",
  "localPickupSettingsV2", "suggestedRefund", "staffMember", "app", "channel", "publication",
  "scheduledChangesCount", "scheduledChanges", "localizationExtensions", "localizedFields",
]);

interface Vocabulary {
  names: Set<string>;
  sizes: Set<number>;
}

/** Every field name and page size used anywhere in the original corpus (train + holdout). */
function originalVocabulary(): Vocabulary {
  const names = new Set<string>();
  const sizes = new Set<number>();
  const walk = (fields: FieldNode[]) => {
    for (const f of fields) {
      names.add(f.name);
      for (const arg of ["first", "last"]) if (typeof f.args[arg] === "number") sizes.add(f.args[arg] as number);
      walk(f.children);
    }
  };
  for (const q of loadCorpus()) for (const op of parseQuery(q.text)) walk(op.fields);
  return { names, sizes };
}

/** True if every required argument of the field has a default, so we can call it bare. */
function callableBare(field: GraphQLField<unknown, unknown>): boolean {
  return field.args.every((a) => !isNonNullType(a.type) || a.defaultValue !== undefined);
}

class FreshBuilder {
  constructor(
    private readonly schema: GraphQLSchema,
    private readonly rng: Rng,
    private readonly vocab: Vocabulary,
  ) {}

  /** Prefer a field the original corpus never used; sometimes take a known one for realism. */
  private pickFields(fields: GraphQLField<unknown, unknown>[], count: number) {
    const unseen = fields.filter((f) => !this.vocab.names.has(f.name));
    const pool = unseen.length > 0 && this.rng.chance(0.8) ? unseen : fields;
    return this.rng.some(pool, count);
  }

  /** The `{ ... }` body for an object or interface type. */
  selection(typeName: string, levelsLeft: number, indent: string): string {
    const type = this.schema.getType(typeName);
    if (!isObjectType(type) && !isInterfaceType(type)) return "{ __typename }";
    const all = Object.values(type.getFields()).filter(
      (f) => !SKIP_FIELDS.has(f.name) && !f.deprecationReason && callableBare(f),
    );
    const leaves = all.filter((f) => {
      const named = getNamedType(f.type);
      return isScalarType(named) || isEnumType(named);
    });
    const nested = all.filter((f) => {
      const named = getNamedType(f.type);
      return isObjectType(named) || isInterfaceType(named);
    });

    const inner = indent + "  ";
    const lines = this.pickFields(leaves, this.rng.int(1, 3)).map((f) => `${inner}${f.name}`);
    if (levelsLeft > 0 && nested.length > 0) {
      for (const f of this.pickFields(nested, this.rng.int(1, 2))) {
        lines.push(this.nestedField(f, levelsLeft - 1, inner));
      }
    }
    if (lines.length === 0) lines.push(`${inner}__typename`);
    return `{\n${lines.join("\n")}\n${indent}}`;
  }

  private nestedField(field: GraphQLField<unknown, unknown>, levelsLeft: number, indent: string): string {
    const named = getNamedType(field.type).name;
    if (named.endsWith("Connection")) {
      const itemType = named.slice(0, -"Connection".length);
      return this.connection(field.name, itemType, levelsLeft, indent);
    }
    // A plain list that accepts `first` gets one, to test lists with fresh sizes too.
    const takesFirst = field.args.some((a) => a.name === "first");
    const isList = isListType(getNullableType(field.type));
    const args = isList && takesFirst ? `(first: ${this.rng.pick(FRESH_PAGE_SIZES)})` : "";
    return `${indent}${field.name}${args} ${this.selection(named, levelsLeft, indent)}`;
  }

  connection(field: string, itemType: string, levelsLeft: number, indent: string): string {
    const size = this.rng.pick(FRESH_PAGE_SIZES);
    const inner = indent + "  ";
    const lines: string[] = [];
    if (this.rng.chance(0.25)) lines.push(`${inner}pageInfo {\n${inner}  hasNextPage\n${inner}}`);
    if (this.rng.chance(0.5)) {
      lines.push(`${inner}edges {\n${inner}  node ${this.selection(itemType, levelsLeft, inner + "  ")}\n${inner}}`);
    } else {
      lines.push(`${inner}nodes ${this.selection(itemType, levelsLeft, inner)}`);
    }
    return `${indent}${field}(first: ${size}) {\n${lines.join("\n")}\n${indent}}`;
  }
}

function main(): void {
  if (existsSync(FRESH_SPLIT_PATH) && !process.argv.includes("--force")) {
    console.error(`${FRESH_SPLIT_PATH} exists; the fresh set is fixed. Use --force only before measuring it.`);
    process.exit(1);
  }
  const schema = loadSchema("fixtures/schema.json");
  const vocab = originalVocabulary();
  const sizesReused = FRESH_PAGE_SIZES.filter((s) => vocab.sizes.has(s));
  if (sizesReused.length > 0) throw new Error(`Fresh page sizes already in the corpus: ${sizesReused}`);

  const rng = makeRng(SEED);
  const queryRoot = schema.getQueryType()!.getFields();
  const seen = new Set<string>();
  const queries: string[] = [];
  let rejected = 0;

  while (queries.length < COUNT) {
    const builder = new FreshBuilder(schema, rng, vocab);
    const root = rng.pick(ROOTS);
    const itemType = getNamedType(queryRoot[root]!.type).name.replace(/Connection$/, "");
    const depth = rng.int(1, 3);
    const body = builder.connection(root, itemType, depth - 1, "  ");
    const name = `Fresh${String(queries.length + 1).padStart(3, "0")}`;
    const text = `query ${name} {\n${body}\n}\n`;

    // Must be valid, under the limit by both estimators, contain an unseen field name, and
    // not duplicate an earlier query.
    const invalid = validate(schema, parse(text)).length > 0;
    const cost = Math.max(estimateQuery(text)[0]!.total, estimateQuery(text, { schema })[0]!.total);
    const names = new Set<string>();
    const walk = (fs: FieldNode[]) => fs.forEach((f) => (names.add(f.name), walk(f.children)));
    walk(parseQuery(text)[0]!.fields);
    const hasUnseen = [...names].some((n) => !vocab.names.has(n));
    const key = text.replace(/query Fresh\d+/, "query Q");
    if (invalid || cost > MAX_QUERY_COST || !hasUnseen || seen.has(key)) {
      rejected++;
      continue;
    }
    seen.add(key);
    queries.push(text);
  }

  mkdirSync(OUT_DIR, { recursive: true });
  const split: SplitFile = {
    seed: `generate-fresh-${SEED}`,
    holdoutFraction: 1,
    createdAt: new Date().toISOString(),
    counts: { fresh: queries.length },
    queries: queries.map((text, i) => {
      const file = `${OUT_DIR}/f${String(i + 1).padStart(3, "0")}.graphql`;
      writeFileSync(file, `# Generated by scripts/generate-fresh.ts (seed ${SEED}). Do not edit.\n${text}`);
      return { file, hash: queryHash(text), set: "fresh" as const };
    }),
  };
  writeFileSync(FRESH_SPLIT_PATH, JSON.stringify(split, null, 2) + "\n");
  console.log(`Wrote ${queries.length} fresh queries to ${OUT_DIR}/ (rejected ${rejected} candidates).`);
}

main();
