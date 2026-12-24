# Convex public endpoint authorization audit

Last reviewed: 2026-09-05. This is an inventory of every function exported with
`query`, `mutation`, `action`, or `httpAction`. Internal functions are excluded
because Convex prevents clients from calling them. `yarn check:security` fails
when an exported endpoint is added or removed without updating this review.

“Public read” means signed-out access is intentional and the handler filters to
public/visible data. “Self” means identity comes from `auth`, never a client ID.
“Owner/member” means the referenced object is checked against the authenticated
user. “Admin” means both authentication and the persisted admin role/flag are
checked. Invite codes are bearer capabilities but redemption is authenticated.

| Area | Endpoints | Decision / boundary |
| --- | --- | --- |
| Admin | `admin.adminSearchUsers`, `admin.adminSetForcedTier`, `admin.adminGrantKindling`, `adminAudit.getAuditLog`, `adminDashboard.getSubscriptionStats`, `adminDashboard.getCampStats`, `adminDashboard.getRecentReports`, `adminDashboard.getBondfireStats`, `adminDashboard.getReconciliationHistory`, `adminDashboard.restoreAdminGraceCamps`, `adminDashboard.getRecentSignups`, `reconciliation.listRecentDiscrepancies` | Admin only; numeric lookbacks and result counts are capped. |
| Public configuration | `publicConfig.getUpdateConfig`, `publicConfig.getMinVersion` | Deliberate signed-out read for force-update startup. |
| Public configuration writes | `publicConfig.setMinVersion`, `publicConfig.getAdminUpdateConfig` | Admin only; audited configuration changes. |
| Public profiles | `users.get`, `users.getStats` | Deliberate public projection only; email, birth date, gender, roles, and auth metadata are excluded. |
| User self-service | `users.recordActive`, `users.current`, `users.updateProfile`, `users.setThemePreference`, `users.generateProfilePhotoUploadUrl`, `users.updateProfilePhoto`, `users.isAdmin` | Authenticated self; server derives user ID. Deletion uses the separate durable worker below. |
| Camps public discovery | `camps.list`, `camps.listPage`, `camps.get` | Deliberate signed-out discovery; camp lifecycle/rule visibility filters apply. |
| Camps self/member | `camps.listMine`, `camps.join`, `camps.requestJoin`, `camps.leave`, `camps.muteCamp`, `camps.redeemInvite`, `camps.claimInactivePublicCamp`, `camps.listCampMembers` | Authenticated user/member; hard eligibility rules are server-derived. Invite redemption is generic and throttled. |
| Camps moderation/ownership | `camps.approveMember`, `camps.updateMemberStatus`, `camps.approveAccessRequest`, `camps.rejectAccessRequest`, `camps.getPendingRequests`, `camps.createInvite`, `camps.setCampAccess`, `camps.createPublicCamp`, `camps.createPrivateCamp`, `camps.setOwner`, `camps.removeMember`, `camps.banMember`, `camps.unbanMember`, `camps.getBannedMembers`, `camps.updateSettings`, `camps.updateCampDetails`, `camps.updateCampRules`, `camps.changeCampVisibility`, `camps.archiveCamp`, `camps.unarchiveCamp`, `campAnalytics.getCampAnalytics`, `campBranding.generateCampCoverImageUploadUrl`, `campBranding.updateCampBranding` | Authenticated owner/moderator/admin as appropriate; target camp and membership are checked. Invite creation is throttled and bounded. Owner settings edits (`updateCampDetails`, `updateCampRules`, `changeCampVisibility`) are owner-or-admin only and validated server-side; going public requires Pro; owners can no longer write `access`/`rules` through `updateSettings` or `setCampAccess` (admin-only). |
| Camp maintenance | `camps.seedTeenCamps`, `camps.seedLaunchCamps`, `camps.resetAndReseed`, `camps.adminBackfill`, `bondfires.cleanupExpiredPrivateCampVideos` | Admin only. Empty-table seeding no longer bypasses admin. Destructive CLI variants remain internal functions. |
| Camp entitlements | `campKindling.getKindlingBalance`, `campKindling.getKindlingUsageSummary`, `campSlots.getSlotUsageSummary` | Authenticated self; no caller-supplied user ID. |
| Bondfire public reads | `bondfires.listFeed`, `bondfires.listFeedPage`, `bondfires.listByCamp`, `bondfires.get`, `bondfires.getWithCampContext`, `bondfires.getWithVideos`, `bondfires.getResponsePage`, `bondfires.getUnavailableReason`, `bondfires.listByUser`, `bondfireVideos.listByBondfire`, `bondfireVideos.listByUser`, `liveSessions.getByBondfireId`, `bondfireInvites.canAccessBondfire` | Signed-out access is intentional only for visible public content. Private, personal, expired, frozen, and membership-gated content uses shared visibility rules. Feed limits are capped. Detail response pages share the same visibility gate, cap source reads at 50 (including reactive pinned ranges), and only hydrate visible page rows; opaque cursors do not bypass thread access. |
| Bondfire writes | `bondfires.updateTitle`, `bondfires.incrementViews`, `bondfires.pinBondfire`, `bondfires.unpinBondfire`, `bondfires.deleteBondfire` | Authenticated user plus creator/camp visibility authorization. Legacy view writes now dedupe and throttle. Caller-asserted Mux attachment endpoints are internal-only. |
| Bondfire invitations | `bondfireInvites.listInvitableContacts`, `bondfireInvites.sendBondfireInvite`, `inviteClaims.createDirectInvite`, `inviteClaims.createBondfireInviteCode`, `inviteClaims.redeemInviteCode`, `inviteClaims.markInviteSeen`, `inviteClaims.dismissInvite`, `inviteClaims.listUnseenInvites` | Authenticated sender/claimer. Creation and redemption are transactional fixed-window limited; invalid claims have one generic result. Raw secrets are not logged. |
| Personal fires | `personalCamps.getMyPersonalCamp`, `personalCamps.ensureMyPersonalCamp`, `personalBondfires.createDraftBondfire`, `personalBondfires.sendDraftInvites`, `personalBondfires.discardDraftBondfire`, `personalBondfires.createInvite`, `personalBondfires.redeemInvite`, `personalBondfires.checkInvite`, `personalBondfires.checkInviteSecure`, `personalBondfires.getMyDraftBondfire`, `personalBondfires.getInviteCandidates`, `personalBondfires.listMyPersonalBondfires`, `personalBondfires.listParticipants`, `personalBondfires.removeParticipant`, `personalBondfires.leaveBondfire`, `personalBondfires.deleteBondfire` | Authenticated owner/participant. Secure code check is a throttled mutation, requires the URL bondfire ID to match, and exposes only valid/unavailable. The old authenticated query accepts only >100-bit codes for deployed-client compatibility and fails closed for legacy codes. |
| Conversations | `conversations.listMyFires`, `conversations.listMyFiresPage`, `conversations.listCloseCircle`, `conversations.markThreadRead`, `conversations.pinPerson`, `conversations.unpinPerson` | Authenticated self; visibility and thread participation are checked. The legacy list stays capped. The page query bounds `numItems` (default 20, max 80, the legacy cap) and returns one legacy window, then stops, until the membership index is ready. |
| Watch analytics | `watchEvents.record`, `watchEvents.hasWatched`, `watchEvents.getHistory` | Authenticated self. Target existence/playability/visibility, event state, unique event type, position, server duration/time, rate, and history cap are enforced. |
| Reactions and presence | `videoReactions.addReaction`, `videoReactions.getReactions`, `videoReactions.getRecentEmojis`, `presence.heartbeat`, `presence.leaveViewing`, `presence.listViewers` | Authenticated writes and visible reads; shared block/moderation visibility and reaction limits apply. |
| Reports | `reports.submit`, `reports.hasReportedBondfire`, `reports.hasReportedBondfireVideo` | Authenticated reporter and target checks; moderation/block integration and report throttling apply. |
| Notifications | `notifications.registerDevice`, `notifications.unregisterDevice`, `notifications.getDevices`, `notifications.getDeviceTokenCount`, `notifications.getPreferences`, `notifications.updatePreferences`, `sendNotification.sendTest`, `missedPush.summarize` | Authenticated self; test notification can target only the caller. The missed-push summary derives the user from auth, returns counts only, and reads at most 200 rows. |
| Client telemetry | `clientLogs.create`, `clientLogs.createBatch`, `clientLogs.list`, `clientLogs.summary` | Writes are authenticated/self-attributed; admin reads. Server timestamps, payload bounds, redaction, and rate limiting apply. |
| Subscriptions | `subscriptions.current`, `subscriptions.canCreatePrivateCamp`, `subscriptions.syncStorePurchase`, `subscriptions.verifyStorePurchase` | Authenticated self. Store verification is server-to-store; caller identifiers are not treated as proof of entitlement. |
| Video creation/live | `videos.createMuxDirectUpload`, `videos.getMuxUploadStatus`, `videos.createLiveStream`, `videos.endLiveStream`, `videos.getLiveSessionRecordStatus`, `videos.createLiveBackupDirectUpload`, `videos.cancelLiveStream`, `videos.markBondfireLive`, `videos.markBondfireVideoLive`, `videos.touchLiveSession`, `videos.confirmLiveSessionLocalBackup`, `videos.validateCreateCamp`, `videos.validateRespondCamp`, `videos.validatePersonalCreate`, `liveSessions.listMyActive` | Legacy capture/session endpoints require authentication and reject with an upgrade message, without provider calls or writes. Current R2 creation retains server-side camp/tier/respond checks. |
| Upload completion | `videos.getUploadCompletion`, `videos.monitorUploadCompletion` | Retired compatibility endpoints require authentication and reject without querying uploads or scheduling recovery. |
| Video playback | `videos.getVideoUrls`, `videos.getVideoUrlsBatch`, `videos.getThumbnailUrl`, `videos.getThumbnailUrlsBatch` | Imported R2 playback resolves by record ID and requires shared object visibility. Optional legacy provider IDs are compatibility checks only; unavailable or unauthorized imports never fall back to a public URL. Batch sizes are capped. |

| Account deletion | `accountDeletion.request`, `accountDeletion.status` | Authenticated self; durable deletion includes per-user abuse counters. |
| Family Connections | `familyConnections.createInvite`, `familyConnections.checkInvite`, `familyConnections.acceptInvite`, `familyConnections.listMine`, `familyConnections.revoke` | Owner creates a single-use high-entropy link; bearer preview exposes consent context; authenticated explicit acceptance grants access to the named Hearth. Blocks deny relationships. |
| Legal acceptance | `legal.getAcceptanceStatus`, `legal.acceptCurrent` | Authenticated self; exact policy versions are stored server-side. |
| Optional AI processing | `legal.setAIConsent` | Authenticated self only. The server versions each choice and binds new uploads to the active grant. |
| Safety controls | `userSafety.block`, `userSafety.unblock`, `userSafety.listBlocked` | Authenticated self; bidirectional enforcement and family revocation. |
| Moderation | `moderation.getQueue`, `moderation.moderateContent`, `moderation.setUserStatus`, `moderation.reviewReport` | Admin only; actions audited. |

## Known limitations and composition

- Convex does not expose a trustworthy originating IP to these functions, so
  this PR does not claim anonymous/IP throttling. It also avoids a single global
  counter that would serialize all legitimate invite traffic. Edge/WAF controls
  remain a deployment defense for any future unauthenticated HTTP invite preview.
- Existing three-word codes are never reused. They remain redeemable only until
  the earlier of their normal expiry and the explicit October 1, 2026 migration
  cutoff; the daily cleanup then removes bounded batches of old no-expiry rows.
  All newly generated codes have more than 100 bits of CSPRNG entropy and a
  mandatory expiry.
- Codes remain plaintext at rest because the product reuses and re-displays an
  active link. A future hashed-code migration should store only a digest and
  stop re-displaying old secrets; it should not be mixed into this rollout.
- The durable account-deletion worker removes abuse counters in bounded batches.
- Invalid, expired, blocked, and age-ineligible Camp claims return a generic result
  so the attempt counter commits. A valid Hearth invitation may still report a
  capacity/entitlement error; high-entropy Family Connection consent keeps its
  dedicated preview and acceptance flow.
# Billing additions

- `storeBilling.billingHealth`: authenticated admin only; bounded, redacted operational counters.
- `storeBillingActions.prepareStorePurchase`: authenticated, non-deleting account; checks dedicated test account eligibility and returns a server-generated store binding and sandbox status. It grants no entitlement.

## Segmented video

| Endpoint | Authorization and validation |
| --- | --- |
| `segmentMedia.begin` | Explicitly enabled registered deployment only; authenticated active user; existing camp/response creation, UGC, entitlement and draft ownership checks; owner-scoped idempotency key. |
| `segmentMedia.getOwnRecording` | Explicitly enabled registered deployment only; authenticated active owner-scoped lookup; returns linked destination IDs/status only, never media credentials; cancelled/deleted/detached recordings return null. |
| `segmentMedia.playbackDuration` | Authenticated viewer; segment media enabled, active account, linked video visibility and current camp/personal access via linkedAccess. Returns duration only. |
| `segmentMedia.capability` | Explicitly enabled registered deployment only; current linked-record visibility; upload requires recording owner; signed capabilities bind recording, user, operation, audience and expiry. |
| `segmentMedia.finish` | Explicitly enabled registered deployment only; active recording owner and linked-record access; immutable bounded final count; ready only after all trusted receipts. |

The `/internal-media` HTTP route requires a separate Worker shared secret and a signed capability.
Only internal functions accept segment receipts; upload duration and checksums come from the Worker,
not client JSON. Playback rechecks current visibility on every resource. Cleanup revokes access before
deleting R2 objects and retains a tombstone to cover in-flight uploads.
### Social registration

| Endpoint | Access and validation |
| --- | --- |
| `registration.providers` | Public; returns configured-provider booleans only, never credentials. |
| `registration.status` | Authenticated account owner, including pending registration; excludes deleting users and returns only registration fields. |
| `registration.complete` | Authenticated owner of a pending account; validates name, gender, explicit versioned legal acceptance, and phone-first age input: a client-reported device range decides alone (under 13 rejected even with a month), otherwise `YYYY-MM` is required and under-13 rejected. A full `YYYY-MM-DD` `birthDate` from app versions before device age ranges (1.0.108 and earlier) is reduced to `YYYY-MM` and handled the same way; it is rejected alongside a month or device range, and a full date is never stored. Atomic, one-time completion; retries cannot change stored age data. |
| `registration.recheckDeviceAge` | Authenticated account owner (including age-blocked accounts) after completion. Requires `expectedUserId` to match the session so delayed responses cannot affect another account. Accepts a client-reported device range: may graduate a teen band to adult, replace a birth month, or apply/lift an age block. Never moves an adult account to the teen band: a teen range on an adult account blocks it (`teen_on_adult_account`). Never sets or clears a legacy `birthDate`, never accepts a month, and skips users who have one. |
