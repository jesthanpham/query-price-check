# Pricing notes (lab notebook)

One line per change to `src/rules.ts`: what was seen, which fixtures showed it (by hash
from `fixtures/measured/`), and the rule chosen. Only training-set fixtures may be cited,
except for `[FRESH]` entries, which cite the fresh holdout after it was scored once, and
`[SWEEP]` entries, which cite the field sweep (`fixtures/sweep.json`).

## Starting point (2026-11-27, before any measurement)

| Rule | Value | Source |
|---|---|---|
| Scalars and enums | 0 | Shopify docs, rate-limits page, "Cost calculation" table |
| Objects | 1 | same |
| Interfaces and unions | cost of the most expensive possible selection | same |
| Connections | "sized by `first` and `last`" | same (no formula given) |
| Connection base cost | 2 | **hypothesis**: older, widely quoted Shopify formula |
| Page-size multiplier | per-item cost × `max(first, last)` | **hypothesis** |
| `edges`, `pageInfo`, `cursor` | 0 | **hypothesis** |
| Plain list with `first` (e.g. `Product.options`) | treated as a connection whose children are all per-item | **hypothesis**, likely wrong; see what measurement shows |
| Missing or unknown page size | assume 250 and warn | **hypothesis** (250 is the usual Admin API max page size) |
| Manual costs | none yet | Shopify docs say they exist; measurement will find them |
| Max query cost | 1,000 | Shopify docs |
| Mutations | not priced; refused | Out of scope (tool is read-only) |

Docs page: <https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits> (read 2026-11-27).

## Facts learned while measuring (2026-11-27, API 2026-10)

- **`last` needs `before`.** Shopify rejects any connection with `last:` but no `before:`
  ("using last without before is not supported"). 55 corpus queries were dropped for this.
  The `last` rule is unchanged, but it can't be checked against a cursor-free query.
- **`definedCost` can be `null`** in Shopify's debug breakdown, e.g. on the connection in
  train fixture `481852b1de883958`. `parseCost` and `compareFields` now accept that and compare
  only totals for those fields.
- The `Shopify-GraphQL-Cost-Debug: 1` header works: all 297 measured responses had a
  per-field breakdown.

## Changes (all fitted on the 238 measured TRAINING queries; holdout not opened)

Starting score with the documented defaults and hypotheses: **47/238 exact (19.7%)**,
mean absolute error 112.2.

1. **Page size multiplies logarithmically, not linearly.** Every connection's measured
   total was exactly `2 + m x (cost of one item)`, with `m` depending only on page size:
   1->1, 2->1, 3->2, 5->3, 10->4, 20->5, 25->6, 50->7, 100->9, 250->11. That matches
   `m = max(1, floor(2 x ln(size)))` at every size seen, with per-item costs from 1 to 39
   (e.g. `products(first: 250) { nodes { ... } }` costs 13 in `60398d532a55b9f7`; first: 10
   with 25-point items costs 102). Shopify reports the connection's `definedCost` as `null`
   and its `requestedChildrenCost` as the cost of ONE item. Replaced the linear multiply
   with `pageSizeMultiplier`. This also confirmed `edges`/`pageInfo` cost 0 (140 edges, 51
   pageInfo, all 0). -> **152/238 (63.9%)**, MAE 2.43.
2. **Plain lists with `first` are not connections.** `Product.options(first:)`,
   `Order.fulfillments(first:)` and `Customer.addresses(first:)` return plain lists. Shopify
   prices them like one object (`definedCost` 1, or 0 for addresses) and doesn't multiply
   them (e.g. `options` in `ac157c4cc8d3d9c1`). `classify` now needs `edges`/`nodes`/`pageInfo`
   for a connection; `first`/`last` alone no longer counts. -> **169/238 (71.0%)**, MAE 1.97.
3. **Money values cost 0.** Every `MoneyV2` (42) and `MoneyBag` (16) field had `definedCost`
   0 (e.g. `484632f5540be7c2`, `6e37e2fea60b5b62`). Added the nine money field names in the
   corpus to `MANUAL_COSTS`. -> **203/238 (85.3%)**, MAE 0.73.
4. **Some addresses cost 0, and one scalar costs 1.** `Location.address` (19),
   `Customer.defaultAddress` (6) and `Customer.addresses` (7) cost 0, but
   `Order.shippingAddress` costs 1 (`59911c8febe566bb`), so this is per field, not per type.
   `InventoryLevel.canDeactivate` costs 1 in all 12 uses (`7df8c45c37946411`). Added
   `address`, `defaultAddress`, `addresses` = 0 and `canDeactivate` = 1. ->
   **238/238 (100%)**, MAE 0.

Stopped here because the training set has no mismatches left. The manual-cost table is keyed
by field name, so it only covers fields that appear in the training queries. A money or
address field that never appeared would be priced at the default 1.

## Schema-aware rules (commit cd86e83, from the training evidence above)

With the schema, the same findings are written per **type** where the evidence was about a
type: `TYPE_COSTS` (`MoneyV2`, `MoneyBag`, `LocationAddress` = 0), plus `TYPE_FIELD_COSTS`
for costs that belong to one field (`Customer.defaultAddress`, `Customer.addresses` = 0,
`InventoryLevel.canDeactivate` = 1). Connections are recognized by type name (`...Connection`).
Training: 238/238 in this mode too.

## Fresh holdout (commits 487b1dd → 4ab581b), scored once

88 measured queries with page sizes and field names absent from the original corpus:
**76/88 schema-free, 81/88 schema-aware**. What it showed:

- The page-size formula held on every new size (4, 7, 8, 12, 30, 40, 60, 75, 120, 150, 200);
  e.g. 40 → 7, 75 → 8, 200 → 10.
- Money by type generalizes: 5 queries with money fields the name list didn't know
  (`unitPrice`, `totalShippingPriceSet`, `totalTipReceivedSet`, `totalCapturableSet`,
  `min/maxVariantCompareAtPrice`) were exact only in schema-aware mode.
- New manual costs: `InventoryItemMeasurement` and `Weight` cost 0 (5 queries, e.g.
  `485ab858b27fb709`); `Product.productComponentsCount` costs 10 (`fa3bfdb7d6c84941`) although
  `Collection.productsCount`, also a `Count`, costs 1; `Location.hasUnfulfilledOrders`, a
  Boolean, costs 1 (`73d88b1116247504`).
- Some connections cap `first` lower than 250 ("first cannot exceed 20").

These were added afterwards, tagged `[FRESH]` (commit 8f04bdc). The fresh set then scores
88/88, which is **not** a held-out number.

## Interface fragments (commit c6707a1, after a code review)

Probe queries (`fixtures/probes.json`): `product { ...on Product {featuredMedia{alt}}
...on HasMetafields {metafields(first:10){nodes{id}}} }` costs **8**, so both fragments are
added, since both apply to a Product. `node { ...on Product {...} ...on Collection {...} }` costs
the larger branch (**3**). `combineChildCosts` now expands each type condition to its concrete
types (with a schema) and takes the max over concrete types. A probe also confirmed that
Shopify applies variable defaults (`@include(if: $v)` with default false: 6).

## Field sweep (commits fb6141b, cedb3c6)

Rather than finding manual costs one at a time, `scripts/sweep.ts` measured them
systematically. Each object type reachable from the app's read-scope roots (up to 3 levels)
got one query that selected **every** field of that type callable without arguments, each
as cheaply as possible (`title`, `featuredMedia { __typename }`,
`variants(first: 1) { nodes { __typename } }`). Shopify's breakdown then gives each field's
own `definedCost`. When Shopify said "Access denied for X field", X was logged and dropped,
and the query was retried. 198 queries covered 199 types: 1,509 fields measured, 274 skipped
(193 deprecated, 54 need arguments, 27 access-denied).

- **130 non-default costs.** 107 money fields (all `MoneyBag`/`MoneyV2`, all 0, no
  exceptions), 6 more already-known free types, 5 new free types, 8 `Count` fields that cost
  10 or 0, 3 scalars that cost 1, and `Customer.defaultAddress` (0).
- **No connection was special.** Every swept connection had `definedCost` null and an item
  (`nodes`) cost of 1, matching rules 1 and 2 above.
- **No hidden pattern.** Id-less objects aren't free in general: 145 cost 1 and 118 cost 0.
- **Encoding.** A type rule (`TYPE_COSTS`) only where every swept field of that type agreed;
  otherwise `Type.field` (`TYPE_FIELD_COSTS`). In the schema-free name table, a name was added
  only if every swept field with that name had the same cost. `productsCount` and `refundSet`
  were left out (they collide across types). `tests/schema.test.ts` checks every one of the
  1,509 swept fields against the rules, and `tests/rules.test.ts` checks every name against
  the sweep.
- Train and fresh stayed at 238/238 and 88/88 in both modes.

## Fresh2 holdout (commits 8a9b9c5 → 35507e5), scored once

100 new queries (seed 20261206), page sizes 6, 9, 14, 18, 35, 45, 70, 90, 110, 175, 225, and
costs up to 747. **100/100 in both modes.** The pre-sweep rules (`1d18427`) would have scored
81/100 schema-free and 92/100 schema-aware. The page-size formula now matches 32 distinct
sizes. Every non-connection field in fresh2 had been swept, so this checks how the rules
combine measured fields, not how they handle unmeasured ones.

## Adversarial set (commits 1cb0d8a → c4110bd), scored once, then fixed

30 handwritten queries aimed at blind spots: **26/30 schema-free, 29/30 schema-aware**.
- Top-level `productsCount`, `ordersCount` and `customersCount` cost 10 each (query a02), while
  `Collection.productsCount` and `Company.ordersCount` cost 1. A probe of every readable
  `QueryRoot` Count field (`fixtures/probes.json`, `rootCounts`) found 12 of 13 cost 10, with
  `pendingOrdersCount` at 1. Rule: `ROOT_FIELD_COSTS`, checked when the parent is the query root,
  so it needs no schema.
- Deprecated `Order.totalTipReceived` (MoneyV2) costs 0. Added to `MANUAL_COSTS`.
- Schema-free only, and left as is: interface + concrete fragments add up (a13, already warned
  about), and `Shop.billingAddress` costs 0 but `Order.billingAddress` costs 1 (a23).

After the fix: 30/30 schema-aware, 28/30 schema-free (not held-out).

## Full sweep (no depth limit, every root, deprecated fields, placeholder arguments)

`scripts/sweep.ts` now starts from every `QueryRoot` field. It fills required arguments with
placeholders (`exampleValue`: IDs like `gid://shopify/Product/1`, the first enum value,
input objects built from their required fields), follows `... on X` into every concrete type
of interfaces and unions, handles connections that only have `edges`, and has no depth limit.
1,129 queries measured 5,432 fields on 852 types. 184 were skipped (157 access-denied, 27
placeholder values rejected).
- `Count` fields: 33 cost 10, 32 cost 1, 4 cost 0. No default to flip, so they're listed per field.
- `StoreCreditAccount.balance` (MoneyV2) costs 5, the only paid money field. The Type.field rule
  beats the MoneyV2 type rule.
- 11 more free types (`BlogFeed`, `CollectionRuleSet`, `CollectionRule`,
  `CollectionRuleConditionObject`, both marketing-consent states, two metaobject capability
  types, `ApiVersion`, `WebhookSubscriptionEndpoint`). `AppSubscription.lineItems` costs 10,
  and `CompanyLocation.inCatalog` (Boolean) costs 1.
- Names that now collide were removed from the no-schema table: `balance`, `value`,
  `adjustment`, `marketsCount`. `address` and `defaultAddress` are kept as deliberate exceptions.
- `OnlineStoreTheme.files` is a connection with definedCost 1 (all others are null). It isn't
  encoded, and the test skips it explicitly.
- `StringConnection` lists plain strings. Its `edges`/`pageInfo` cost 0, which the existing
  plumbing rule already covers.

## Previously untested: last, arguments, version drift

- **`last` + `before`** (`corpus-last/`, scored once, 31/31 both modes): `last` is sized like
  `first`. Shopify rejects `first` with `last`, so the max() fallback is now a warning.
  `pageSize` is `[MEASURED]` for both.
- **Arguments**: 232 argument fields on swept types; 165 measured (`scripts/placeholders.ts`,
  `scripts/sweep-retry.ts`), 67 access-denied. No non-default costs. Held-out `corpus-args/`:
  94/94 both modes.
- **2027-01** (`scripts/drift.ts`, confirmed by the response header): 100 sampled queries, no
  cost changed. No rule change.

## Extra read scopes (14 more)

Re-sweep plus retry: 5,563 fields on 866 types. 57 of 158 previously access-denied fields are
now measured (`fixtures/sweep-new-scopes.json`), and 101 still need scopes not granted. New:
`draftOrdersCount`, `discountNodesCount`, `discountCodesCount`, `publicationsCount` and
`publishedProductsCount` cost 10 at the top level (`ROOT_FIELD_COSTS`). String connections
(`productTags`, `productTypes`, `productVendors`, `discountTags`) cost 2 at any page size
(`fixtures/probes.json`, `stringConnections`), as the rules already predicted. Held-out
`corpus-scopes/`: 36/36 in both modes.
