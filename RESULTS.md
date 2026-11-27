# Results

**Status (2026-11-27): no measurements yet, so there is no accuracy number.**

The practice store and app credentials don't exist yet (see `SETUP.md`), so no query
has been sent to Shopify. The rules in `src/rules.ts` are Shopify's documented defaults
plus clearly marked hypotheses. They haven't been tuned on any data.

Do not quote any accuracy figure for this project until the table below is filled in from
the output of `npm run accuracy`.

## What is fixed already

| | |
|---|---|
| Corpus | 352 queries: 32 handwritten (`corpus/handwritten/`) + 320 generated with seed 20261127 (`corpus/generated/`) |
| Split | 286 train / 66 holdout (about 80/20), by SHA-256 of the normalized query text with seed `qpc-split-v1` |
| Split committed | commit `22276d8` ("fix the train/holdout split before any measuring"), before any measuring |
| Generator validity | **Not yet checked against the live schema.** Some generated queries may use wrong field names; `npm run measure -- --schema-only` will tell. |

## To fill in after measuring

| | |
|---|---|
| Date measured | _pending_ |
| API version | _pending_ (planned: 2026-10) |
| Queries measured | _pending_ (dropped as invalid: _pending_) |
| Train / holdout measured | _pending_ / _pending_ |
| Corpus fixes before measuring | _pending_ (any re-split must be listed here) |
| Training set exact match (final rules) | _pending_ |
| **Holdout exact match** | _pending_ |
| Holdout within ±1 | _pending_ |
| Holdout mean absolute error | _pending_ |
| 10 worst holdout queries | _pending_ (paste `npm run accuracy` output) |
| What the misses have in common | _pending_ |

## Honesty notes

- The split was made and committed before any query was measured (see commit above).
- Rules may only be tuned with `npm run compare -- --set train`, which refuses to read the
  holdout set.
- `npm run accuracy` logs every holdout scoring run in `fixtures/holdout-score.json` with the
  git commit and a hash of `src/rules.ts`. If that file has more than one entry, the
  difference between runs must be explained here.
- If any rule is changed after the holdout has been scored, it must be noted here, and a fresh
  holdout set made before quoting a new number.