# Results

**Status (2026-11-27): measured, not yet tuned or scored, so there is no accuracy number.**

297 queries have been measured on the practice store. The rules in `src/rules.ts` are still
Shopify's documented defaults plus marked hypotheses. They haven't been tuned on any data, and
the holdout set hasn't been scored.

Do not quote any accuracy figure for this project until the table below is filled in from
the output of `npm run accuracy`.

## What is fixed already

| | |
|---|---|
| Corpus | 352 queries: 32 handwritten (`corpus/handwritten/`) + 320 generated with seed 20261127 (`corpus/generated/`) |
| Split | 286 train / 66 holdout (about 80/20), by SHA-256 of the normalized query text with seed `qpc-split-v1` |
| Split committed | commit `22276d8` ("fix the train/holdout split before any measuring"), before any measuring |
| Generator validity | Checked 2026-11-27 against the live 2026-10 schema: 0 of 352 invalid. No corpus changes or re-split were needed. |

## To fill in after measuring

| | |
|---|---|
| Date measured | 2026-11-27 |
| API version | 2026-10, store `benzdevstore.myshopify.com` (dev store, Basic plan) |
| Queries measured | 297 of 352. 55 dropped, all with the same Shopify error: "using last without before is not supported" |
| Train / holdout measured | 238 / 59 (dropped: 48 train, 7 holdout) |
| Corpus fixes before measuring | None. The dropped queries were kept in the corpus and split as they were, not rewritten after measuring. |
| Training set exact match (final rules) | _pending_ |
| **Holdout exact match** | _pending_ |
| Holdout within ±1 | _pending_ |
| Holdout mean absolute error | _pending_ |
| 10 worst holdout queries | _pending_ (paste `npm run accuracy` output) |
| What the misses have in common | _pending_ |

## Honesty notes

- While fixing a parser bug during measurement, one Shopify breakdown entry was seen: query
  `corpus/generated/q0001.graphql` (fixture `481852b1de883958`). It is in the **training** set,
  so the holdout set was not seen.

- The split was made and committed before any query was measured (see commit above).
- Rules may only be tuned with `npm run compare -- --set train`, which refuses to read the
  holdout set.
- `npm run accuracy` logs every holdout scoring run in `fixtures/holdout-score.json` with the
  git commit and a hash of `src/rules.ts`. If that file has more than one entry, the
  difference between runs must be explained here.
- If any rule is changed after the holdout has been scored, it must be noted here, and a fresh
  holdout set made before quoting a new number.