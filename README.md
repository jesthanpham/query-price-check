# query-price-check (`qpc`)

Predicts what a **Shopify Admin GraphQL query will cost** against your rate limit
*before* you send it, shows which fields cost the most, and fails a CI check when a query
goes over a budget you set.

> **Status:** the tool works, but its pricing rules haven't been measured against Shopify
> yet. They are Shopify's documented defaults plus marked hypotheses, so **there is no
> accuracy number yet**. See [RESULTS.md](RESULTS.md).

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
examples/queries/products-with-variants.graphql (ProductsWithVariants): 92 points
  most expensive fields (inside a connection, the cost of one item):
     92  products
      9  products.edges.node
      9  products.edges
      7  products.edges.node.variants
      1  products.edges.node.featuredImage
```

Takes files, folders, or globs (`"src/**/*.graphql"`). Add `--json` for machine-readable
output, with the full per-field breakdown in the same shape as Shopify's own debug output.

### Check (for CI)

```bash
npm run qpc -- check examples/queries --max 300
```

```
FAIL examples/queries/orders-with-line-items.graphql (RecentOrders): 602 points, over budget of 300
FAIL examples/queries/too-expensive.graphql (EverythingEverywhere): 10302 points, over Shopify's hard limit of 1000; Shopify will reject it
4 queries checked, 2 over budget (max 300).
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
   evidence: a Shopify docs quote, or measured fixtures once those exist.
4. **Report** a total plus a per-field breakdown ([src/estimate.ts](src/estimate.ts)), shaped
   like Shopify's `Shopify-GraphQL-Cost-Debug` output so the two can be compared path by path.

The rules are being derived by measuring a fixed corpus of 352 queries (32 handwritten,
320 generated) on a practice store. They are split 80/20 into train/holdout *before*
measuring, tuned on train only, and scored once on holdout. The full method is in
[docs/how-the-pricing-works.md](docs/how-the-pricing-works.md).

## Accuracy

**Not measured yet.** This section will show the exact-match rate on held-out queries
once `npm run accuracy` has been run. See [RESULTS.md](RESULTS.md).

## Limitations

- **Queries only.** Mutations and subscriptions are refused, never priced or sent.
- **Admin API only.** Not the Storefront API or Functions.
- **`.graphql` files only.** It doesn't find queries embedded in JS/TS source.
- **Results are per API version.** Shopify can change costs between versions; measurements
  record the version they came from.
- **No schema by default.** Field kinds are guessed from the query's shape. Plain lists that
  take `first` (like `Product.options`) look like connections, and a field Shopify gives a
  manual cost is priced by default rules until it's added to the manual cost table.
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
