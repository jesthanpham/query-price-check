# Pricing notes (lab notebook)

One line per change to `src/rules.ts`: what was seen, which fixtures showed it (by hash
from `fixtures/measured/`), and the rule chosen. Only training-set fixtures may be cited.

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

## Changes

_None yet. Add entries like:_

```
2026-12-?? Connection base cost: Shopify's breakdown shows definedCost N for every connection
in fixtures abc123…, def456… (train). Changed CONNECTION_COST 2 -> N. Test: rules.test.ts
"CONNECTION_COST ...". Training exact match 61% -> 74%.
```
