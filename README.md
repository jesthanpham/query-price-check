# query-price-check (`qpc`)

Predicts what a **Shopify Admin GraphQL query will cost** against your rate limit
*before* you send it, shows which fields cost the most, and fails a CI check when a query
goes over a budget you set.

> **Accuracy:** on 59 held-out queries the rules were never tuned on, `qpc` predicted
> Shopify's exact cost for all 59 (Admin API 2026-10). The holdout only reuses fields and
> page sizes that also appear in training; see [RESULTS.md](RESULTS.md) for the caveats.

## Why

Shopify's Admin GraphQL API rate-limits apps by **query cost** in points, not by request
count. Shopify works out each query's cost before running it, but you only see the number
in the response (`extensions.cost.requestedQueryCost`). Shopify's docs say the best way to
learn a query's true cost is to run it. A search on 2026-11-16 found no maintained tool that
predicts the cost offline.

That means you find out a query is too expensive after it ships. `qpc` estimates the cost
from the `.graphql` file alone, with no network and no API key, so it can run in CI.

## Install

Needs Node 24+.

```bash
git clone <this repo> && cd query-price-check
npm install
npm test
```

## Usage

### Estimate

```bash
npm run qpc -- estimate examples/queries/products-with-variants.graphql
```

```
examples/queries/products-with-variants.graphql (ProductsWithVariants): 30 points
  most expensive fields (inside a connection, the cost of one item):
     30  products
      7  products.edges.node
      7  products.edges
      5  products.edges.node.variants
      1  products.edges.node.featuredImage
```

Takes files, folders, or globs (`"src/**/*.graphql"`). Add `--json` for machine-readable
output, with the full per-field breakdown in the same shape as Shopify's own debug output.

### Check (for CI)

```bash
npm run qpc -- check examples/queries --max 50
```

```
FAIL examples/queries/orders-with-line-items.graphql (RecentOrders): 56 points, over budget of 50
FAIL examples/queries/too-expensive.graphql (EverythingEverywhere): 1729 points, over Shopify's hard limit of 1000; Shopify will reject it
4 queries checked, 2 over budget (max 50).
```

Exit codes: `0` all within budget, `1` something is over budget or over Shopify's hard
1,000-point limit, `2` usage or parse error. `--max` defaults to 1,000.

### In GitHub Actions

See [`examples/github-actions/query-cost.yml`](examples/github-actions/query-cost.yml): it
runs `qpc check` on every pull request that touches a `.graphql` file.

## How the estimate works

1. **Parse** the query with the official `graphql` package and flatten fragments, aliases,
   variables and `@skip`/`@include` into a plain tree ([src/parse.ts](src/parse.ts)).
2. **Classify** each field as scalar, object, or connection from the query's shape alone,
   with no schema needed ([src/classify.ts](src/classify.ts)).
3. **Price** it with the rules in [src/rules.ts](src/rules.ts). Every rule there cites its
   evidence: a Shopify docs quote, or the measured fixtures it was learned from.
4. **Report** a total plus a per-field breakdown ([src/estimate.ts](src/estimate.ts)), shaped
   like Shopify's `Shopify-GraphQL-Cost-Debug` output so the two can be compared path by path.

The rules were learned by measuring 297 queries on a practice store with Shopify's per-field
cost breakdown. The queries were split 80/20 into train/holdout *before* measuring, the rules
were tuned on train only, and the holdout was scored once. The biggest finding is that page
size isn't a straight multiplier: one item's cost is multiplied by `max(1, floor(2 ln(size)))`,
so `first: 250` costs about 11 items, not 250. The full method is in
[docs/how-the-pricing-works.md](docs/how-the-pricing-works.md).

## Accuracy

| | Exact match | Mean abs. error |
|---|---|---|
| Training (238 queries, rules tuned here) | 238/238 (100%) | 0 |
| **Holdout (59 queries, scored once)** | **59/59 (100%)** | 0 |

Measured 2026-11-27 on Admin API 2026-10. The holdout reuses fields and page sizes seen in
training, so it shows the rules handle new *combinations* correctly, not unmeasured fields.
Details and caveats are in [RESULTS.md](RESULTS.md).

## Limitations

- **Queries only.** Mutations and subscriptions are refused, never priced or sent.
- **Admin API only.** Not the Storefront API or Functions.
- **`.graphql` files only.** It doesn't find queries embedded in JS/TS source.
- **Results are per API version.** Shopify can change costs between versions; measurements
  record the version they came from.
- **No schema by default.** Field kinds are guessed from the query's shape. Manual costs (for
  example, money fields cost 0) are looked up by field name, so they only cover fields that
  were measured; an unmeasured money or address field is priced at the default 1.
- **`last` is untested:** Shopify 2026-10 rejects `last` without `before`.
- **Variables:** page sizes use declared defaults; an unknown page size is assumed to be 250
  (the worst case) with a warning.
- It predicts `requestedQueryCost` (what Shopify reserves before running the query), not
  `actualQueryCost` (which depends on how much data comes back).

## Project layout

| Path | What it is |
|---|---|
| `src/parse.ts`, `classify.ts`, `rules.ts`, `estimate.ts` | The offline estimator |
| `src/cli.ts` | `qpc estimate` / `qpc check` |
| `src/shopify.ts` | The only code that touches the network (used only for measuring) |
| `src/corpus.ts`, `src/compare.ts` | Corpus hashing, train/holdout split, scoring |
| `scripts/` | `generate`, `split`, `measure`, `compare`, `accuracy` |
| `corpus/` | The query corpus and `split.json` |
| `fixtures/` | Saved responses for tests, and measured costs once they exist |
| `docs/` | Write-up and lab notebook |

## Measuring it yourself

See [SETUP.md](SETUP.md) for setting up a development store and a read-only app.
The measuring code only ever talks to the store named in `.env`, refuses any store not
listed in `ALLOWED_SHOPS`, refuses mutations, and never saves tokens or store data.
