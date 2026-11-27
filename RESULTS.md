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

The most honest single number is the **fresh holdout**: **92% exact (81/88)
with the schema, 86% (76/88) without**, on queries using fields and page sizes the rules
had never seen. Holdout 1's 100% is real but easier, because it only reuses known fields.

MAE is mean absolute error in points. "Exact" means the prediction equals Shopify's
`requestedQueryCost`.

## The corpus and the splits

| | |
|---|---|
| Original corpus | 352 queries: 32 handwritten + 320 generated (`scripts/generate.ts`, seed 20261127) |
| Split | 286 train / 66 holdout, by SHA-256 of the normalized query text (seed `qpc-split-v1`), committed in `22276d8` **before any measuring** |
| Measured | 297: 238 train / 59 holdout |
| Dropped | 55 (48 train, 7 holdout). Shopify rejects `last` unless `before` is also given ("using last without before is not supported"). They were kept in the corpus as-is, not rewritten after measuring. |
| Fresh holdout | 100 queries from a schema-driven generator (`scripts/generate-fresh.ts`, seed 20261128), committed in `6777731` before measuring. Page sizes 4, 7, 8, 12, 30, 40, 60, 75, 120, 150, 200 (none in the original corpus), and every query has at least one field name the original corpus never used. |
| Fresh measured | 88 of 100. 10 needed `read_publications` (a scope the app doesn't have), 1 was access-denied, and 1 hit a connection capped at `first: 20`. |

## How each score was obtained

1. **Training (tuning).** Starting from Shopify's documented defaults the training set
   matched 47/238 (19.7%). Four rule changes, each logged in
   [docs/pricing-notes.md](docs/pricing-notes.md), brought it to 238/238. The rules were
   committed in `8f3ad3c`.
2. **Holdout 1** was scored once at `8f3ad3c`: 59/59, MAE 0.
3. **Schema-aware mode** was added next (`d3861c8`). It uses the same training evidence, but
   writes "money is free" as a rule about *types* (`MoneyV2`, `MoneyBag`) instead of a list
   of field names. It scored 238/238 on training. It was never scored on holdout 1, because
   it was built after that set had been scored.
4. **Fresh holdout**: generated and committed (`6777731`), then measured, then scored once
   in both modes with no uncommitted changes: 76/88 schema-free, 81/88 schema-aware.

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
(tagged `[FRESH]` in `src/rules.ts`, commit `0d4ca25`). With them both modes get 88/88 on the
fresh set and still 238/238 on training. **That 88/88 is not a held-out result** and shouldn't
be quoted as accuracy. The held-out fresh numbers are the ones in the headline table.

## Other checks

- **Interface fragments** (after a code review, `ada81b6`): read-only probe queries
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
  be learned by measuring them. The schema-aware mode covers whole types (money, measurement),
  but a new one-off like `productComponentsCount: 10` will be missed until measured.
- **Small samples**: 59 and 88 queries. A 95% confidence interval for 81/88 is roughly 84–97%;
  for 59/59 it's roughly 94–100%.
- **Costs measured were small**: up to 65 points on holdout 1 and up to 173 on the fresh set.
  Nothing near the 1,000 limit was measured; the over-limit example in `examples/` is a
  prediction.
- **`last` is untested**, since Shopify requires `before` with it.
- **Variables, `@skip`/`@include` and interface fragments** were checked only by the four
  probes, not by the corpus.
- **One API version** (2026-10) and one store.

## Honesty notes

- The split (`22276d8`) and the fresh set (`6777731`) were both committed before any of their
  queries were measured.
- Rules were tuned only with `npm run compare`, which refuses holdout 1, and allows the fresh
  set only after it had been scored, with a warning printed. `npm run measure` prints costs
  only for training queries.
- During measurement one training breakdown was seen while fixing a parser bug (`q0001`,
  fixture `481852b1de883958`). No holdout breakdown was seen before scoring.
- After holdout 1 was scored, a text-only check counted shared vocabulary (reported above).
  No rule was changed because of holdout 1.
- `npm run accuracy` refuses to score a set twice without `--rescore`, and records a hash of
  all estimator files. `fixtures/holdout-score.json` has exactly one entry per set.