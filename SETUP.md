# Setup

How to reproduce the measurements: create a Shopify development store and a read-only app,
then measure, fit and score. Steps 1–6 set up the store; 7–10 are the measurement loop.

## 1. Get a Shopify developer account

Sign up for a free Shopify Partner / Dev Dashboard account at
<https://www.shopify.com/partners>. You'll work in the **Dev Dashboard**.

## 2. Create a development store, from the Dev Dashboard

Dev Dashboard → **Stores** → **Create store** → store type **Dev** → pick a name and a plan
→ **Create store**.

- The name becomes `your-name.myshopify.com` and **can't be changed**, so pick something
  plain like `yourname-qpc-practice`.
- **Create it from the Dev Dashboard, not from the Shopify admin.** The login flow this tool
  uses (the "client credentials grant") only works when the app and the store belong to the
  same organization, and Shopify's docs say a store made from the Shopify admin isn't in
  your organization.
- Docs: <https://shopify.dev/docs/apps/build/stores/development-stores>

## 3. Create the app and give it read-only scopes

Dev Dashboard → **Apps** → **Create app** → **Start from Dev Dashboard** → name it (for
example `query-price-check`) → **Create**.

Then open the app's **Versions** page and create a version:

- **Scopes:** only these read scopes:
  `read_products, read_orders, read_customers, read_inventory, read_locations`.
  Don't add any `write_` scope. The tool refuses to send mutations anyway, but read-only
  scopes mean even a bug couldn't change the store.
- **App URL:** the app has no web UI, so any placeholder such as `https://example.com` works.
- Click **Release**. An app needs at least one released version before you can install it.

Docs: <https://shopify.dev/docs/apps/build/dev-dashboard/create-apps-using-dev-dashboard>

## 4. Install the app on your dev store

In the app, click **Install app**, pick the dev store from step 2, then click **Install**.

## 5. Fill in `.env`

```bash
cp .env.example .env
```

Then edit `.env`:

| Setting | Value |
|---|---|
| `SHOP_DOMAIN` | `your-name.myshopify.com` (no `https://`) |
| `SHOP_CLIENT_ID` | the app's **Settings** page → Client ID |
| `SHOP_CLIENT_SECRET` | the app's **Settings** page → Client secret |
| `API_VERSION` | `2026-10` (the latest stable version on 2026-11-27; see <https://shopify.dev/docs/api/usage/versioning>) |
| `ALLOWED_SHOPS` | the same domain as `SHOP_DOMAIN` |

`.env` is git-ignored. Never commit it, paste it anywhere, or put the secret in a file
that isn't git-ignored. If the secret ever leaks, rotate it in the app's settings.

## 6. (Optional) Add sample data

Requested cost (the number this tool predicts) shouldn't depend on store data, but it's
nicer to have a few products, customers and orders. Shopify's `shopify store create dev`
CLI command has a `--demo-data` option, or you can add a handful by hand in the store admin.

## 7. Check the corpus against the real schema (no rate limit spent)

```bash
npm install
```

```bash
npm test
```

```bash
npm run measure -- --schema-only
```

This downloads the Admin API schema to `fixtures/schema.json` and lists any corpus query
that uses a field that doesn't exist. (When this was run on 2026-11-27, all 352 corpus
queries were valid.)

**If some queries are invalid, fix them BEFORE measuring anything:**

1. Fix the field names in `scripts/generate.ts` (catalogue) or `corpus/handwritten/`.
2. Run `npm run generate -- --force`, then `npm run split -- --force` (both refuse to overwrite a fixed corpus without `--force`).
3. Commit with a message like "Fix corpus fields against schema; re-split before any
   measuring". This is honest because nothing has been measured or tuned yet. Mention it
   in `RESULTS.md`.
4. Repeat `npm run measure -- --schema-only` until it reports 0 invalid.

If the first request fails with a "protected customer data" or "not approved to access the
Customer object" error, open the app's settings and request protected customer data
access for the customer fields. Development stores don't need a review for this.

## 8. Measure

```bash
npm run measure
```

The script sends each query once (452 in the corpus and fresh set; it waits when Shopify's rate limit
bucket runs low), and saves `fixtures/measured/<hash>.json` for each. It is resumable: if it
stops, run it again. Queries Shopify rejects are logged in `fixtures/measured/_dropped.json`.
Commit the fixtures afterwards. They hold only query text and costs, never store data or
tokens. (Check with `git diff --cached` before committing.)

**First thing to check:** open one fixture and confirm `fields` isn't empty. If it is
empty, Shopify ignored the `Shopify-GraphQL-Cost-Debug: 1` header (see `src/shopify.ts`).
The totals are still useful, but field-by-field fitting won't work.

## 9. Fit the rules on the training set only

```bash
npm run compare -- --set train
```

This shows how often the totals match exactly, and lists field mismatches grouped by pattern
(for example "total differs: connection inside a connection" or "defined cost differs
(manual cost?)"). Then, one rule at a time:

1. Change the rule in `src/rules.ts` and update its comment to cite the fixture hashes that
   show it.
2. Add or update a unit test in `tests/rules.test.ts`.
3. Add a line to `docs/pricing-notes.md`: what you saw, which fixtures, and the rule you chose.
4. Run `npm test`, then commit.

On a new API version, check the `[MEASURED]` rules first (connection base cost and the
page-size multiplier), then the manual-cost tables. The only rules still marked
`[HYPOTHESIS]` are `MAX_PAGE_SIZE` and using the larger of `first`/`last` when both are given.
Stop when the training score stops improving. Don't add one rule per query.

## 10. Score the holdout set ONCE

```bash
npm run accuracy
```

Copy its output into `RESULTS.md`, then update the README's "Accuracy" section with the
real number. `accuracy` refuses to score a set twice unless you pass
`--rescore`. If you change a rule after scoring, say so in `RESULTS.md`. For a new held-out
number, generate a fresh set (`npm run generate:fresh -- --force` after changing its
`SEED`), commit it, measure it, then run `npm run accuracy -- --set fresh` once.
