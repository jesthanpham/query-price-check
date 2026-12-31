# query-price-check (`qpc`)

Predicts what a Shopify Admin GraphQL query will cost against your rate limit before you send it, shows which fields
cost the most, and fails a CI check when a query goes over a budget you set. It reads `.graphql` files and queries
written inline in JS/TS (`#graphql` or `gql` template strings, as in Shopify's app template).

Accuracy on Admin API 2026-10: on 82 production query files from Microsoft's open-source Shopify connector (61 distinct
queries), `qpc` predicted Shopify's exact cost for 82/82 with `--schema` and 79/82 without it. Across six held-out sets
(fresh, adversarial, external, last, args and scopes: 361 queries, each committed before measuring and scored once) it
was exact on 353/361 (98%) with `--schema` and 342/361 (95%) without. Most of those queries use fields
whose cost had already been measured. On fields never measured before, it was exact on 81/88 (92%) with `--schema` and
76/88 (86%) without. See [Accuracy](#accuracy) and
[RESULTS.md](RESULTS.md).

## Try it

Needs Node 24+. No clone, no API key, no network calls to Shopify. The tool is a small package attached to the
[v0.3.0 release](https://github.com/jesthanpham/query-price-check/releases/tag/v0.3.0).

Price a query by putting your own Admin API query between the single quotes:

```bash
QPC=https://github.com/jesthanpham/query-price-check/releases/download/v0.3.0/query-price-check-0.3.0.tgz

npx --yes $QPC estimate --query '{ products(first: 50) { nodes { title variants(first: 10) { nodes { price } } } } }'
```

```
--query: 51 points
  most expensive fields (inside a connection, the cost of one item):
     51  products
      7  products.nodes
      6  products.nodes.variants
      1  products.nodes.variants.nodes
```

Try changing `first: 50` to `first: 250`, or add a field, and run it again.

Check it against a budget, the way CI would. It exits with code 1 when the query is over:

```bash
npx --yes $QPC check --max 50 --query '{ products(first: 50) { nodes { title variants(first: 10) { nodes { price } } } } }'
```

```
FAIL --query: 51 points, over budget of 50
1 query checked, 1 over budget (max 50).
```

For longer queries, save one to a file and pass the file (`npx --yes $QPC estimate my-query.graphql`), or pipe it in
with `-` (on macOS, copy a query and run `pbpaste | npx --yes $QPC estimate -`). A folder is searched for
`.graphql`/`.gql` files and inline queries in JS/TS, skipping `node_modules` and build output:

```bash
npx --yes $QPC check app --max 300
```

Flags, output formats, exit codes and the GitHub Action are in [docs/usage.md](docs/usage.md).

## Why

Shopify's Admin GraphQL API rate-limits apps by query cost in points, not by request count. Shopify works out each
query's cost before running it, but you only see the number in the response (`extensions.cost.requestedQueryCost`).
Shopify's docs say the best way to learn a query's true cost is to run it. A search on 2026-11-16 found no maintained
tool that predicts the cost offline.

So you find out a query is too expensive after it ships. `qpc` estimates the cost from the `.graphql` file alone, with
no network and no API key, so it can run in CI.

## In CI

This repository is also a GitHub Action. It runs the bundled `bin/qpc.mjs`, so there is nothing to install:

```yaml
- uses: actions/checkout@v4
- uses: jesthanpham/query-price-check@main   # or a commit SHA
  with:
    paths: app
    max: 300
```

Failures show up as annotations on the pull request and fail the job. Inputs, pinning and the plain `npx` version are
in [docs/usage.md](docs/usage.md#github-actions).

## Develop

Needs Node 24+.

```bash
git clone https://github.com/jesthanpham/query-price-check && cd query-price-check
npm install
npm test
```

`npm run test:coverage` is what CI runs: the same tests, failing if coverage of `src/` drops below the floor in
`vitest.config.ts`. `npm run bench` prints the [timings](#speed) for your machine.

Inside a clone, `npm run --silent qpc -- <args>` runs the TypeScript source. The release package runs `bin/qpc.mjs`, a
single-file build of the same CLI. Rebuild it with `npm run build` after changing `src/` (CI fails if it is out of
date), and `npm pack` builds the release package.

## How the estimate works

```mermaid
flowchart TD
  subgraph offline["qpc: offline, no API key"]
    sources["Sources<br/>.graphql files, inline JS/TS, --query, stdin"] --> parse["Parse<br/>flatten fragments and variables"]
    parse --> classify["Classify<br/>scalar, object or connection"]
    schema["schema.json<br/>(optional, --schema)"] -.-> classify
    classify --> rules["Rules<br/>price each field"]
    rules --> estimate["qpc estimate<br/>total and breakdown"]
    rules --> check["qpc check<br/>exit 1 if over budget"]
  end
  subgraph measuring["Measuring: development only, needs a dev store"]
    corpus["Query corpora"] --> shopify["Shopify Admin API"]
    shopify --> fixtures["fixtures/measured<br/>real costs"]
  end
  fixtures -. "rules written from these" .-> rules
```

1. Parse the query with the official `graphql` package and flatten fragments, aliases, variables and `@skip`/`@include`
   into a plain tree ([src/parse.ts](src/parse.ts)).
2. Classify each field as scalar, object, or connection, either from the query's shape alone (a connection selects
   `edges`, `nodes` or `pageInfo`) or exactly from the schema with `--schema`
   ([src/classify.ts](src/classify.ts), [src/schema.ts](src/schema.ts)).
3. Price it with the rules in [src/rules.ts](src/rules.ts). Each rule cites its evidence, either a Shopify docs quote
   or the measured fixtures it was learned from.
4. Report a total plus a per-field breakdown ([src/estimate.ts](src/estimate.ts)), shaped like Shopify's
   `Shopify-GraphQL-Cost-Debug` output so the two can be compared path by path.

The rules were learned by measuring queries on a practice store with Shopify's per-field cost breakdown: 297 in the
original corpus (split 80/20 into train/holdout before measuring), then 440 more in later held-out sets. Each held-out
score was taken once, before any rule was changed because of that set. Costs it missed were then added to the rules.

The main finding is that page size isn't a straight multiplier. One item's cost is multiplied by
`max(1, floor(2 ln(size)))`, so `first: 250` costs about 11 items, not 250. That formula also predicted every new page
size in the fresh holdout. The full method is in [docs/how-the-pricing-works.md](docs/how-the-pricing-works.md).

## Speed

Measured with `npm run bench` on 2026-12-18: Apple M4 (10 cores, 16 GB), macOS 26.5.2, Node v24.19.0, on the source
shortly before v0.2.3. The machine was busy with other work (load average about 32), so treat these as rough.

| | Median | p95 |
|---|---|---|
| Estimate one query, without the schema | 8.8 µs | 23.1 µs |
| Estimate one query, with the schema already loaded | 10.1 µs | 26.0 µs |
| Load `fixtures/schema.json` | 35.6 ms | 45.4 ms |
| `qpc estimate` on one file, whole process | 31.6 ms | 33.8 ms |
| The same with `--schema` | 82.1 ms | 92.5 ms |
| Node starting and doing nothing, for comparison | 22.3 ms | 27.4 ms |

The first two rows time `estimateQuery` (parse, classify, price) on each of the 737 measured queries, 50 times each
after 10 warm-up rounds. The others are 30 runs each. The process rows run `bin/qpc.mjs` directly, without `npx`. Speed
is not checked in CI.

## Accuracy

| Set (each held-out set scored once) | Schema-free | `--schema` |
|---|---|---|
| Training: 238 queries, rules tuned here | 238/238 | 238/238 |
| Holdout 1: 59 queries, same fields as training | 59/59 | n/a (built later) |
| Fresh holdout: 88 queries, unseen fields and page sizes | 76/88 (86%), MAE 2.1 | 81/88 (92%), MAE 1.5 |
| Fresh2 holdout: 100 queries, new page sizes, fields from the sweep | 100/100, MAE 0 | 100/100, MAE 0 |
| Adversarial: 30 handwritten queries aimed at blind spots | 26/30 (87%) | 29/30 (97%) |
| External: 82 real queries from Microsoft's Shopify connector | 79/82 (96%) | 82/82 (100%) |
| Last: 31 queries paged with `last: N, before:` | 31/31 | 31/31 |
| Args: 94 queries using fields that need arguments | 94/94 | 94/94 |
| Scopes: 36 queries on roots opened by 14 extra read scopes | 36/36 | 36/36 |

Measured 2026-11-27 on Admin API 2026-10. Every held-out set was generated (or written) and committed before any of its
queries were measured. MAE is mean absolute error in points.

Every fresh-holdout miss was a field with a manual cost Shopify sets (e.g. `productComponentsCount` costs 10). To find
more of them, a field sweep (`npm run sweep`) measured the own cost of 1,509 fields, and the non-default ones went into
`src/rules.ts`. Fresh2 was generated after that and scored once. Its 100% means the combining rules are exact once each
field's cost is known. Later sweeps, with 14 more read scopes, took the total to 5,563 fields on 866 types. Fields the
app can't read (they need other scopes) are unmeasured and can still surprise it.

The external set started as 115 query files. The other 33 couldn't be measured, because they need scopes this app
doesn't have (payments, returns, publications, markets, ...) or use an ID format the import script doesn't produce. So
82/82 says nothing about those 33.

The external set counts files. 21 of its 82 are the next-page version of another file and become the same query once
the cursor is removed. Counting each query once, it scored 61/61 with `--schema` and 59/61 without.

Details, caveats and confidence intervals are in [RESULTS.md](RESULTS.md).

`npm test` also replays all 737 distinct measured queries and compares each total with the cost Shopify returned:
737/737 exact with the schema, 734/737 without. The three misses are listed by name in
[tests/measured-regression.test.ts](tests/measured-regression.test.ts), and any other difference fails CI. This is not
an accuracy figure. The rules have since been updated using some of these queries, so it only shows that a change
didn't break prices already known. The held-out scores are in the table above.

## Limitations

- Queries only. Mutations and subscriptions are skipped and listed, never priced or sent.
- Admin API only, not the Storefront API or Functions.
- Inline queries are found by convention. In JS/TS only the strings listed in
  [docs/usage.md](docs/usage.md#what-it-reads) are priced; others that look like queries get a warning. Queries built
  with string concatenation are never priced, and may not be noticed if no piece starts like a query.
- Results are per API version. Shopify can change costs between versions, and measurements record the version they
  came from.
- Manual costs must be measured. Shopify sets some per-field costs (0 for money, 10 for `productComponentsCount`, ...).
  A field like that which was never measured is priced by the defaults. Without `--schema` this mostly over-estimates
  (an unmeasured money field costs 1 instead of 0). One-off costs like the 10 can be under-estimated in either mode.
  `qpc` warns about the 102 fields its sweep tried and couldn't read (like `blogsCount`; without `--schema`, only those
  at the top of a query), but not about fields the sweep never reached.
- Without `--schema`, interface fragments are guessed. Fragments on an interface and on a type that implements it are
  priced as alternatives (too low) with a warning.
- `last` without `before` is untested, because Shopify 2026-10 rejects it.
- Variables, `@skip`/`@include` and interface fragments were only lightly tested against Shopify: four probe queries
  (`fixtures/probes.json`) and a few corpus queries.
- It predicts `requestedQueryCost` (what Shopify reserves before running the query), not `actualQueryCost` (which
  depends on how much data comes back).

## Project layout

- `src/parse.ts`, `classify.ts`, `rules.ts`, `estimate.ts`: the offline estimator. `schema.ts` adds the optional
  `--schema` lookups, `fragments.ts` decides which file's fragment a query uses, `sources.ts` finds queries in
  `.graphql`/`.gql` files and inline in JS/TS, `nesting.ts` enforces the 100-level nesting limit, `unmeasured.ts` lists fields whose cost couldn't be measured, and `github.ts`
  writes `--format github` output.
- `src/cli.ts`: `qpc estimate` and `qpc check`.
- `action.yml`: the composite GitHub Action. `bin/qpc.mjs` is the single-file build of the CLI and the only code in the
  release package (`npm run build`).
- `src/shopify.ts` is the only code that touches the network, and it is used only for measuring. `src/corpus.ts` and
  `src/compare.ts` handle corpus hashing, the train/holdout split and scoring.
- `scripts/`: generating, splitting, measuring and scoring the corpora, the field sweep, and `bench.ts`.
- `corpus/` is the original query corpus and its `split.json`. `corpus-*/` are the later held-out sets, one folder per
  set in the [Accuracy](#accuracy) table.
- `tests/`: unit tests and the replay of every measured query. `fixtures/`: measured costs, the 2026-10 schema, probe
  results, test responses. `docs/`: usage, the write-up and the lab notebook.

## Measuring it yourself

[SETUP.md](SETUP.md) covers setting up a development store and a read-only app. The measuring code only talks to the
store named in `.env`, refuses any store not listed in `ALLOWED_SHOPS`, refuses mutations, and never saves tokens or
store data.

## License

[MIT](LICENSE). Code and queries from other projects are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
