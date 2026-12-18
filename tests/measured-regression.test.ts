// Replays every query whose real cost was measured on Shopify (fixtures/measured/) and
// compares our total with the recorded one.
//
// This is a REGRESSION check on data already seen, not an accuracy score. Many of these
// queries were used to tune src/rules.ts, and the held-out sets were scored before later
// rule changes. The held-out scores are in RESULTS.md and fixtures/holdout-score.json.
//
// If a rule change makes this fail, fix the rule. Never edit a fixture: those are
// Shopify's numbers.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MeasuredFixture } from "../src/compare.ts";
import { estimateQuery } from "../src/estimate.ts";
import { loadSchema } from "../src/schema.ts";
import type { GraphQLSchema } from "graphql";

const DIR = "fixtures/measured";

// One file per distinct query; _dropped.json lists the queries Shopify rejected.
const fixtures = readdirSync(DIR)
  .filter((name) => name.endsWith(".json") && !name.startsWith("_"))
  .map((name) => JSON.parse(readFileSync(join(DIR, name), "utf8")) as MeasuredFixture);

/**
 * The queries that can't be priced exactly without a schema, because a name costs different
 * amounts on different types. With the schema all three are exact.
 */
const KNOWN_MISSES_WITHOUT_SCHEMA = [
  // Fragments on an interface and on a type that implements it: Shopify adds them.
  { file: "corpus-adversarial/queries/a13.graphql", predicted: 6, measured: 10 },
  // Shop.billingAddress costs 0, Order.billingAddress costs 1.
  { file: "corpus-adversarial/queries/a23.graphql", predicted: 6, measured: 5 },
  // CashRoundingAdjustment.refundSet is money (0); the same name elsewhere is not.
  { file: "corpus-external/queries/Orders__GetOrderHeader.graphql", predicted: 37, measured: 36 },
];

function misses(schema?: GraphQLSchema) {
  return fixtures
    .map((fx) => {
      const estimates = estimateQuery(fx.query, { schema });
      // Every measured document holds one query, so a different count is a parsing bug.
      const predicted = estimates.length === 1 ? estimates[0]!.total : `${estimates.length} estimates`;
      return { file: fx.file, predicted, measured: fx.requestedQueryCost };
    })
    .filter((r) => r.predicted !== r.measured)
    .sort((a, b) => (a.file < b.file ? -1 : 1));
}

describe("regression: replay of already-seen measured queries (not held-out accuracy)", () => {
  // Without this, deleted fixtures would make the checks below pass on fewer queries.
  it("covers all 737 measured queries", () => {
    expect(fixtures).toHaveLength(737);
  });

  it("is exact on all 737 with the schema", () => {
    expect(misses(loadSchema("fixtures/schema.json"))).toEqual([]);
  });

  it("is exact on 734 of 737 without the schema, missing only the three known queries", () => {
    expect(misses()).toEqual(KNOWN_MISSES_WITHOUT_SCHEMA);
  });
});
