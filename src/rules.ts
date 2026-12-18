// EVERY pricing rule lives in this file. Each rule cites its evidence:
//   [DOC]        Shopify's docs, "GraphQL Admin API rate limits", Cost calculation table:
//                https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits
//                (read 2026-11-27).
//   [MEASURED]   Learned from Shopify's per-field cost breakdown on the TRAINING set only
//                (API 2026-10, measured 2026-11-27). Fixture IDs are files in
//                fixtures/measured/<id>.json. docs/pricing-notes.md has the full story.
//   [FRESH]      Learned from the fresh holdout (corpus-fresh/) AFTER it was scored once
//                (76/88 schema-free, 81/88 schema-aware). Real evidence, but the fresh set
//                no longer counts as held-out for these rules.
//   [SWEEP]      Measured by the field sweep (scripts/sweep.ts -> fixtures/sweep.json): one
//                query per type selecting every field of that type. First run: 1,509 fields
//                on 199 types; full run (every root, deprecated fields, placeholder
//                arguments, union members, no depth limit): 5,432 fields on 852 types. Each field's definedCost is
//                Shopify's own number for that field. tests/schema.test.ts checks every
//                swept field against these rules.
//   [ADVERSARIAL] Learned from the 30 handwritten adversarial queries (corpus-adversarial/)
//                AFTER they were scored once (26/30 schema-free, 29/30 schema-aware), then
//                checked with a probe (fixtures/probes.json, rootCounts). Not held-out any more.
//   [HYPOTHESIS] Not stated in the docs and not yet confirmed by a measurement.

import type { FieldKind } from "./classify.ts";
import type { FieldNode } from "./parse.ts";

/** [DOC] "Scalar: 0", "Enum: 0". Leaves are free. */
export const SCALAR_COST = 0;

/** [DOC] "Object: 1". Each object you select costs one point (plus its children). */
export const OBJECT_COST = 1;

/**
 * [MEASURED] A connection costs 2 on top of its items: every training connection's total
 * is exactly 2 + multiplier x (cost of one item). E.g. products(first: 250) { nodes { id } }
 * costs 13 = 2 + 11 x 1 (fixture 60398d532a55b9f7). Shopify reports its definedCost as null.
 */
export const CONNECTION_COST = 2;

/**
 * [MEASURED] `edges` and `pageInfo` directly under a connection cost 0: Shopify's breakdown
 * gives every *Edge and PageInfo field definedCost 0 in the training set (140 edges, 51
 * pageInfo). Each item's `node` is still an object and costs 1.
 */
export const CONNECTION_PLUMBING_COST = 0;

/** [DOC] "A single query may not exceed a cost of 1,000 points". */
export const MAX_QUERY_COST = 1000;

/**
 * [HYPOTHESIS] Shopify's largest allowed page size (some connections allow less: one fresh
 * query was rejected with "first cannot exceed 20"). Used as the guess when a page size is
 * unknown, so that guess errs on the expensive side. `qpc check` also ignores variable
 * defaults, so variables can't make it under-estimate; `qpc estimate` uses the defaults.
 */
export const MAX_PAGE_SIZE = 250;

/**
 * Manual per-field costs Shopify sets ([DOC] Shopify "reserves the right to set manual
 * costs on fields"), keyed by FIELD NAME. Without a schema we can't know a field's parent
 * type, so the name stands in for "Type.field"; a name reused on another type with a
 * different cost would be priced wrongly.
 */
export const MANUAL_COSTS: Readonly<Record<string, number>> = {
  // [MEASURED] Money values cost 0. Every field returning MoneyV2 (42 times) or MoneyBag
  // (16 times) in the training set had definedCost 0, e.g. orders...subtotalPriceSet.shopMoney
  // in fixture 484632f5540be7c2 and inventoryItems...unitCost in 6e37e2fea60b5b62.
  amountSpent: 0,
  unitCost: 0,
  originalUnitPriceSet: 0,
  subtotalPriceSet: 0,
  totalPriceSet: 0,
  shopMoney: 0,
  presentmentMoney: 0,
  minVariantPrice: 0,
  maxVariantPrice: 0,

  // [MEASURED] Some address fields cost 0: Location.address (19 times, LocationAddress),
  // Customer.defaultAddress (6) and Customer.addresses (7), e.g. fixture 60ca14370b96e8e3.
  // Not all addresses: Order.shippingAddress costs the normal 1 (fixture 59911c8febe566bb),
  // so it is deliberately NOT listed here.
  address: 0,
  defaultAddress: 0,
  addresses: 0,

  // [MEASURED] A scalar with a manual cost: InventoryLevel.canDeactivate costs 1 (all 12
  // training uses, e.g. fixture 7df8c45c37946411), where scalars normally cost 0.
  canDeactivate: 1,

  // [FRESH] More money fields: these names were new in the fresh set, and all returned
  // MoneyV2/MoneyBag at cost 0 (e.g. unitPrice in 437d377d624f0b73, totalShippingPriceSet
  // in 58f415c9a7468466). The schema-aware mode needed no change for them (money by type).
  unitPrice: 0,
  totalShippingPriceSet: 0,
  totalTipReceivedSet: 0,
  totalCapturableSet: 0,
  minVariantCompareAtPrice: 0,
  maxVariantCompareAtPrice: 0,

  // [FRESH] InventoryItem.measurement and its weight cost 0 (fixtures 0f46f8a6f16b2117,
  // 485ab858b27fb709), like money values.
  measurement: 0,
  weight: 0,

  // [FRESH] Two more manual costs: Product.productComponentsCount costs 10 (other Count
  // fields cost 1; fixture fa3bfdb7d6c84941), and the Boolean Location.hasUnfulfilledOrders
  // costs 1 (fixture 73d88b1116247504).
  productComponentsCount: 10,
  hasUnfulfilledOrders: 1,

  // [SWEEP] Every name below cost the same in EVERY swept field with that name, on every
  // type (fixtures/sweep.json). Names that differ between types are left out and need
  // --schema: productsCount (10 on Channel, 1 on Collection), refundSet, marketsCount,
  // balance (5 on StoreCreditAccount), value, adjustment. `address` and `defaultAddress`
  // above stay 0 (Location and Customer, common in app queries) although a few rarer types
  // (BusinessEntity, subscription delivery methods, CustomerSegmentMember) charge 1.
  // Money values (MoneyBag / MoneyV2), all 0:
  ...zero(
    "allocatedAmountSet amount amountDueLaterSet amountDueNowSet amountRoundingSet",
    "amountSet balanceDue cartDiscountAmountSet currentCartDiscountAmountSet",
    "currentDiscountedPriceSet currentShippingPriceSet currentSubtotalPriceSet",
    "currentTotalAdditionalFeesSet currentTotalDiscountsSet currentTotalDutiesSet",
    "currentTotalPriceSet currentTotalTaxSet deliveryPrice discountedPriceSet",
    "discountedSubtotalSet discountedTotalSet discountedUnitPriceAfterAllDiscountsSet",
    "discountedUnitPriceSet finalAmountSet finalizedTaxAmountSet flatFee lineItemsSubtotalPrice",
    "maximumRefundable maximumRefundableSet maximumRefundableV2 netPaymentSet originalAmountSet",
    "originalPriceSet originalTotalAdditionalFeesSet originalTotalDutiesSet originalTotalPriceSet",
    "originalTotalSet paymentSet price priceAfterAllDiscountsBeforeTaxesSet priceSet",
    "refundDiscrepancySet subtotalAmountSet subtotalSet taxAmount taxAmountSet taxSet",
    "totalAmount totalBalance totalCartDiscountAmountSet totalDiscountAmountAfterTaxes",
    "totalDiscountAmountBeforeTaxes totalDiscountSet totalDiscountsSet totalDutiesSet",
    "totalLineItemsPriceSet totalOutstandingSet totalReceivedSet totalRefundedSet",
    "totalRefundedShippingSet totalSpent totalTaxAmount totalTaxSet totalUnsettledSet",
    "unfulfilledDiscountedTotalSet unfulfilledOriginalTotalSet",
  ),
  // Other free objects: weights, shop/location formats and addresses, a union of values.
  ...zero("remainingLineItemsWeight currencyFormats shopAddress brandedPromise additionalInformation"),
  // Count fields that are free, where most Count fields cost 1.
  ...zero("availableLineItemsCount unavailableLineItemsCount linesCount"),
  // Count fields that cost 10, like productComponentsCount.
  transactionsCount: 10,
  includedProductsCount: 10,
  // A String scalar that costs 1, like canDeactivate on the same type (InventoryLevel).
  deactivationAlert: 1,

  // [SWEEP] From the full sweep (all roots, no depth limit): more names that are free on
  // every type they appear on, almost all money amounts, plus small free objects.
  ...zero(
    "absoluteAdjustment adSpend adjustmentsFee adjustmentsGross advanceFees advanceGross",
    "allocatedAmount amountV2 apiVersion approximateAllocatedAmountPerItem",
    "approximateDiscountedUnitPriceSet balanceAfterTransaction balanceUsed basePrice",
    "cappedAmount cash cashCounted cashCountedAtClose cashCountedAtOpen cashDiscrepancy",
    "cashExpected chargesFee chargesGross closingAdjustment closingBalance compareAtPrice",
    "computedPrice conditionObject currentPrice discountedPrice discountedSubtotal",
    "discountedTotal discountedTotalPriceSet discountedTotalPriceWithCodeDiscount",
    "discountedUnitPrice discountedUnitPriceWithCodeDiscount",
    "editOrderLevelDiscountSubtotalSet editSubtotalBeforeTargetAllDiscountsSet",
    "editSubtotalSet editSubtotalWithCartDiscountSet editTotalSet editTotalTaxSet",
    "editableSubtotalSet emailMarketingConsent endpoint expectedBalance expectedCashAtClose",
    "expectedCashAtOpen expectedClosingBalance expectedOpeningBalance feed finalItemPrice",
    "finalLinePrice finalTotal fixedFee freeDeliveryMinimumValue greaterThanOrEqualToSubtotal",
    "gross initialValue lineDiscountedPrice maxValue maxWeight maximumShippingPrice minValue",
    "minWeight net netCashSales netSales openingBalance orderDiscountAmountSet",
    "originalItemPrice originalLinePrice originalPrice originalTotal originalUnitPrice",
    "originalUnitPriceWithCurrency presentmentExpectedValue priceAfterDiscount priceOverride",
    "reductionAmount reductionAmountSet refundsFee refundsFeeGross remainingAmount",
    "reservedFundsFee reservedFundsGross retriedPayoutsFee retriedPayoutsGross ruleSet rules",
    "shippingRefundAmountSet subtotal tipRefundAmountSet total totalAdditionalFees",
    "totalAdjustments totalAmountPriceSet totalAmountProcessedSet totalCartDiscountAmount",
    "totalCashRefunds totalCashSales totalCost totalDelivery totalDeliveryDiscounts",
    "totalDiscount totalDiscrepancies totalDiscrepancy totalDuties totalMerchandiseDiscounts",
    "totalRefunded totalRefunds totalSales totalTax totalUnsettledV2 totalWeight",
    "uneditableSubtotalSet usdcRebateCreditAmount withCodeDiscountedTotalPriceSet",
  ),
  // [SWEEP] Count fields that cost 10 everywhere they appear, and a Boolean that costs 1.
  articlesCount: 10,
  catalogsCount: 10,
  channelsCount: 10,
  childMarketsCount: 10,
  collectionsCount: 10,
  commentsCount: 10,
  discountsCount: 10,
  inCatalog: 1,
  lineItemsCount: 10,
  optionDefinitionsCount: 10,
  originLocationsCount: 10,
  parentMarketsCount: 10,
  variantsInCollectionCount: 10,

  // [ADVERSARIAL] Deprecated Order.totalTipReceived is a MoneyV2 and costs 0 (adversarial
  // query a06). The sweep skipped deprecated fields, so the name was missing.
  totalTipReceived: 0,
};

/**
 * [ADVERSARIAL] Costs of fields at the very top of a query (on QueryRoot), by name. Keyed by
 * position rather than type, so it works with or without a schema. Top-level counts cost 10,
 * while the same names deeper down cost 1 (Collection.productsCount, Company.ordersCount).
 * Adversarial query a02 found three; a probe then measured all 13 readable root Count
 * fields (fixtures/probes.json, rootCounts): 12 cost 10, pendingOrdersCount costs the
 * normal 1. [SWEEP] After more read scopes, the sweep measured 5 more, all 10. Still
 * unmeasured: the few the app can't read (e.g. blogsCount, giftCardsCount).
 */
export const ROOT_FIELD_COSTS: Readonly<Record<string, number>> = {
  abandonedCheckoutsCount: 10,
  catalogsCount: 10,
  collectionsCount: 10,
  companiesCount: 10,
  customersCount: 10,
  // [SWEEP] Readable after 14 more read scopes were approved (fixtures/sweep-new-scopes.json).
  discountCodesCount: 10,
  discountNodesCount: 10,
  draftOrdersCount: 10,
  publicationsCount: 10,
  publishedProductsCount: 10,
  eventsCount: 10,
  locationsCount: 10,
  ordersCount: 10,
  productVariantsCount: 10,
  productsCount: 10,
  segmentsCount: 10,
  webhookSubscriptionsCount: 10,
};

/** `zero("a b", "c")` -> { a: 0, b: 0, c: 0 }: keeps the long list of free names readable. */
function zero(...lines: string[]): Record<string, number> {
  return Object.fromEntries(lines.join(" ").split(/\s+/).map((name) => [name, 0]));
}

/**
 * Schema-aware versions of the manual costs above, used when a schema is available
 * (`qpc --schema fixtures/schema.json`). Same training evidence, but written per TYPE where
 * the evidence was about a type, so they also apply to fields that were never measured.
 */
export const TYPE_COSTS: Readonly<Record<string, number>> = {
  // [MEASURED] Every MoneyV2 (42) and MoneyBag (16) field in training cost 0.
  MoneyV2: 0,
  MoneyBag: 0,
  // [MEASURED] Every LocationAddress field (19, all Location.address) cost 0.
  LocationAddress: 0,
  // [FRESH] InventoryItem.measurement (InventoryItemMeasurement) and its weight (Weight)
  // cost 0 in every fresh query that used them, e.g. fixture 485ab858b27fb709.
  InventoryItemMeasurement: 0,
  Weight: 0,
  // [SWEEP] Every swept field returning these types cost 0, and every swept MoneyBag (86),
  // MoneyV2 (21) and Weight (4) field confirmed the rules above. Each of these was seen on
  // one field only (e.g. Shop.currencyFormats, Shop.shopAddress, DiscountApplication.value),
  // so the type rule is a generalisation from that field.
  CurrencyFormats: 0,
  ShopAddress: 0,
  PricingValue: 0,
  DeliveryBrandedPromise: 0,
  DeliveryMethodAdditionalInformation: 0,
  // [SWEEP] Full sweep: every swept field returning these types cost 0.
  BlogFeed: 0,
  CollectionRuleSet: 0,
  CollectionRuleConditionObject: 0,
  CollectionRule: 0,
  CustomerEmailMarketingConsentState: 0,
  CustomerSmsMarketingConsentState: 0,
  MetaobjectCapabilityDataOnlineStore: 0,
  MetaobjectCapabilityDataPublishable: 0,
  ApiVersion: 0,
  WebhookSubscriptionEndpoint: 0,
};

/**
 * [MEASURED] Costs that belong to one field on one type, not to the type it returns:
 * MailingAddress costs 0 on Customer.defaultAddress/addresses but 1 on Order.shippingAddress.
 */
export const TYPE_FIELD_COSTS: Readonly<Record<string, number>> = {
  "Customer.defaultAddress": 0,
  "Customer.addresses": 0,
  "InventoryLevel.canDeactivate": 1,
  // [FRESH] fixture fa3bfdb7d6c84941: 10, while Collection.productsCount (also Count) costs 1.
  "Product.productComponentsCount": 10,
  // [FRESH] fixture 73d88b1116247504: a Boolean that costs 1.
  "Location.hasUnfulfilledOrders": 1,
  // [SWEEP] Count fields differ by field, not by type: 16 swept Count fields cost the normal
  // 1, these cost 10 or 0.
  "Channel.marketsCount": 10,
  "Channel.productsCount": 10,
  "Order.transactionsCount": 10,
  "Publication.includedProductsCount": 10,
  "FulfillmentOrderLocationForMove.availableLineItemsCount": 0,
  "FulfillmentOrderLocationForMove.unavailableLineItemsCount": 0,
  "SubscriptionContract.linesCount": 0,
  // [SWEEP] A String scalar that costs 1 (the other 332 swept String fields cost 0).
  "InventoryLevel.deactivationAlert": 1,
  // [SWEEP] Full sweep. Count fields split evenly (33 cost 10, 32 cost 1, 4 cost 0), so
  // each is listed. StoreCreditAccount.balance is the one money field that isn't free (5);
  // a Type.field rule wins over the MoneyV2 type rule. AppSubscription.lineItems, a plain
  // list, costs 10.
"AppSubscription.lineItems": 10,
  "Article.commentsCount": 10,
  "Blog.articlesCount": 10,
  "ChannelsCondition.channelsCount": 10,
  "CompanyLocation.catalogsCount": 10,
  "CompanyLocation.inCatalog": 1,
  "DeliveryProfile.productVariantsCount": 10,
  "DeliveryRateGroupConditions.collectionsCount": 10,
  "DeliveryRateGroupConditions.originLocationsCount": 10,
  "InventoryShipment.lineItemsCount": 10,
  "InventoryTransfer.lineItemsCount": 10,
  "Market.catalogsCount": 10,
  "Market.childMarketsCount": 10,
  "Market.discountsCount": 10,
  "Market.parentMarketsCount": 10,
  "MarketCatalog.marketsCount": 10,
  "Product.variantsInCollectionCount": 10,
  "ShippingConfiguration.optionDefinitionsCount": 10,
  "StoreCreditAccount.balance": 5,
  "SubscriptionBillingCycleEditedContract.linesCount": 0,
};

/** The field's parent type and return type, known only when a schema was given. */
export interface FieldTypes {
  parentType: string;
  returnType: string;
}

/** How much a field costs on its own, before counting its children. */
export function definedCost(
  field: FieldNode,
  kind: FieldKind,
  parentKind: FieldKind | "root",
  manualCosts: Readonly<Record<string, number>> = MANUAL_COSTS,
  types?: FieldTypes,
): number {
  // A top-level field has its own table (it can cost more than the same name deeper down).
  const root = parentKind === "root" ? ROOT_FIELD_COSTS[field.name] : undefined;
  if (root !== undefined) return root;

  // With a schema, look up Type.field first, then the return type. Without one, fall back
  // to the field-name table.
  const manual = types
    ? (TYPE_FIELD_COSTS[`${types.parentType}.${field.name}`] ?? TYPE_COSTS[types.returnType])
    : manualCosts[field.name];
  if (manual !== undefined) return manual;

  if (parentKind === "connection" && (field.name === "edges" || field.name === "pageInfo")) {
    return CONNECTION_PLUMBING_COST;
  }

  switch (kind) {
    case "scalar":
      return SCALAR_COST;
    case "object":
      return OBJECT_COST;
    case "connection":
      return CONNECTION_COST;
  }
}

/**
 * [DOC] connections are "Sized by first and last arguments".
 * [MEASURED] `last` is sized exactly like `first`: 31/31 queries with `last: N, before:` at 13
 * sizes, some nested, matched (corpus-last/, scored once). Shopify 2026-10 rejects `last`
 * without `before`, and rejects `first` and `last` together ("first and last cannot be used
 * together"; 9 test queries), so the larger-of-the-two fallback below never applies to a
 * query Shopify accepts; we warn instead. With neither, we assume MAX_PAGE_SIZE and warn
 * (Shopify rejects those too). Warnings about values we know Shopify won't accept, as opposed
 * to guesses, are also added to `likelyRejected`.
 */
export function pageSize(
  args: Record<string, unknown>,
  warnings: string[],
  path: string,
  likelyRejected: string[] = [],
): number {
  const sizes: number[] = [];
  for (const name of ["first", "last"]) {
    if (!(name in args)) continue;
    const value = args[name];
    if (typeof value === "number") {
      if (value < 0 || value > MAX_PAGE_SIZE) {
        const warning = `${path}: "${name}: ${value}" is outside 0-${MAX_PAGE_SIZE}; Shopify will likely reject it.`;
        warnings.push(warning);
        likelyRejected.push(warning);
      }
      sizes.push(value);
    }
    else if (value !== null) {
      warnings.push(`${path}: "${name}" has no known value; assuming ${MAX_PAGE_SIZE}.`);
      sizes.push(MAX_PAGE_SIZE);
    }
  }
  if ("first" in args && "last" in args) {
    const warning = `${path}: Shopify rejects "first" and "last" together.`;
    warnings.push(warning);
    // With variables, usually only one of the two is sent (the common pagination pattern).
    if (typeof args.first === "number" && typeof args.last === "number") likelyRejected.push(warning);
  }
  if (sizes.length === 0) {
    warnings.push(`${path}: connection without first/last; assuming ${MAX_PAGE_SIZE}.`);
    return MAX_PAGE_SIZE;
  }
  return Math.max(...sizes);
}

/**
 * [MEASURED] Page size is NOT a straight multiplier. One item's cost is multiplied by
 * max(1, floor(2 x ln(page size))), which grows slowly (logarithmically):
 *
 *   page size   1  2  3  5  10  20  25  50  100  250
 *   multiplier  1  1  2  3   4   5   6   7    9   11
 *
 * Every page size in the training set fits this exactly, across per-item costs from 1 to
 * 39, e.g. first: 10 with items costing 25 -> 2 + 4 x 25 = 102, and first: 50 with items
 * costing 12 -> 2 + 7 x 12 = 86. [FRESH] It then predicted all 11 page sizes in the fresh
 * holdout before they were measured (e.g. 7 -> 3, 30 -> 6, 200 -> 10). Sizes never measured
 * at all are still predictions. See docs/pricing-notes.md.
 */
export function pageSizeMultiplier(size: number): number {
  if (size <= 1) return 1;
  return Math.max(1, Math.floor(2 * Math.log(size)));
}

/**
 * [MEASURED] Which children of a connection repeat once per item and get multiplied:
 * `edges` and `nodes`. `pageInfo` is counted once.
 */
export function isPerItemChild(child: FieldNode): boolean {
  return child.name === "edges" || child.name === "nodes";
}

/**
 * [DOC] Interface and union: "Maximum of possible selections". When a selection has fields
 * under several type conditions (`... on Product` / `... on Collection`), the object can only
 * be one concrete type, so we price each concrete type it could be and take the most
 * expensive, plus everything selected outside any type condition.
 *
 * `concreteTypes` (only available with a schema) says which concrete types a condition
 * covers: an interface like HasMetafields covers Product, Collection, ... so fragments on
 * Product and on HasMetafields both apply to a Product and are ADDED for it. Without a
 * schema every condition is assumed to be its own concrete type (true for unions of
 * object types like `... on Product` / `... on Collection`).
 * [MEASURED] fixtures/probes.json: fragments on Product and HasMetafields on one product
 * cost 8 (added), while `... on Product` / `... on Collection` under node cost 3 (max).
 */
export function combineChildCosts(
  children: FieldNode[],
  costOf: (child: FieldNode) => number,
  concreteTypes: (typeCondition: string) => string[] = (t) => [t],
): number {
  let shared = 0;
  const byCondition = new Map<string, number>();
  for (const child of children) {
    const cost = costOf(child);
    if (child.onType === undefined) shared += cost;
    else byCondition.set(child.onType, (byCondition.get(child.onType) ?? 0) + cost);
  }
  if (byCondition.size === 0) return shared;

  // For each concrete type, add up every branch that applies to it; keep the largest.
  const totals = new Map<string, number>();
  for (const [condition, cost] of byCondition) {
    for (const type of concreteTypes(condition)) totals.set(type, (totals.get(type) ?? 0) + cost);
  }
  return shared + Math.max(...totals.values());
}
