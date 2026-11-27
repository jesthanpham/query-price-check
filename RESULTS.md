# Results

**Held-out accuracy (2026-11-27, Admin API 2026-10): 59 of 59 queries predicted exactly
(100%).** Mean absolute error 0. Read the caveats below before quoting this: the holdout
only reuses field names and page sizes that also appear in training.

## Summary

| | |
|---|---|
| Date measured and scored | 2026-11-27 |
| API version | 2026-10, practice store `benzdevstore.myshopify.com` (dev store, Basic plan) |
| Corpus | 352 queries: 32 handwritten + 320 generated (seed 20261127) |
| Split | 286 train / 66 holdout, by SHA-256 of normalized query text, seed `qpc-split-v1`, committed in `22276d8` before any measuring |
| Queries measured | **297** (238 train / 59 holdout) |
| Dropped | 55 (48 train, 7 holdout), all rejected by Shopify with "using last without before is not supported" |
| Rules tuned on | Training set only (`npm run compare -- --set train`), committed in `8f3ad3c` before scoring the holdout |
| Training exact match | 238/238 (100%), starting from 47/238 (19.7%) with the documented defaults |
| **Holdout exact match** | **59/59 (100%)**. 95% confidence interval roughly 93.9–100% (Clopper-Pearson) |
| Holdout within ±1 | 100% |
| Holdout mean absolute error | 0.00 points |
| Holdout scored | once, at commit `8f3ad3c`, with no uncommitted changes (`fixtures/holdout-score.json`) |

`npm run accuracy` output (10 "worst" queries, all exact):

```
Holdout set: 59 of 66 queries measured.
API versions: 2026-10
Exact match:        59/59 (100.0%)
Within +/-1:        100.0%
Mean absolute error: 0.00 points
  off by 0  ours 14, Shopify 14  corpus/generated/q0014.graphql
  off by 0  ours 10, Shopify 10  corpus/generated/q0028.graphql
  ... (all 59 exact)
```

## What the misses have in common

There are no holdout misses. On the training set, the misses under the starting
hypotheses fell into four patterns, each fixed by one rule (details in
[docs/pricing-notes.md](docs/pricing-notes.md)):

1. Connections were priced linearly in page size. Shopify multiplies one item's cost by
   `max(1, floor(2 x ln(size)))` and adds 2.
2. Plain lists that take `first` (`options`, `fulfillments`, `addresses`) were treated as
   connections. Shopify prices them as one object.
3. Money fields (`MoneyV2`, `MoneyBag`) were priced at 1. Shopify charges 0.
4. A few fields have manual costs: customer and location addresses 0,
   `InventoryLevel.canDeactivate` 1.

## Caveats: what 100% does and doesn't show

- **The holdout reuses training vocabulary.** Every field name and every page size in the
  59 holdout queries also appears somewhere in the training queries. Both sets come from the
  same generator catalogue (plus 4 handwritten holdout queries). So the result shows the
  rules handle **new combinations** of known fields correctly (20 of the 59 have nested
  connections). It does **not** show
  how the tool does on fields or page sizes that were never measured.
- **Manual costs are a lookup by field name.** Fields that cost 0 (money, some addresses)
  only work because their names are in `MANUAL_COSTS`. A money or address field that isn't
  in the corpus would be priced at the default 1 and miss. 25 of the 59 holdout queries used
  a field from that table.
- **The page-size formula is fitted to 10 sizes** (1, 2, 3, 5, 10, 20, 25, 50, 100, 250). Other
  sizes are the formula's prediction, not measurements.
- **`last` is untested.** Shopify rejects `last` without `before`, so those 55 queries were
  dropped rather than rewritten after measuring.
- **Small and cheap sample.** 59 holdout queries, costing 1 to 65 points (median 11). No
  measured query is near the 1,000-point limit; the over-limit example in `examples/` is a
  prediction.
- **One API version** (2026-10) and one store.

A stronger next test would be a fresh holdout of queries using fields and page sizes that
are deliberately **not** in the training corpus (for example 7, 15, 30, 75, 200), measured
and scored once.

## Honesty notes

- The split was made and committed (`22276d8`) before any query was measured.
- While fixing a parser bug during measurement, one Shopify breakdown entry was seen:
  `corpus/generated/q0001.graphql` (fixture `481852b1de883958`), which is a **training** query.
- Rules were tuned only with `npm run compare -- --set train`, which refuses the holdout. The
  helper scripts used for analysis also loaded only training fixtures.
- After the holdout was scored, a text-only check counted which holdout field names and
  page sizes also appear in training (all of them, as reported above). No rule was changed
  after scoring.
- `fixtures/holdout-score.json` has exactly one entry. If it ever has more, the difference must
  be explained here, and a fresh holdout made before quoting a new number.