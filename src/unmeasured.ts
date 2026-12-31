// Fields the sweep (scripts/sweep.ts) couldn't measure, because the app isn't allowed to read them.
// Shopify may charge a hand-set cost for any of them (17 of the 18 measured root counts cost 10,
// not the usual 1), so the estimator prices them by the defaults and warns.
//
// A copy of `skipped` in fixtures/sweep.json, which isn't in the release package.
// tests/audit.test.ts fails if the two differ.

const ON_QUERY_ROOT = `
    analyticsTargets appInstallations article articleAuthors articleTags articles blog blogs
    blogsCount cartTransforms cashDrawer cashDrawers cashManagementLocationSummary
    cashManagementReasonCodes cashManagementShopSummary cashTrackingSession cashTrackingSessions
    checkoutAndAccountsConfiguration checkoutAndAccountsConfigurations checkoutBranding comment
    comments currentStaffMember customerAccountPage customerAccountPages customerMergeJobStatus
    customerMergePreview deliveryCustomization deliveryCustomizations
    deliveryPromiseParticipants deliveryPromiseProvider dispute disputeEvidence disputes
    financeAppAccessPolicy financeKycInformation fulfillmentConstraintRules giftCard
    giftCardConfiguration giftCards giftCardsCount inventoryPurchaseOrder
    inventoryPurchaseOrders inventoryShipment inventoryShipments inventoryTransfer
    inventoryTransfers marketingActivities marketingActivity marketingEvent marketingEvents menu
    menus metafieldDefinition mobilePlatformApplication mobilePlatformApplications
    orderEditSession page pages pagesCount paymentCustomization paymentCustomizations
    pointOfSaleDevicePaymentSession pointOfSaleDevicePaymentSessions privacySettings productFeed
    productFeeds productResourceFeedback returnPolicyProfile returnPolicyProfiles rollout
    rollouts scriptTag scriptTags serverPixel shopLocales shopifyPaymentsAccount shopifyqlQuery
    staffMember staffMembers storeCreditAccount subscriptionBillingAttempt
    subscriptionBillingAttempts subscriptionBillingCycle subscriptionBillingCycleBulkResults
    subscriptionContract subscriptionContractCalculation subscriptionContracts subscriptionDraft
    theme themes urlRedirect urlRedirectImport urlRedirectSavedSearches urlRedirects
    urlRedirectsCount validation validations webPixel
`;

/** Each as `Type.field`. */
export const UNMEASURED_FIELDS: ReadonlySet<string> = new Set([
  ...ON_QUERY_ROOT.trim().split(/\s+/).map((name) => `QueryRoot.${name}`),
  "AppInstallation.revenueAttributionRecords",
  "BusinessEntity.shopifyPaymentsAccount",
  "DiscountAutomaticBxgy.rollouts",
]);
