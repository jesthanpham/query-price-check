# query-price-check (`qpc`)

Predicts what a **Shopify Admin GraphQL query will cost** against your rate limit
*before* you send it, shows which fields cost the most, and fails a CI check when a query
goes over a budget you set. It reads `.graphql` files and queries written inline in JS/TS
(`#graphql` or `gql` template strings, as in Shopify's app template).

> **Accuracy (Admin API 2026-10):** on 82 production query files from Microsoft's
> open-source Shopify connector (61 distinct queries), `qpc` predicted Shopify's exact cost for
> **82/82** with `--schema` and **79/82** without it. Across six held-out sets (fresh, adversarial, external,
> last, args and scopes: 361 queries, each committed before measuring and scored once) it was exact on **353/361 (98%)** with `--schema` and
> **342/361 (95%)** without. See [Accuracy](#accuracy) and [RESULTS.md](RESULTS.md).

## Try it in 30 seconds

Needs Node 24+. No clone, no API key, no network calls to Shopify. The tool is a small
package attached to the [v0.2.3 release](https://github.com/jesthanpham/query-price-check/releases/tag/v0.2.3).

**1. Price any query.** Put your own Admin API query between the single quotes:

```bash
QPC=https://github.com/jesthanpham/query-price-check/releases/download/v0.2.3/query-price-check-0.2.3.tgz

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

**2. Check it against a budget**, the way CI would. It exits with code 1 when the query is over:

```bash
npx --yes $QPC check --max 50 --query '{ products(first: 50) { nodes { title variants(first: 10) { nodes { price } } } } }'
```

```
FAIL --query: 51 points, over budget of 50
1 query checked, 1 over budget (max 50).
```

**3. Longer queries:** save one to a file and pass the file (`npx --yes $QPC estimate my-query.graphql`),
or pipe it in with `-` (on macOS, copy a query and run `pbpaste | npx --yes $QPC estimate -`).

**4. Your whole app.** A folder is searched for `.graphql`/`.gql` files and inline queries
in JS/TS, skipping `node_modules` and build output:

```bash
npx --yes $QPC check app --max 300
```

## Why

Shopify's Admin GraphQL API rate-limits apps by **query cost** in points, not by request
count. Shopify works out each query's cost before running it, but you only see the number
in the response (`extensions.cost.requestedQueryCost`). Shopify's docs say the best way to
learn a query's true cost is to run it. A search on 2026-11-16 found no maintained tool that
predicts the cost offline.

That means you find out a query is too expensive after it ships. `qpc` estimates the cost
from the `.graphql` file alone, with no network and no API key, so it can run in CI.

## Develop

Needs Node 24+.

```bash
git clone https://github.com/jesthanpham/query-price-check && cd query-price-check
npm install
npm test
```

`npm run test:coverage` is what CI runs: the same tests, failing if coverage of `src/` drops
below the floor in `vitest.config.ts`. `npm run bench` prints the [timings](#speed) for your machine.

Inside a clone, `npm run --silent qpc -- <args>` runs the TypeScript source. The release package runs
`bin/qpc.mjs`, a single-file build of the same CLI; rebuild it with `npm run build` after
changing `src/` (CI fails if it is out of date), and `npm pack` builds the release package.

## Usage

In these examples `qpc` stands for `npx --yes $QPC` (see [Try it](#try-it-in-30-seconds)), or
`npm run --silent qpc --` inside a clone. The `examples/` files are in this repo.

### What it reads

- **A query you type or pipe in**: `qpc estimate --query '{ shop { name } }'` (or `-q`,
  repeatable), or `qpc estimate -` to read standard input. They can use fragments from files
  passed in the same command.
- **Files, folders and globs**: `qpc check app`, `qpc check "app/**/*.{graphql,ts,tsx}"`.
  Folders are searched recursively, skipping `node_modules`, `build`, `dist`, `coverage` and
  dot-folders. A path or glob that matches nothing is an error, so a typo can't skip files.
- **`.graphql` and `.gql` files.**
- **Queries inline in JS/TS** (`.ts .tsx .js .jsx .mjs .cjs .mts .cts`): template strings that
  start with the `#graphql` marker, are tagged `gql`/`graphql`, or follow a `/* GraphQL */`
  comment, and any string passed straight to a `graphql(...)` call. Results point at `file:line`. `${...}` placeholders are dropped, which is right for interpolated fragments
  (the fragment's own template string is read too). A query that only makes sense with a
  `${...}` value, like `first: ${n}`, is skipped with a note.
- **Other strings that look like queries** get a `WARN` with their `file:line`, and `check` counts
  them as not checked (`unchecked` in `--json`). They aren't priced, because they may be for
  another API, and they don't change the exit code.
- **Fragments** can be defined in one file and used in another. If files define different
  fragments with the same name, the nearest one is used: same document, then same file. If only
  other files define it and they differ, it's an error.
- **Mutations and subscriptions are skipped and listed**, never priced or sent; `check` says
  how many it skipped.

### Estimate

```bash
qpc estimate examples/queries/products-with-variants.graphql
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

Takes files, folders, or globs (`"src/**/*.graphql"`). Fragments defined in one file can be
used in another. Add `--json` for machine-readable output, with the full per-field breakdown
in the same shape as Shopify's own debug output.

### More accurate: `--schema`

```bash
curl -fsSLO https://raw.githubusercontent.com/jesthanpham/query-price-check/v0.2.3/fixtures/schema.json
qpc estimate app --schema schema.json
```

`schema.json` is the Admin API 2026-10 introspection (6.6 MB). Any Admin API introspection
result works (`{ "data": { "__schema": ... } }` or `{ "__schema": ... }`), so you can use one
for the API version your app targets. With the schema,
`qpc` knows each field's real type instead of guessing from the query's shape. It then
prices whole types (every money value is free), handles interface fragments exactly, and is
more accurate on fields that were never measured (92% vs 86% on the fresh holdout).
It also reports what Shopify would reject (exit code 2): fields, arguments and types that
don't exist (a typo like `prodcts`), argument values of the wrong type (like `sortKey: PRICE`,
which isn't a product sort key), and missing required arguments.

### Check (for CI)

```bash
qpc check examples/queries --max 50
```

```
FAIL examples/queries/orders-with-line-items.graphql (RecentOrders): 56 points, over budget of 50
FAIL examples/queries/too-expensive.graphql (EverythingEverywhere): 1729 points, over Shopify's hard limit of 1000; Shopify will reject it
4 queries checked, 2 over budget (max 50).
```

Exit codes: `0` all within budget, `1` something is over budget or over Shopify's hard
1,000-point limit, `2` usage or input error (a path or glob that matches nothing, files with
no queries at all, a syntax error, a query nested more than 100 levels deep (counting fragments), or
anything the `--schema` check says Shopify would reject). `--max` defaults to 1,000.

`check` is deliberately pessimistic about variables: it ignores declared defaults, so a
variable page size counts as 250 and `@include`/`@skip` on a variable counts as included.
Failures print the warnings that explain such guesses.

### Output for CI

`--json` prints one document. Besides `budget`, `checked`, `failures`, `skipped`, `warnings`
and `unchecked`, each failure and warning has `file`, `line` (where the query starts) and
`operation` (`null` for an anonymous query), and `errors` lists anything that stopped a file from
being checked (a syntax error, a `--schema` error, a missing file) as `{ file, line, message }`.
That way `"checked": 0, "failures": []` with exit code 2 is never the whole story: the reason is in
`errors`. A failure's `query` key still holds the `file (operation)` label it always did.
`line` is `null` when it isn't known; for a query inside a JS/TS file it is the line in that file,
which is approximate if a `${...}` placeholder before the query spans several lines.

`--format github` prints [workflow commands](https://docs.github.com/en/actions/reference/workflow-commands-for-github-actions)
instead, which GitHub shows as annotations on the pull request:

```
::error file=app/queries/orders.graphql,line=2,title=Query over budget::RecentOrders: 56 points, over budget of 50
```

Each failure is an `::error`, each query Shopify will likely reject (but that is within budget)
and each possible query that isn't marked is a `::warning`, and each error above is an `::error`.
The summary line follows on standard output, and the `FAIL`/`WARN` lines on standard error are
not printed, since the annotations carry them. `file` is the path as you passed it, so run `qpc`
from the repository root. Exit codes don't change. `--format github` can't be combined with
`--json` (that is a usage error, exit 2), and applies to `check` only. `--format human` is the default.

### In GitHub Actions

This repository is also a composite action. It runs the bundled `bin/qpc.mjs`, so there is
nothing to install:

```yaml
- uses: actions/checkout@v4
- uses: jesthanpham/query-price-check@main   # or a commit SHA, see below
  with:
    paths: app
    max: 300
```

| Input | Meaning |
|---|---|
| `paths` | Files, folders or globs, one per line (required) |
| `max` | The most points a query may cost; default is Shopify's 1,000 |
| `schema` | Path to an Admin API introspection JSON, for `--schema` |
| `format` | `github` (default, annotations) or `human` |

Failures show up as annotations on the pull request and fail the job. The inputs reach `qpc`
as environment variables, never inside the shell script, so a value such as a branch-derived path
cannot run as a command.

Pin what you trust: `@main` follows the latest commit, and a full commit SHA stays fixed. Use a
release tag (`@v…`) only if that release contains `action.yml`; v0.2.3 and earlier don't. The
action is exercised in this repository's CI with `uses: ./` ([`ci.yml`](.github/workflows/ci.yml)).

Without the action, one step with `npx` does the same job. The URL pins a release, so it keeps
working whatever happens to `main`:

```yaml
- run: npx --yes https://github.com/jesthanpham/query-price-check/releases/download/v0.2.3/query-price-check-0.2.3.tgz check app --max 300
```

The full workflows are in [`examples/github-actions/`](examples/github-actions/):
[`query-cost-action.yml`](examples/github-actions/query-cost-action.yml) uses the action and
[`query-cost.yml`](examples/github-actions/query-cost.yml) uses `npx`. Both run `qpc check` on
every pull request.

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

1. **Parse** the query with the official `graphql` package and flatten fragments, aliases,
   variables and `@skip`/`@include` into a plain tree ([src/parse.ts](src/parse.ts)).
2. **Classify** each field as scalar, object, or connection: from the query's shape alone
   (a connection selects `edges`, `nodes` or `pageInfo`), or exactly from the schema with
   `--schema` ([src/classify.ts](src/classify.ts), [src/schema.ts](src/schema.ts)).
3. **Price** it with the rules in [src/rules.ts](src/rules.ts). Every rule there cites its
   evidence: a Shopify docs quote, or the measured fixtures it was learned from.
4. **Report** a total plus a per-field breakdown ([src/estimate.ts](src/estimate.ts)), shaped
   like Shopify's `Shopify-GraphQL-Cost-Debug` output so the two can be compared path by path.

The rules were learned by measuring queries on a practice store with Shopify's per-field
cost breakdown: 297 in the original corpus (split 80/20 into train/holdout *before*
measuring), then 440 more in later held-out sets. Each held-out score was taken once, before
any rule was changed because of that set; costs it missed were then added to the rules. The biggest finding is that page size isn't a straight multiplier:
one item's cost is multiplied by `max(1, floor(2 ln(size)))`, so `first: 250` costs about 11
items, not 250. That formula also predicted every new page size in the fresh holdout. The
full method is in [docs/how-the-pricing-works.md](docs/how-the-pricing-works.md).

## Speed

Measured with `npm run bench` on 2026-12-18: Apple M4 (10 cores, 16 GB), macOS 26.5.2,
Node v24.19.0, on the source shortly before v0.2.3. The machine was busy with other
work (load average about 32), so treat these as rough.

| | Median | p95 |
|---|---|---|
| Estimate one query, without the schema | 8.8 µs | 23.1 µs |
| Estimate one query, with the schema already loaded | 10.1 µs | 26.0 µs |
| Load `fixtures/schema.json` | 35.6 ms | 45.4 ms |
| `qpc estimate` on one file, whole process | 31.6 ms | 33.8 ms |
| The same with `--schema` | 82.1 ms | 92.5 ms |
| Node starting and doing nothing, for comparison | 22.3 ms | 27.4 ms |

The first two rows time `estimateQuery` (parse, classify, price) on each of the 737 measured
queries, 50 times each after 10 warm-up rounds. The others are 30 runs each. The process rows
run `bin/qpc.mjs` directly, without `npx`. Speed is not checked in CI.

## Accuracy

| Set (each held-out set scored once) | Schema-free | `--schema` |
|---|---|---|
| Training: 238 queries, rules tuned here | 238/238 | 238/238 |
| Holdout 1: 59 queries, same fields as training | **59/59** | n/a (built later) |
| **Fresh holdout: 88 queries, unseen fields and page sizes** | **76/88 (86%)**, MAE 2.1 | **81/88 (92%)**, MAE 1.5 |
| **Fresh2 holdout: 100 queries, new page sizes, fields from the sweep** | **100/100**, MAE 0 | **100/100**, MAE 0 |
| Adversarial: 30 handwritten queries aimed at blind spots | 26/30 (87%) | 29/30 (97%) |
| **External: 82 real queries from Microsoft's Shopify connector** | **79/82 (96%)** | **82/82 (100%)** |
| Last: 31 queries paged with `last: N, before:` | 31/31 | 31/31 |
| Args: 94 queries using fields that need arguments | 94/94 | 94/94 |
| Scopes: 36 queries on roots opened by 14 extra read scopes | 36/36 | 36/36 |

Measured 2026-11-27 on Admin API 2026-10. Every fresh-holdout miss was a field with a manual
cost Shopify sets (e.g. `productComponentsCount` costs 10). To find more of them, a field sweep
(`npm run sweep`) measured the own cost of 1,509 fields, and the non-default ones went into
`src/rules.ts`. Fresh2 was generated after that and scored once. Its 100% means the combining
rules are exact once each field's cost is known. Later sweeps, with 14 more read scopes, took
the total to 5,563 fields on 866 types. Fields the app can't read (they need other scopes) are
unmeasured and can still surprise it.

The external set counts files. 21 of its 82 are the next-page version of another file and become
the same query once the cursor is removed. Counting each query once, it scored 61/61 with
`--schema` and 59/61 without.

Details, caveats and confidence intervals are in [RESULTS.md](RESULTS.md).

### Regression check

`npm test` replays all 737 distinct measured queries and compares each total with the cost
Shopify returned: 737/737 exact with the schema, 734/737 without. The three misses are listed by
name in [tests/measured-regression.test.ts](tests/measured-regression.test.ts), and any other
difference fails CI. **This is not an accuracy figure.** The rules have since been updated using
some of these queries, so it only shows that a change didn't break prices already known. The
held-out scores are in the table above.

## Limitations

- **Queries only.** Mutations and subscriptions are skipped and listed, never priced or sent.
- **Admin API only.** Not the Storefront API or Functions.
- **Inline queries are found by convention.** In JS/TS, only the strings listed under
  [What it reads](#what-it-reads) are priced; others that look like queries get a warning. Queries
  built with string concatenation are never priced, and may not be noticed if no piece starts like a query.
- **Results are per API version.** Shopify can change costs between versions; measurements
  record the version they came from.
- **Manual costs must be measured.** Shopify sets some per-field costs (0 for money, 10 for
  `productComponentsCount`, ...). A field like that which was never measured is priced by
  the defaults. Without `--schema` this mostly over-estimates (an unmeasured money field
  costs 1 instead of 0); one-off costs like the 10 can be under-estimated in either mode.
- **Without `--schema`, interface fragments are guessed.** Fragments on an interface and on a
  type that implements it are priced as alternatives (too low) with a warning.
- **`last` without `before` is untested:** Shopify 2026-10 rejects it.
- **Lightly tested against Shopify:** variables, `@skip`/`@include` and interface fragments
  were checked by four probe queries (`fixtures/probes.json`) and a few corpus queries.
- It predicts `requestedQueryCost` (what Shopify reserves before running the query), not
  `actualQueryCost` (which depends on how much data comes back).

## Project layout

| Path | What it is |
|---|---|
| `src/parse.ts`, `classify.ts`, `rules.ts`, `estimate.ts` | The offline estimator |
| `src/schema.ts` | Optional schema lookups for `--schema` |
| `src/cli.ts` | `qpc estimate` / `qpc check` |
| `src/fragments.ts` | Decides which file's fragment a query uses |
| `src/sources.ts` | Finds queries in `.graphql`/`.gql` files and inline in JS/TS |
| `src/nesting.ts` | The 100-level nesting limit, so a very deep query is an error and not a stack overflow |
| `src/github.ts` | `--format github`: workflow commands and their escaping |
| `action.yml` | The composite GitHub Action that runs `bin/qpc.mjs` |
| `bin/qpc.mjs` | Single-file build of the CLI, the only code in the release package (`npm run build`) |
| `src/shopify.ts` | The only code that touches the network (used only for measuring) |
| `src/corpus.ts`, `src/compare.ts` | Corpus hashing, train/holdout split, scoring |
| `scripts/` | Generating, splitting, measuring and scoring the corpora, the field sweep, and `bench.ts` |
| `corpus/` | The original query corpus and its `split.json` |
| `corpus-*/` | The later held-out sets, one folder per set in the [Accuracy](#accuracy) table |
| `tests/` | Unit tests, and the replay of every measured query |
| `fixtures/` | Measured costs, the 2026-10 schema, probe results, test responses |
| `docs/` | Write-up and lab notebook |

## Measuring it yourself

See [SETUP.md](SETUP.md) for setting up a development store and a read-only app.
The measuring code only ever talks to the store named in `.env`, refuses any store not
listed in `ALLOWED_SHOPS`, refuses mutations, and never saves tokens or store data.

## License

[MIT](LICENSE). Code and queries from other projects are listed in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
