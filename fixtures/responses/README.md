# Saved response shapes (for unit tests only)

These are **not measurements**. They are hand-written response bodies shaped like the
examples on Shopify's rate-limits docs page
(https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits, read 2026-11-27),
so `parseCost` can be tested without a network. Real measurements go in
`fixtures/measured/`, written by `npm run measure`.

When the first real responses arrive, replace these with trimmed copies of real ones.
