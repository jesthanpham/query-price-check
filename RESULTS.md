# Results

All numbers were measured on 2026-11-27 against Shopify Admin API **2026-10**, on the practice
store `benzdevstore.myshopify.com` (dev store, Basic plan). Every held-out set was scored
**once**. The commit and rules hash of each run are in `fixtures/holdout-score.json`.

## Headline

| Test | Schema-free (default) | Schema-aware (`--schema`) |
|---|---|---|
| Training set (238 queries, rules tuned here) | 238/238 | 238/238 |
| **Holdout 1** (59 queries; same fields and page sizes as training) | **59/59 (100%)**, MAE 0 | n/a (built later) |
| **Fresh holdout** (88 queries; new fields and new page sizes) | **76/88 (86.4%)**, MAE 2.07 | **81/88 (92.0%)**, MAE 1.48 |
| **Fresh2 holdout** (100 queries; new page sizes, after the field sweep) | **100/100 (100%)**, MAE 0 | **100/100 (100%)**, MAE 0 |
| *Fresh2 with the pre-sweep rules (`1d18427`), for comparison* | *81/100* | *92/100* |
| **Adversarial** (30 handwritten queries aimed at blind spots) | **26/30 (86.7%)**, MAE 1.23 | **29/30 (96.7%)**, MAE 0.90 |
| **External** (82 real queries from Microsoft's Shopify connector, written by other people) | **79/82 (96.3%)**, MAE 0.23 | **82/82 (100%)**, MAE 0 |
| **Last** (31 queries paged with `last: N, before:`) | **31/31 (100%)** | **31/31 (100%)** |
| **Args** (94 queries using fields that need arguments) | **94/94 (100%)** | **94/94 (100%)** |
| **Scopes** (36 queries on roots opened by 14 extra read scopes) | **36/36 (100%)** | **36/36 (100%)** |

What each number means:

- **Fresh (92% / 86%)** tests the rules on fields **nobody had measured**. It is still the
  honest number for "how well does it predict a field it has never seen".
- **Fresh2 (100% / 100%)** came after a **field sweep** measured the own cost of 1,509 fields
  (every field the app can read on 199 types; see below). Fresh2's queries were new, with 11
  new page sizes and costs up to 747, but every field in them had been swept. So it shows that
  **once each field's own cost is measured, the rules for combining them (connections, page
  sizes, nesting) made no mistakes on 100 new queries**. It doesn't show prediction of fields
  outside the sweep.
- The pre-sweep rules scored 81/100 and 92/100 on fresh2 (they had never seen it, so this is
  also held-out). Only the sweep's table entries changed between the two, so the sweep closed
  the whole gap.

MAE is mean absolute error in points. "Exact" means the prediction equals Shopify's
`requestedQueryCost`.

## The corpus and the splits

| | |
|---|---|
| Original corpus | 352 queries: 32 handwritten + 320 generated (`scripts/generate.ts`, seed 20261127) |
| Split | 286 train / 66 holdout, by SHA-256 of the normalized query text (seed `qpc-split-v1`), committed in `46ddb2c` **before any measuring** |
| Measured | 297: 238 train / 59 holdout |
| Dropped | 55 (48 train, 7 holdout). Shopify rejects `last` unless `before` is also given ("using last without before is not supported"). They were kept in the corpus as-is, not rewritten after measuring. |
| Fresh holdout | 100 queries from a schema-driven generator (`scripts/generate-fresh.ts`, seed 20261128), committed in `487b1dd` before measuring. Page sizes 4, 7, 8, 12, 30, 40, 60, 75, 120, 150, 200 (none in the original corpus), and every query has at least one field name the original corpus never used. |
| Fresh measured | 88 of 100. 10 needed `read_publications` (a scope the app doesn't have), 1 was access-denied, and 1 hit a connection capped at `first: 20`. |
| Field sweep | `scripts/sweep.ts`: 198 read-only queries, one per type reachable (up to 3 levels) from the 8 roots the app can read (`products`, `productVariants`, `collections`, `customers`, `orders`, `locations`, `inventoryItems`, `shop`). **1,509 fields measured**, 274 skipped: 193 deprecated, 54 need arguments, 27 access-denied (missing scopes). Every result and every skip, with its reason, is in `fixtures/sweep.json`. |
| Fresh2 holdout | 100 queries from the same generator (`--set fresh2`, seed 20261206), committed in `8a9b9c5` before measuring. Page sizes 6, 9, 14, 18, 35, 45, 70, 90, 110, 175, 225 (in no earlier set). 101 field names no earlier query used. It skipped the fields the sweep found access-denied (which fields are *readable*, not what they cost). |
| Fresh2 measured | 100 of 100. |

## How each score was obtained

1. **Training (tuning).** Starting from Shopify's documented defaults the training set
   matched 47/238 (19.7%). Four rule changes, each logged in
   [docs/pricing-notes.md](docs/pricing-notes.md), brought it to 238/238. The rules were
   committed in `8083d17`.
2. **Holdout 1** was scored once at `8083d17`: 59/59, MAE 0.
3. **Schema-aware mode** was added next (`cd86e83`). It uses the same training evidence, but
   writes "money is free" as a rule about *types* (`MoneyV2`, `MoneyBag`) instead of a list
   of field names. It scored 238/238 on training. It was never scored on holdout 1, because
   it was built after that set had been scored.
4. **Fresh holdout**: generated and committed (`487b1dd`), then measured, then scored once
   in both modes with no uncommitted changes: 76/88 schema-free, 81/88 schema-aware.
5. **Field sweep** (`fb6141b`): measured 1,509 fields' own costs. **130 differ from the
   defaults.** They were encoded in `cedb3c6` (tagged `[SWEEP]` in `src/rules.ts`), and a test
   checks every swept field against the rules. Training and fresh stayed at 100%.
6. **Fresh2**: generated and committed (`8a9b9c5`), measured, then scored once (`35507e5`)
   with no changes in between: 100/100 in both modes.

### External set (commits c9b0a92 → 9e9ed63), scored once

The strongest test: queries **nobody on this project wrote**. Microsoft's Business Central
Shopify connector ([microsoft/BCApps](https://github.com/microsoft/BCApps),
`src/Apps/W1/Shopify/App/.resources/graphql/`, MIT) ships 149 Admin API queries it runs in
production. `scripts/import-external.ts` dropped 32 mutations and 3 queries invalid for 2026-10.
It removed pagination cursors and filled `{{placeholders}}` with fixed values. A first import
used `1` for every string placeholder, which Shopify rejected for dates and some IDs. That was
corrected in `fc0a5dd` before any cost was looked at. 115 queries were committed, and **82 could
be measured**. The other 33 need scopes this app doesn't have (payments, returns, publications,
markets, ...), or use an ID format the filler doesn't produce. Once the cursor is removed, 21
pairs of files hold the same query (a `GetX` and a `GetNextX`), so the 82 measured files are
61 distinct queries (a recount of `corpus-external/queries/` against `fixtures/measured/`).

Scored once with no rule changes: **82/82 schema-aware, 79/82 schema-free.** Both schema-free
misses are money fields that only a type can identify: `PriceListPrice.compareAtPrice`
(a `MoneyV2` here, a scalar on variants) and `CashRoundingAdjustment.refundSet` (a known name
clash). The "money is free" type rule got both right.

### Previously untested areas (each set committed before measuring, scored once)

**`last` + `before`** (commits for `corpus-last/`). One read-only query fetched a real
first-page cursor per connection. Only the cursor strings are kept, in `fixtures/cursors.json`.
`scripts/generate-last.ts` wrote 40 seeded queries: `last` at 13 sizes from 1 to 250, some with
a nested `last` + `before`, and 9 with both `first` and `last`. Shopify rejected all 9 of those
("first and last cannot be used together"). The other **31 matched exactly in both modes**:
`last` is sized exactly like `first`. The `max(first, last)` fallback can therefore never apply
to a query Shopify accepts, so `qpc` now warns instead. The page-size rule is now `[MEASURED]`
for `last` as well.

**Fields that need arguments.** On the types the sweep reached there are 232 such fields. 165
are now measured: 142 by the full sweep's placeholders, plus 23 by `scripts/sweep-retry.ts`,
after fixing placeholders for IDs whose type isn't in the name, one-of identifier inputs, and
string connections. 67 are access-denied. 3 string connections (`productTags`, `productTypes`,
`productVendors`) give no breakdown entry for their own field. 5 more are on types the sweep
never reached. No new non-default costs were found. Then a held-out set of 100 generated
queries, each using at least one argument field (`metafield`, `inventoryLevel`,
`publishedInContext`, `quantities`, ...): 6 were dropped (a placeholder order-edit ID doesn't
exist), and **94/94 matched in both modes**.

**API version drift (2027-01).** `scripts/drift.ts 2027-01` re-sent a seeded sample of 100
measured queries (40 train, 30 fresh2, 30 external) to API version 2027-01, given on the
command line so `.env` stayed unchanged. Shopify's `X-Shopify-API-Version` header confirmed it
answered as 2027-01, not a fallback. **0 of 100 differed**, in total or in any field's own
cost (`fixtures/drift-2027-01.json`). Rules were not changed for 2027-01. A release candidate
can still change before it's stable, so re-run this when 2027-01 is released.

**Extra read scopes.** The owner approved 14 more read-only scopes (publications, returns,
fulfillment orders, shipping, translations, draft orders, discounts, markets, metaobjects,
files, ...; saved payment methods deliberately not). Re-running the full sweep plus the retry
measured **5,563 fields on 866 types**. **Of the 158 fields that were access-denied before,
57 are measured now** (`fixtures/sweep-new-scopes.json`), 54 of them top-level entry points
such as `draftOrders`, `discountNodes`, `files`, `markets` and `publications`. **101 remain
unreachable**, all because they need scopes still not granted: online store content and
navigation, cash tracking, gift cards, users, Shopify Payments, subscriptions, marketing
events, legal policies, and a handful of others. New costs: five more top-level counts at 10
(`draftOrdersCount`, `discountNodesCount`, `discountCodesCount`, `publicationsCount`,
`publishedProductsCount`). Connections of plain strings (`productTags`, ...) were probed and
cost 2 at any size, which the rules already gave.

Then a held-out set of 40 queries (`corpus-scopes/`, seed 20261210). It starts only from the
22 newly readable root connections and prefers fields first measured by the re-sweep. It was
committed before measuring and scored once. 4 were dropped, because
`assignedFulfillmentOrders` only works for fulfillment-service apps. **36/36 matched in both
modes.**

**Still untested:** fields needing scopes the app still doesn't have (101 in the sweep); `first` and `last` together (Shopify rejects them, so there's
nothing to predict); mutations (out of scope); other stores and plans, since every measurement
used one dev store; and costs over 1,000 (Shopify rejects them).

### Full sweep (after all the scores above)

The first sweep stopped at 8 roots and 3 levels, and skipped deprecated fields and fields that
need arguments. The full sweep has none of those limits. It covers every root field, deprecated
fields, required arguments with placeholder values (a fake ID just returns null, while the cost
is still computed), every concrete type behind an interface or union, and no depth limit. It
sent 1,129 read-only queries and measured **5,432 fields on 852 types**. Only 184 were skipped:
157 need scopes the app doesn't have, and 27 rejected a placeholder value (e.g. "Invalid id").

New findings: 33 `Count` fields cost 10, 32 cost 1 and 4 cost 0 (so they're listed per field).
`StoreCreditAccount.balance` is the one money field that isn't free (5). 11 more small object
types are free (marketing consent, collection rules, `ApiVersion`, ...). About 130 more names
are free everywhere they appear. 6 names collide between types, so they were removed from the
no-schema name table. One connection, `OnlineStoreTheme.files`, reports its own cost as 1
instead of null. It isn't encoded, because a definedCost alone doesn't show how its total
works.

After it, re-checking every set (**not held-out**, since the sweep came after the scores):
schema-aware is exact on all of them (238 + 59 + 88 + 100 + 30 + 82). Schema-free is exact on
all but 3: 2 adversarial (interface fragments, `billingAddress`) and 1 external (`refundSet`),
each a name that costs different amounts on different types.

**What's left that can't be predicted:** fields needing scopes the app doesn't have (157), a
few fields whose placeholder argument Shopify rejected (27), new costs in future API versions,
and, without `--schema`, names that cost different amounts on different types.

### Adversarial set (commits 1cb0d8a → c4110bd), scored once

Fresh2's 100% raised the question of whether the tool is *really* exact, so 30 queries were
written by hand to attack what the sweep and generator didn't cover. They use fields that need
arguments, single-item roots (`product(id:)`), root counts, deprecated fields, `node`/`nodes`,
interface and union fragments, named fragments, aliases, variables, directives, 5-level nesting,
costs up to the hundreds, and typical app pages. They were committed before measuring and
scored once with no rule changes. All 30 were measured.

| Miss | Cause | Mode |
|---|---|---|
| a02, off by 27 | **Root counts** `productsCount`, `ordersCount`, `customersCount` on `QueryRoot` cost **10** each. The sweep didn't cover root fields outside its 8 roots. (`Collection.productsCount` and `Company.ordersCount` cost 1.) | both |
| a06, off by 5 | Deprecated `Order.totalTipReceived` (a `MoneyV2`, cost 0). Its name isn't in the table, though `totalTipReceivedSet` is. | schema-free |
| a13, off by 4 | Fragments on the `HasMetafields` interface and on `Product` both apply, so Shopify adds them. Without a schema the tool can't tell, so it takes the max (it prints a warning). | schema-free |
| a23, off by 1 | `Shop.billingAddress` is a `ShopAddress` (cost 0). The schema-aware type rule, generalised from one swept field, got it right. Schema-free can't, since `Order.billingAddress` costs 1. | schema-free |

The page-size formula, connections, fragments with a schema, variables, directives, aliases,
deprecated fields with a schema, and fields with arguments were all exact. The one schema-aware
miss is a hand-set cost on fields the sweep never reached, the same kind of miss as before.

**After the score (not held-out).** A read-only probe then measured all 13 top-level `Count`
fields the app can read (`fixtures/probes.json`, `rootCounts`). 12 cost 10 and
`pendingOrdersCount` costs 1. The other 8 are access-denied, so they're unmeasured. These went
into a new `ROOT_FIELD_COSTS` table, keyed by position, so it works without a schema too.
`totalTipReceived: 0` was also added (tagged `[ADVERSARIAL]`). The adversarial set then scores
30/30 schema-aware and 28/30 schema-free. **That is not a held-out number.** The two left can't
be fixed without a schema (interface fragments, `billingAddress`). Train, fresh and fresh2 are
unchanged at 100% in both modes.

### What the sweep found (130 non-default costs out of 1,509)

| Finding | Fields | Encoded as |
|---|---|---|
| Money (`MoneyBag` 86, `MoneyV2` 21) costs 0, with no exceptions | 107 | type rule (already there) |
| `Weight` (4), `InventoryItemMeasurement`, `LocationAddress` cost 0 | 6 | type rule (already there) |
| `CurrencyFormats`, `ShopAddress`, `PricingValue`, `DeliveryBrandedPromise`, `DeliveryMethodAdditionalInformation` cost 0 | 5 | type rule (new; each seen on one field) |
| `Count` fields cost 10 (`Channel.marketsCount`, `Channel.productsCount`, `Order.transactionsCount`, `Publication.includedProductsCount`, `Product.productComponentsCount`), 0 (3 fields), or the usual 1 (16) | 8 | per `Type.field` |
| Scalars that cost 1: `InventoryLevel.canDeactivate`, `InventoryLevel.deactivationAlert` (new), `Location.hasUnfulfilledOrders` | 3 | per `Type.field` |
| `Customer.defaultAddress` costs 0, while other `MailingAddress` fields cost 1 | 1 | per `Type.field` (already there) |

There's no simpler pattern behind them: 145 object types with no `id` still cost the usual 1.
Without a schema, a field *name* gets a cost only if every swept field with that name agreed.
`productsCount` (10 on Channel, 1 on Collection) and `refundSet` are left out for that reason.
`address` stays 0 (Location) even though `BusinessEntity.address` costs 1.

### What the fresh misses had in common

| Cause | Queries missed | Mode |
|---|---|---|
| `InventoryItem.measurement` (and its `weight`) costs 0, like money | 5 | both |
| `Product.productComponentsCount` costs 10 (other counts cost 1) | 1 | both |
| `Location.hasUnfulfilledOrders`, a Boolean, costs 1 | 1 | both |
| Money fields the name list didn't know (`unitPrice`, `totalShippingPriceSet`, `minVariantCompareAtPrice`, ...) | 5 | schema-free only |

The **page-size formula held on every new page size**: 40 → 7, 75 → 8, 200 → 10, and all the
others, exactly as `max(1, floor(2 ln size))` predicts. All 12 misses were per-field manual
costs. The schema-aware mode's "money is free by type" rule generalized to unseen money
fields; the schema-free name list didn't.

### After the fresh score (not held-out)

As agreed before measuring, the fresh misses were then used to add the missing manual costs
(tagged `[FRESH]` in `src/rules.ts`, commit `8f04bdc`). With them both modes get 88/88 on the
fresh set and still 238/238 on training. **That 88/88 is not a held-out result** and shouldn't
be quoted as accuracy. The held-out fresh numbers are the ones in the headline table.

## Other checks

- **Interface fragments** (after a code review, `c6707a1`): read-only probe queries
  (`fixtures/probes.json`) showed Shopify *adds* fragments on an interface and on a concrete
  type that both apply (`...on Product` plus `...on HasMetafields` costs 8), and takes the
  *max* across alternatives in a union (3). Schema-aware mode now prices both correctly.
  Schema-free mode can't tell an interface from a type, so it treats them as alternatives (7)
  and prints a warning suggesting `--schema`.
- **Variables**: `estimate` uses declared defaults, as Shopify does (probe: an
  `@include(if: $v)` with default `false` cost 6, matching). `check` deliberately ignores the
  defaults and prices the worst case.

## Caveats

- **Holdout 1 reuses training vocabulary.** Every field name and page size in it also appears
  in training. 13 of its 59 queries nest a connection inside another, and 6 have exactly the
  same structure as a training query (only scalar fields differ). It shows the rules handle
  new combinations of known fields. The fresh holdout is the real test of generalization.
- **Manual costs are where the misses are.** Shopify sets some per-field costs that can only
  be learned by measuring them. The sweep measured every field the app can read within 3
  levels of its roots. Not covered: deprecated fields (193), fields that need arguments (54),
  fields the app's scopes can't read (27), types only reachable deeper or through unions, and
  root fields outside the 8 swept roots. A one-off cost on one of those will be missed.
- **Fresh2 isn't a test of unmeasured fields.** Every non-connection field in it was in the
  sweep (699 of 1,032 field uses; the rest are `nodes`/`edges`/`node`/`pageInfo`).
- **Five type rules rest on one field each** (`CurrencyFormats`, `ShopAddress`, ...).
- **Small samples**: 59, 88 and 100 queries. A 95% confidence interval for 81/88 is roughly
  84–97%; for 59/59 it's roughly 94–100%; for 100/100 it's roughly 96–100%.
- **Costs measured were mostly small**: up to 65 points on holdout 1, 173 on fresh, and 747
  on fresh2 (11 fresh2 queries cost more than 173). Nothing over the 1,000 limit was measured;
  the over-limit example in `examples/` is a prediction.
- **`last` without `before` can't be tested**, since Shopify requires `before` with it.
  `last` with `before` was tested (31 of 31, above).
- **Variables, `@skip`/`@include` and interface fragments** were checked only by the four
  probes, not by the corpus.
- **One API version** (2026-10) and one store.

## Honesty notes

- The split (`46ddb2c`), the fresh set (`487b1dd`) and the fresh2 set (`8a9b9c5`) were all
  committed before any of their queries were measured.
- The sweep measures fields in isolation and never opened a fresh2 query. Fresh2 was generated
  after the sweep, so its generator could use the sweep's list of access-denied fields. That
  list is about scopes, not costs.
- Rules were tuned only with `npm run compare`, which refuses holdout 1, and allows the fresh
  set only after it had been scored, with a warning printed. `npm run measure` prints costs
  only for training queries.
- During measurement one training breakdown was seen while fixing a parser bug (`q0001`,
  fixture `481852b1de883958`). No holdout breakdown was seen before scoring.
- After holdout 1 was scored, a text-only check counted shared vocabulary (reported above).
  No rule was changed because of holdout 1.
- `npm run accuracy` refuses to score a set twice without `--rescore`, and records a hash of
  all estimator files. `fixtures/holdout-score.json` has one entry per set, except adversarial, which has two (it was scored twice, after a rule change).