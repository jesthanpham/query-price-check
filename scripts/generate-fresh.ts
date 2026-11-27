// Generates the FRESH holdout: queries built to test what the first holdout couldn't, namely
// field names and page sizes that never appear anywhere in the original corpus.
//
//   npm run generate:fresh                  the fresh set (corpus-fresh/, already fixed)
//   npm run generate:fresh -- --set fresh2  the second fresh set (corpus-fresh2/)
//
// Unlike scripts/generate.ts (a hand-written field catalogue), this walks the real Admin API
// schema saved by `npm run measure` (fixtures/schema.json), so it can reach any field.
// Every query is checked against the schema here, before anything is sent to Shopify.
// Writes <dir>/queries/*.graphql and <dir>/split.json (every query in the one set). Commit
// both BEFORE measuring, like the original split.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import { requiredArgParts } from "./placeholders.ts";
import { ARGS_SPLIT_PATH, SCOPES_SPLIT_PATH, FRESH2_SPLIT_PATH, FRESH_SPLIT_PATH, loadCorpus, queryHash, type SplitFile } from "../src/corpus.ts";
import { estimateQuery } from "../src/estimate.ts";
import { parseQuery, type FieldNode } from "../src/parse.ts";
import { MAX_QUERY_COST } from "../src/rules.ts";
import { loadSchema } from "../src/schema.ts";
import { makeRng, type Rng } from "./rng.ts";

const COUNT = 100;

/**
 * One entry per fresh set. `fresh` must stay exactly as it was (it is committed and scored),
 * so its settings never change. Each later set gets a new seed and folder, page sizes no
 * earlier set used, and treats every earlier corpus as "seen" vocabulary.
 */
const SETS = {
  fresh: {
    seed: 20261128,
    outDir: "corpus-fresh/queries",
    splitPath: FRESH_SPLIT_PATH,
    earlierCorpora: ["corpus"],
    pageSizes: [4, 7, 8, 12, 30, 40, 60, 75, 120, 150, 200],
  },
  fresh2: {
    seed: 20261206,
    outDir: "corpus-fresh2/queries",
    splitPath: FRESH2_SPLIT_PATH,
    earlierCorpora: ["corpus", "corpus-fresh"],
    pageSizes: [6, 9, 14, 18, 35, 45, 70, 90, 110, 175, 225],
  },
  // Fields that NEED arguments (skipped by the first two sets), filled by
  // scripts/placeholders.ts. Every query must use at least one.
  args: {
    seed: 20261208,
    outDir: "corpus-args/queries",
    splitPath: ARGS_SPLIT_PATH,
    earlierCorpora: ["corpus", "corpus-fresh", "corpus-fresh2"],
    pageSizes: [11, 13, 22, 28, 33, 55, 80, 130, 190, 240],
  },
  // Starts only from root connections the 14 extra read scopes opened, and prefers fields
  // first measured by the re-sweep (fixtures/sweep-new-scopes.json).
  scopes: {
    seed: 20261210,
    outDir: "corpus-scopes/queries",
    splitPath: SCOPES_SPLIT_PATH,
    earlierCorpora: ["corpus", "corpus-fresh", "corpus-fresh2", "corpus-last", "corpus-args"],
    pageSizes: [17, 19, 21, 24, 27, 36, 48, 66, 85, 99],
  },
} as const;
type FreshSet = keyof typeof SETS;

const setArg = process.argv.includes("--set") ? process.argv[process.argv.indexOf("--set") + 1] : "fresh";
if (!(setArg! in SETS)) throw new Error(`Unknown fresh set "${setArg}"; expected one of ${Object.keys(SETS)}.`);
const SET = setArg as FreshSet;
const { seed: SEED, outDir: OUT_DIR, splitPath: SPLIT_OUT, earlierCorpora, pageSizes: FRESH_PAGE_SIZES } = SETS[SET];
/** In args mode, fields with required arguments are allowed and preferred. */
const ARGS_MODE = SET === "args";
/** In scopes mode: only the newly opened roots; fields first measured by the re-sweep preferred. */
const SCOPES_MODE = SET === "scopes";
const NEW_SCOPES = SCOPES_MODE
  ? (JSON.parse(readFileSync("fixtures/sweep-new-scopes.json", "utf8")) as { nowMeasured: string[]; newlyMeasuredOverall: string[] })
  : { nowMeasured: [], newlyMeasuredOverall: [] };
const NEW_FIELD_NAMES = new Set(NEW_SCOPES.newlyMeasuredOverall.map((k) => k.split(".")[1]!));
/** Fixed number of queries per set ("scopes" is a small set). */
const SET_COUNT = SCOPES_MODE ? 40 : COUNT;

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

/**
 * For fresh2 onwards: Type.field pairs the field sweep (fixtures/sweep.json) found the app
 * can't read ("Access denied"), so queries aren't wasted on them. This uses only which
 * fields are READABLE, not what they cost. `fresh` was made before the sweep, so it skips
 * nothing extra (that keeps it reproducible).
 */
const DENIED: Set<string> =
  SET === "fresh" || !existsSync("fixtures/sweep.json")
    ? new Set()
    : new Set(
        (JSON.parse(readFileSync("fixtures/sweep.json", "utf8")).skipped as { field: string; reason: string }[])
          .filter((s) => s.reason.includes("Access denied"))
          .map((s) => s.field),
      );

/** `(a: 1, b: 2)`, or nothing when there are no arguments. */
const argText = (parts: string[]) => (parts.length > 0 ? `(${parts.join(", ")})` : "");

interface Vocabulary {
  names: Set<string>;
  sizes: Set<number>;
}

/** Every field name and page size used anywhere in the earlier corpora. */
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
  for (const root of earlierCorpora) for (const q of loadCorpus(root)) for (const op of parseQuery(q.text)) walk(op.fields);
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
    if (SCOPES_MODE) {
      const fresh = fields.filter((f) => NEW_FIELD_NAMES.has(f.name));
      return this.rng.some(fresh.length > 0 && this.rng.chance(0.7) ? fresh : fields, count);
    }
    if (ARGS_MODE) {
      const needArgs = fields.filter((f) => requiredArgParts(f)!.length > 0);
      return this.rng.some(needArgs.length > 0 && this.rng.chance(0.7) ? needArgs : fields, count);
    }
    const unseen = fields.filter((f) => !this.vocab.names.has(f.name));
    const pool = unseen.length > 0 && this.rng.chance(0.8) ? unseen : fields;
    return this.rng.some(pool, count);
  }

  /** The `{ ... }` body for an object or interface type. */
  selection(typeName: string, levelsLeft: number, indent: string): string {
    const type = this.schema.getType(typeName);
    if (!isObjectType(type) && !isInterfaceType(type)) return "{ __typename }";
    const all = Object.values(type.getFields()).filter(
      // SKIP_FIELDS listed fields the app couldn't read before the extra scopes; scopes mode
      // relies on the re-sweep's own access-denied list (DENIED) instead.
      (f) => (SCOPES_MODE || !SKIP_FIELDS.has(f.name)) && !DENIED.has(`${typeName}.${f.name}`) && !f.deprecationReason && (ARGS_MODE ? requiredArgParts(f) !== undefined : callableBare(f)),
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
    const lines = this.pickFields(leaves, this.rng.int(1, 3)).map((f) => `${inner}${f.name}${argText(this.required(f))}`);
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
      return this.connection(field.name, itemType, levelsLeft, indent, this.required(field));
    }
    // A plain list that accepts `first` gets one, to test lists with fresh sizes too.
    const takesFirst = field.args.some((a) => a.name === "first");
    const isList = isListType(getNullableType(field.type));
    const parts = [...this.required(field), ...(isList && takesFirst ? [`first: ${this.rng.pick(FRESH_PAGE_SIZES)}`] : [])];
    return `${indent}${field.name}${argText(parts)} ${this.selection(named, levelsLeft, indent)}`;
  }

  /** True once this query uses a field with required arguments (args mode needs one). */
  usedArgs = false;

  /** Placeholder values for a field's required arguments (none outside args mode). */
  required(field: GraphQLField<unknown, unknown>): string[] {
    const parts = requiredArgParts(field) ?? [];
    if (parts.length > 0) this.usedArgs = true;
    return parts;
  }

  connection(field: string, itemType: string, levelsLeft: number, indent: string, extraArgs: string[] = []): string {
    const size = this.rng.pick(FRESH_PAGE_SIZES);
    const inner = indent + "  ";
    const lines: string[] = [];
    if (this.rng.chance(0.25)) lines.push(`${inner}pageInfo {\n${inner}  hasNextPage\n${inner}}`);
    if (this.rng.chance(0.5)) {
      lines.push(`${inner}edges {\n${inner}  node ${this.selection(itemType, levelsLeft, inner + "  ")}\n${inner}}`);
    } else {
      lines.push(`${inner}nodes ${this.selection(itemType, levelsLeft, inner)}`);
    }
    return `${indent}${field}(${[...extraArgs, `first: ${size}`].join(", ")}) {\n${lines.join("\n")}\n${indent}}`;
  }
}

function main(): void {
  if (existsSync(SPLIT_OUT) && !process.argv.includes("--force")) {
    console.error(`${SPLIT_OUT} exists; the ${SET} set is fixed. Use --force only before measuring it.`);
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

  // scopes mode: newly readable root connections whose items are objects.
  const roots: readonly string[] = SCOPES_MODE
    ? NEW_SCOPES.nowMeasured
        .filter((k) => k.startsWith("QueryRoot."))
        .map((k) => k.split(".")[1]!)
        .filter((r) => {
          const named = getNamedType(queryRoot[r]!.type).name;
          const item = schema.getType(named.replace(/Connection$/, ""));
          return named.endsWith("Connection") && (isObjectType(item) || isInterfaceType(item));
        })
    : ROOTS;
  if (SCOPES_MODE) console.log(`Roots: ${roots.join(", ")}`);

  while (queries.length < SET_COUNT) {
    const builder = new FreshBuilder(schema, rng, vocab);
    const root = rng.pick(roots);
    const itemType = getNamedType(queryRoot[root]!.type).name.replace(/Connection$/, "");
    const depth = rng.int(1, 3);
    const body = builder.connection(root, itemType, depth - 1, "  ", builder.required(queryRoot[root]!));
    const name = `Fresh${String(queries.length + 1).padStart(3, "0")}`;
    const text = `query ${name} {\n${body}\n}\n`;

    // Must be valid, under the limit by both estimators, contain an unseen field name, and
    // not duplicate an earlier query.
    const invalid = validate(schema, parse(text)).length > 0;
    const cost = Math.max(estimateQuery(text)[0]!.total, estimateQuery(text, { schema })[0]!.total);
    const names = new Set<string>();
    const walk = (fs: FieldNode[]) => fs.forEach((f) => (names.add(f.name), walk(f.children)));
    walk(parseQuery(text)[0]!.fields);
    // fresh/fresh2: at least one field name no earlier set used; args: at least one field
    // that needs arguments.
    const hasUnseen = SCOPES_MODE ? true : ARGS_MODE ? builder.usedArgs : [...names].some((n) => !vocab.names.has(n));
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
    counts: { [SET]: queries.length },
    queries: queries.map((text, i) => {
      const file = `${OUT_DIR}/f${String(i + 1).padStart(3, "0")}.graphql`;
      writeFileSync(file, `# Generated by scripts/generate-fresh.ts (seed ${SEED}). Do not edit.\n${text}`);
      return { file, hash: queryHash(text), set: SET };
    }),
  };
  writeFileSync(SPLIT_OUT, JSON.stringify(split, null, 2) + "\n");
  console.log(`Wrote ${queries.length} ${SET} queries to ${OUT_DIR}/ (rejected ${rejected} candidates).`);
}

main();
