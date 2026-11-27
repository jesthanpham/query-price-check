# Pricing notes (lab notebook)

One line per change to `src/rules.ts`: what was seen, which fixtures showed it (by hash
from `fixtures/measured/`), and the rule chosen. Only training-set fixtures may be cited,
except for `[FRESH]` entries, which cite the fresh holdout after it was scored once.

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

## Schema-aware rules (commit d3861c8, from the training evidence above)

With the schema, the same findings are written per **type** where the evidence was about a
type: `TYPE_COSTS` (`MoneyV2`, `MoneyBag`, `LocationAddress` = 0), plus `TYPE_FIELD_COSTS`
for costs that belong to one field (`Customer.defaultAddress`, `Customer.addresses` = 0,
`InventoryLevel.canDeactivate` = 1). Connections are recognized by type name (`...Connection`).
Training: 238/238 in this mode too.

## Fresh holdout (commits 6777731 → eb1aaa7), scored once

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

These were added afterwards, tagged `[FRESH]` (commit 0d4ca25). The fresh set then scores
88/88, which is **not** a held-out number.

## Interface fragments (commit ada81b6, after a code review)

Probe queries (`fixtures/probes.json`): `product { ...on Product {featuredMedia{alt}}
...on HasMetafields {metafields(first:10){nodes{id}}} }` costs **8**, so both fragments are
added, since both apply to a Product. `node { ...on Product {...} ...on Collection {...} }` costs
the larger branch (**3**). `combineChildCosts` now expands each type condition to its concrete
types (with a schema) and takes the max over concrete types. A probe also confirmed that
Shopify applies variable defaults (`@include(if: $v)` with default false: 6).
