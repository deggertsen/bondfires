# Store billing lifecycle operations

Bondfires treats Apple and Google as the source of truth for subscription lifecycle state. The
mobile purchase callback only supplies a lookup identifier. The backend verifies the purchase with
the store, binds it to a server-generated per-user account token, and persists the resulting
entitlement. Webhooks provide the fast path for later changes; bounded reconciliation is the
missed-webhook backstop.

No webhook, receipt, purchase token, signed payload, or service-account credential may be logged.
The durable event ledger stores a provider notification identifier and a SHA-256 subject hash, not
the underlying store identifier.

## Required Convex environment variables

Use [`store-billing.env.example`](store-billing.env.example) as the key inventory. Set secrets in
each Convex deployment; never put them in a mobile `.env` file or commit their values.

Apple:

- `APPLE_IAP_ENVIRONMENT`: exactly `production` or `sandbox`. Production rejects the production
  webhook unless this is `production`.
- `APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS`: set to `true` in production only while sandbox
  notification delivery and sandbox/TestFlight purchase verification are intentionally enabled.
- `APPLE_IAP_SANDBOX_USER_IDS` lists dedicated Convex user IDs separated by commas. An empty list
  disables test purchases, even in a sandbox deployment. Never put emails or Apple IDs here.
- `APPLE_BUNDLE_ID` and `APPLE_APP_ID`: the exact App Store application identifiers. The numeric
  Apple app ID is required for production signed-data verification.
- `APPLE_IAP_KEY_ID`, `APPLE_IAP_ISSUER_ID`, and `APPLE_IAP_PRIVATE_KEY`: an App Store Connect API
  key with access to the App Store Server API. Newlines may be stored literally or as `\n`.
- `APPLE_ROOT_CA_CERTIFICATES_BASE64`: comma-separated base64 of the DER bytes for Apple's current
  App Store signing root certificates. Download roots only from Apple's certificate authority
  page, review rotations operationally, and do not substitute an intermediate certificate.

Google:

- `GOOGLE_PLAY_PACKAGE_NAME`: the exact application ID published in Play Console.
- `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`: the Play Developer API service-account JSON, or set both
  `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL` and `GOOGLE_PLAY_SERVICE_ACCOUNT_PRIVATE_KEY` instead. The
  JSON form takes precedence.
- `GOOGLE_PUBSUB_AUDIENCE`: an exact audience value chosen for the push subscription. Using the
  HTTPS endpoint URL itself is recommended.
- `GOOGLE_PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL`: the exact service-account identity attached to the
  Pub/Sub push subscription. It is independently checked after Google's OIDC token signature and
  audience are verified.

## Provider configuration

For a deployment whose HTTP origin is `https://<deployment>.convex.site`, configure:

- App Store Connect production notifications V2:
  `https://<deployment>.convex.site/store/apple/notifications/production`
- App Store Connect sandbox notifications V2, only while enabled:
  `https://<deployment>.convex.site/store/apple/notifications/sandbox`
- Google Pub/Sub push:
  `https://<deployment>.convex.site/store/google/rtdn`

In App Store Connect, select App Store Server Notifications V2 and send a test notification after
configuration. Apple notification JWS, nested transaction JWS, and renewal JWS are verified by
Apple's official server library with certificate-chain online checks, expected environment, exact
bundle ID, and production app Apple ID. Each state-changing notification is then confirmed by the
App Store Server API before the entitlement changes.

In Google Play Console, connect Real-time Developer Notifications to a Pub/Sub topic. Create an
authenticated push subscription for the HTTPS endpoint, configure its OIDC service account and
the exact `GOOGLE_PUBSUB_AUDIENCE`. Grant Pub/Sub's service agent the documented Service Account
Token Creator role, and grant the operator creating the push subscription permission to act as its
OIDC service account. Separately grant the billing service account access to the Android Publisher
API and the app in Play Console. The push JWT is verified for Google signature, audience, verified
email, and exact service-account email before the RTDN body is decoded. RTDN is only a signal: the
backend always queries `purchases.subscriptionsv2.get` before changing entitlement state.

## Apple App Review and TestFlight

[Apple reviews purchases in the sandbox](https://developer.apple.com/help/app-review/before-submitting-for-review/configure-in-app-purchases).
Keep production on `APPLE_IAP_ENVIRONMENT=production`. The authenticated Bondfires user ID selects
one store. A production failure never causes a sandbox retry. The app checks the StoreKit app
transaction before showing a purchase sheet to a designated reviewer. Apple still verifies the
purchase, and the server checks the signed environment, bundle, product and account binding.

### Enable in this order

1. Deploy the schema and backend with sandbox access off. **Never enable the flag on the older
   backend**, which can write sandbox purchases into live billing tables. Check for legacy
   Sandbox records before rollout. This change does not migrate historical purchases or credits.
2. Prepare a dedicated, verified Bondfires login for App Review with onboarding complete, no
   second factor requiring staff assistance, no admin access, no forced tier and no subscription,
   pack or Kindling history. Use a separate dedicated login for internal TestFlight testing so the
   reviewer starts on Free. Use private sample content. Billing is isolated on the shared backend,
   while posts, messages, camps and other ordinary app actions still use live data.
3. Add only the dedicated IDs to `APPLE_IAP_SANDBOX_USER_IDS` in Convex, then set
   `APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS=true`. Run the internal read-only function
   `storeBilling:checkAppleSandboxAccount` for each ID with `{"userId":"<Convex user ID>"}`.
   Require `{"ready":true}` before handing out credentials. This checks account eligibility only.
4. Verify the Paid Apps Agreement, storefront availability, product IDs, subscription group,
   review metadata and server API key access in App Store Connect. Configure V2 sandbox delivery
   at `https://ideal-akita-27.convex.site/store/apple/notifications/sandbox` and send a test.
   Keep the production endpoint separate. Include the relevant purchases in the submission.
5. Test the new production-profile build through [TestFlight](https://developer.apple.com/documentation/storekit/testing-at-all-stages-of-development-with-xcode-and-the-sandbox).
   Sign in with the test login, tap **Profile → Upgrade**, select a plan and confirm the sandbox
   sheet. Stop if a real charge is presented. Verify the tier and paid creation controls. Relaunch
   with the same Apple and Bondfires accounts and tap **Profile → Restore** twice. Verify the
   active plan returns without extra credits. Test cancellation, renewal, expiry, refund and a
   one-time pack. Restore must skip packs. Confirm no live billing rows or balances changed.
6. Put the dedicated reviewer login in the App Review sign-in fields. Leave it active throughout
   review. Never send Apple a developer's Apple Account or sandbox tester credentials.

Suggested review notes

> Sign in with the supplied Bondfires demo account. In Profile, tap Upgrade, select a plan and
> complete the Apple sandbox purchase. Profile shows the active plan. Tap Restore in Profile
> using the same account to restore an active subscription. One-time Kindling packs are consumable.

### Isolation and shutdown

Sandbox transactions and credits live in `appleSandboxPurchases` and `appleSandboxKindling`.
A verified purchase or restore with a matching account token establishes ownership. Notifications
can refresh existing links only. Duplicate deliveries and stale reads cannot grant extra credits.
Active subscriptions are rechecked at expiry with bounded retries. These checks do not use live
event reporting, revenue, reconciliation or downgrade workflows. Test credits cannot claim an
inactive member's camp. Account deletion removes the test rows separately.

To stop testing, disable `APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS` **before** rolling back the
backend. With the flag off in production, listed accounts lose test access and cannot initiate a
live purchase. Retire their logins before removing IDs. Removing an ID returns the account to
ordinary billing and does not convert test data into live purchases.

## State, retries, and reconciliation

- Renewal and active trials remain entitled. Cancel-at-period-end remains entitled until the
  provider expiration. Apple/Google grace periods remain entitled through their provider end.
- Billing retry, account hold, and pause are stored as `past_due` and are not entitled. Expiry,
  refund, and revocation end entitlement and run the existing downgrade/freeze workflow.
- Event claims are keyed by provider, protocol version, and notification/message ID. Completed
  events cannot replay; abandoned processing leases become retryable after five minutes. Attempt
  fencing prevents an older worker from completing or failing a reclaimed lease.
- A notification received before its initial purchase is linked returns a retryable response for
  five deliveries. It is then acknowledged but remains failed and visible to admins; the
  reconciliation job can still recover it after the purchase is linked.
- The six-hour cron starts a sweep of due verified subscriptions, 20 per action by default (maximum
  50). A full batch schedules another bounded action so the sweep is not limited to 80 users/day.
  Failures move the next attempt with exponential backoff capped at 24 hours. Terminal subscriptions
  are still rechecked weekly. Replaced Play tokens are excluded and cannot regain entitlement.
- Store reads carry their server-side start time; an older in-flight read cannot overwrite a newer
  applied observation. Webhook timestamps alone do not determine entitlement.
- Billing event evidence is retained for 90 days and deleted in batches of 100.

This lifecycle reconciler covers auto-renewable subscriptions. Voided Google one-time products are
authenticated and recorded but intentionally ignored because Bondfires' kindling ledger has no
debt/clawback policy yet; support must define that customer and accounting policy before automated
kindling reversal is enabled. Apple consumables found revoked during an explicit verification are
marked refunded and are not credited.

In the Convex dashboard Function Runner, invoke `storeBilling:billingHealth` with an authenticated
admin identity to inspect safe failure summaries, stuck event counts, and overdue reconciliation
counts. Also alert on Convex action/cron failures and a persistently non-zero billing health result.
The health response deliberately omits purchase tokens, transaction IDs, user IDs, and signed
payloads.

## Rollout and recovery

1. Configure provider credentials and URLs in a non-production deployment and exercise Apple and
   Google test notifications.
2. Deploy the backward-compatible schema and backend before submitting the new clients. Existing
   entitlements continue to work, but old clients do not send the new account-binding token.
3. Release the new client and confirm an iOS and Android test purchase includes the generated
   account token. Set a minimum supported app version only after both stores serve that release;
   new purchases from older clients fail closed rather than creating an unbound entitlement.
4. Inspect billing health and reconciliation after rollout. Provider retries are safe because event
   completion and store identifiers are idempotent.
5. To replay a provider event, use the provider's documented resend mechanism. Failed events may be
   reclaimed; processed/ignored event IDs are intentionally no-ops. Do not delete an event merely
   to force replay without first confirming its authoritative store state.

## Deletion and ownership integration

The branch now incorporates the merged deletion, family, UGC, telemetry, security, and dependency
work. The final purchase mutation checks provider-verified transaction tombstones atomically for
initial verification, webhooks, and reconciliation. Deleting/deleted users cannot receive billing
writes or new store account tokens. The existing bounded deletion worker removes subscriptions,
consumables, and the user (including `storeAccountToken`), retaining only purchase tombstones and
the redacted billing event ledger's 90-day window.

Legacy purchases without store account tokens remain valid only for their previously verified
owner. The lookup uses identifiers from the provider response, not client-selected identifiers.
New purchases still require a matching store account binding.

## Primary references

- [Apple App Store Server Library for Node.js](https://github.com/apple/app-store-server-library-node)
- [Apple App Store Server Notifications](https://developer.apple.com/documentation/appstoreservernotifications)
- [Apple App Store Server API](https://developer.apple.com/documentation/appstoreserverapi)
- [Apple certificate authority](https://www.apple.com/certificateauthority/)
- [Google Play Real-time Developer Notifications reference](https://developer.android.com/google/play/billing/rtdn-reference)
- [Google Play subscriptions v2 get](https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptionsv2/get)
- [Google Cloud authenticated Pub/Sub push](https://cloud.google.com/pubsub/docs/authenticate-push-subscriptions)
- [Convex HTTP actions](https://docs.convex.dev/functions/http-actions)
- [Convex cron jobs](https://docs.convex.dev/scheduling/cron-jobs)
