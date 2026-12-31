# Usage

In these examples `qpc` stands for `npx --yes $QPC` (see [Try it](../README.md#try-it)), or
`npm run --silent qpc --` inside a clone. The `examples/` files are in this repo.

## What it reads

- A query you type or pipe in: `qpc estimate --query '{ shop { name } }'` (or `-q`, repeatable),
  or `qpc estimate -` to read standard input. They can use fragments from files passed in the
  same command.
- Files, folders and globs: `qpc check app`, `qpc check "app/**/*.{graphql,ts,tsx}"`. Folders
  are searched recursively, skipping `node_modules`, `build`, `dist`, `coverage` and
  dot-folders. A path or glob that matches nothing is an error, so a typo can't skip files.
- `.graphql` and `.gql` files.
- Queries inline in JS/TS (`.ts .tsx .js .jsx .mjs .cjs .mts .cts`): template strings that
  start with the `#graphql` marker, are tagged `gql`/`graphql`, or follow a `/* GraphQL */`
  comment, and any string passed straight to a `graphql(...)` call. Results point at
  `file:line`.
- `${...}` in an inline query: its value can't be seen. Outside all braces and parentheses it's
  fine, because that's where fragment definitions go, and the fragment's own template string is
  read too. Inside a quoted string (`id: "gid://shopify/Product/${id}"`) it's fine too, since
  that text doesn't change the cost. Anywhere else (`nodes { id ${FIELDS} }`, `first: ${n}`),
  including inside a fragment the query uses, the query is incomplete. `check` lists it as
  `UNCHECKED` with its `file:line` and the reason, and exits 2. `estimate` prices what it can
  read and warns that the price may be too low, or skips the query with a note if the rest
  doesn't parse. Use a GraphQL variable (`first: $n`) instead, and it can be checked.
- Other strings that look like queries get a `WARN` with their `file:line`, and `check` counts
  them as not checked (`unchecked` in `--json`). They aren't priced, because they may be for
  another API, and they don't change the exit code.
- Fragments can be defined in one file and used in another. If files define different
  fragments with the same name, the nearest one is used: same document, then same file. If only
  other files define it and they differ, it's an error.
- Mutations and subscriptions are skipped and listed, never priced or sent. `check` says how
  many it skipped.

## Estimate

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

Add `--json` for machine-readable output, with the full per-field breakdown in the same shape
as Shopify's own debug output.

## More accurate: `--schema`

```bash
curl -fsSLO https://raw.githubusercontent.com/jesthanpham/query-price-check/v0.2.3/fixtures/schema.json
qpc estimate app --schema schema.json
```

`schema.json` is the Admin API 2026-10 introspection (6.6 MB). Any Admin API introspection
result works (`{ "data": { "__schema": ... } }` or `{ "__schema": ... }`), so you can use one
for the API version your app targets. With the schema, `qpc` knows each field's real type
instead of guessing from the query's shape. It then prices whole types (every money value is
free), handles interface fragments exactly, and is more accurate on fields that were never
measured (92% vs 86% on the fresh holdout).

It also reports what Shopify would reject (exit code 2): fields, arguments and types that
don't exist (a typo like `prodcts`), argument values of the wrong type (like `sortKey: PRICE`,
which isn't a product sort key), and missing required arguments.

## Check, for CI

```bash
qpc check examples/queries --max 50
```

```
FAIL examples/queries/orders-with-line-items.graphql (RecentOrders): 56 points, over budget of 50
FAIL examples/queries/too-expensive.graphql (EverythingEverywhere): 1729 points, over Shopify's hard limit of 1000; Shopify will reject it
4 queries checked, 2 over budget (max 50).
```

Exit codes: `0` all within budget, `1` something is over budget or over Shopify's hard
1,000-point limit, `2` a query couldn't be checked because of a `${...}` (see
[What it reads](#what-it-reads)), or a usage or input error (a path or glob that matches nothing, files with
no queries at all, a syntax error, a query nested more than 100 levels deep (counting
fragments), fragments that expand to more than 50,000 fields, or anything the `--schema` check
says Shopify would reject). `2` wins if both apply. `--max` defaults to 1,000.

`check` is deliberately pessimistic about variables: it ignores declared defaults, so a
variable page size counts as 250 and `@include`/`@skip` on a variable counts as included.
Failures print the warnings that explain such guesses. Passing queries print a `WARN`, without
changing the exit code, for what Shopify will likely reject and for fields whose cost was never
measured, since those may cost more than predicted.

## JSON and GitHub annotations

`--json` prints one document. Besides `budget`, `checked`, `failures`, `skipped`, `warnings`
and `unchecked`, each failure and warning has `file`, `line` (where the query starts) and
`operation` (`null` for an anonymous query). `errors` lists anything that stopped a file from
being checked (a syntax error, a `--schema` error, a missing file) as `{ file, line, message }`,
so `"checked": 0, "failures": []` with exit code 2 always has its reason there. A failure's
`query` key still holds the `file (operation)` label it always did. `line` is `null` when it
isn't known; for a query inside a JS/TS file it is the line in that file, which is approximate
if a `${...}` placeholder before the query spans several lines.

`uncheckedQueries` lists queries that couldn't be checked because of a `${...}`, as
`{ query, reason, file, line, operation }`. `unchecked` is only for strings that look like
queries, which don't fail the check.

`--format github` prints [workflow commands](https://docs.github.com/en/actions/reference/workflow-commands-for-github-actions)
instead, which GitHub shows as annotations on the pull request:

```
::error file=app/queries/orders.graphql,line=2,title=Query over budget::RecentOrders: 56 points, over budget of 50
```

Each failure and each query that couldn't be checked is an `::error`, each query Shopify will likely reject (but that is within budget),
each query using a field whose cost was never measured, and each possible query that isn't marked is a `::warning`, and each error above is an
`::error`. The summary line follows on standard output, and the `FAIL`/`WARN` lines on
standard error are not printed, since the annotations carry them. `file` is the path as you
passed it, so run `qpc` from the repository root. Exit codes don't change. `--format github`
can't be combined with `--json` (that is a usage error, exit 2), and applies to `check` only.
`--format human` is the default.

## GitHub Actions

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
as environment variables, never inside the shell script, so a value such as a branch-derived
path cannot run as a command.

`@main` follows the latest commit, and a full commit SHA stays fixed. Use a release tag (`@v…`)
only if that release contains `action.yml`; v0.2.3 and earlier don't. The action is exercised
in this repository's CI with `uses: ./` ([`ci.yml`](../.github/workflows/ci.yml)).

Without the action, one step with `npx` does the same job. The URL pins a release, so it keeps
working whatever happens to `main`:

```yaml
- run: npx --yes https://github.com/jesthanpham/query-price-check/releases/download/v0.2.3/query-price-check-0.2.3.tgz check app --max 300
```

The full workflows are in [`examples/github-actions/`](../examples/github-actions/):
[`query-cost-action.yml`](../examples/github-actions/query-cost-action.yml) uses the action and
[`query-cost.yml`](../examples/github-actions/query-cost.yml) uses `npx`. Both run `qpc check`
on every pull request.
