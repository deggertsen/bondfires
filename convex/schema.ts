import { authTables } from '@convex-dev/auth/server'
import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'
import { missedPushKind, missedPushOutcome } from './lib/missedPush'

const subscriptionTier = v.union(
  v.literal('free'),
  v.literal('plus'),
  v.literal('premium'),
  v.literal('pro'),
)

// Per-emoji reaction counts, highest first, only emojis with a count above
// zero. Maintained with the reaction rows (see lib/videoReactions.ts).
const reactionCounts = v.array(v.object({ emoji: v.string(), count: v.number() }))

const storePlatform = v.union(v.literal('ios'), v.literal('android'))
const storeEntitlementStatus = v.union(
  v.literal('pending_verification'),
  v.literal('active'),
  v.literal('trialing'),
  v.literal('past_due'),
  v.literal('canceled'),
  v.literal('expired'),
)
const storeVerificationStatus = v.union(
  v.literal('pending'),
  v.literal('verified'),
  v.literal('failed'),
  v.literal('refunded'),
)
const storeLifecycleState = v.union(
  v.literal('pending'),
  v.literal('active'),
  v.literal('trialing'),
  v.literal('grace_period'),
  v.literal('billing_retry'),
  v.literal('canceled'),
  v.literal('paused'),
  v.literal('on_hold'),
  v.literal('expired'),
  v.literal('refunded'),
  v.literal('revoked'),
)
const userGender = v.union(v.literal('male'), v.literal('female'), v.literal('other'))
const ageBand = v.union(v.literal('teen'), v.literal('adult'))
const campAccessVisibilityMode = v.union(v.literal('hide'), v.literal('gate'))
const adminAuditTargetType = v.union(
  v.literal('camp'),
  v.literal('user'),
  v.literal('bondfire'),
  v.literal('response'),
  v.literal('purchase'),
  v.literal('report'),
  v.literal('config'),
)
const moderationStatus = v.union(
  v.literal('pending_review'),
  v.literal('approved'),
  v.literal('removed'),
)

const campRules = v.object({
  access: v.object({
    gender: v.optional(
      v.object({
        value: v.union(v.literal('male'), v.literal('female'), v.literal('any')),
        visibilityMode: campAccessVisibilityMode,
      }),
    ),
    allowedTiers: v.optional(
      v.object({
        value: v.array(subscriptionTier),
        visibilityMode: v.union(v.literal('hide'), v.literal('gate')),
      }),
    ),
    inviteOnly: v.optional(
      v.object({
        value: v.boolean(),
        visibilityMode: campAccessVisibilityMode,
      }),
    ),
    minAge: v.optional(
      v.object({
        value: v.number(),
        visibilityMode: campAccessVisibilityMode,
      }),
    ),
    maxAge: v.optional(
      v.object({
        value: v.number(),
        visibilityMode: campAccessVisibilityMode,
      }),
    ),
  }),
  participation: v.object({
    maxDurationMs: v.optional(v.number()),
    maxResponses: v.optional(v.number()),
  }),
  advisory: v.object({
    guidelines: v.optional(v.array(v.string())),
    requiresTradeTags: v.optional(v.boolean()),
  }),
})

const kindlingLedger = () =>
  defineTable({
    userId: v.id('users'),
    type: v.union(
      v.literal('monthly_grant'),
      v.literal('iap_purchase'),
      v.literal('monthly_consumption'),
      v.literal('slot_credit'),
      v.literal('refund'),
      v.literal('grace_period_entry'),
      v.literal('reactivation'),
      v.literal('member_claim'),
    ),
    amount: v.number(), // positive = credit, negative = debit
    campId: v.optional(v.id('camps')),
    periodStart: v.optional(v.number()),
    periodEnd: v.optional(v.number()),
    metadata: v.optional(v.any()),
    createdAt: v.number(),
  })
    .index('by_user', ['userId', 'createdAt'])
    .index('by_type', ['type', 'createdAt'])
    .index('by_camp', ['campId', 'createdAt'])
    .index('by_user_camp', ['userId', 'campId'])

export default defineSchema({
  // Include auth tables from @convex-dev/auth
  ...authTables,

  // Provider tokens are server-only and never part of a public user profile.
  oauthCredentials: defineTable({ userId: v.id('users'), refreshToken: v.string() }).index(
    'by_user',
    ['userId'],
  ),

  // Users table - extends auth with profile info
  users: defineTable({
    // Auth fields (managed by @convex-dev/auth)
    email: v.optional(v.string()),
    emailVerified: v.optional(v.boolean()),
    emailVerificationTime: v.optional(v.number()), // Timestamp when email was verified

    // Profile fields
    name: v.optional(v.string()),
    firstName: v.optional(v.string()),
    lastName: v.optional(v.string()),
    displayName: v.optional(v.string()),
    photoUrl: v.optional(v.string()),
    photoStorageId: v.optional(v.id('_storage')),
    gender: userGender,
    registrationPending: v.optional(v.boolean()),
    birthDate: v.optional(v.string()), // ISO date string (YYYY-MM-DD), private. Legacy full dates only.
    // Month/year fallback (YYYY-MM) collected only when the device gives no
    // age range. Private. New registrations never store a full birth date.
    birthMonth: v.optional(v.string()),
    // Which input currently decides the age band (see agePolicy.ts). Device
    // sources are client-reported OS signals, the same trust level as a
    // client-sent birth date; they are not identity verification.
    ageSource: v.optional(
      v.union(
        v.literal('birth_date'),
        v.literal('birth_month'),
        v.literal('apple_declared_age_range'),
        v.literal('play_age_signals'),
      ),
    ),
    // Band mapped from the last eligible device range. Set only for device sources.
    deviceAgeBand: v.optional(ageBand),
    deviceAgeCheckedAt: v.optional(v.number()),
    // Set when a later device range reported someone under 13, or 13-17 on an
    // adult account. The account is kept but cannot use the app and never
    // re-enters registration.
    ageBlockedAt: v.optional(v.number()),
    // Why the account is blocked. `teen_on_adult_account`: the device reported
    // 13-17 on an adult account, which never moves to the teen band. Missing on
    // a blocked account means under 13.
    ageBlockedReason: v.optional(
      v.union(v.literal('under_13'), v.literal('teen_on_adult_account')),
    ),
    // Opaque UUID sent to StoreKit/Play Billing to bind new purchases to this
    // authenticated account. It is never accepted as proof without a verified
    // store response containing the same value.
    storeAccountToken: v.optional(v.string()),

    // Stats (denormalized for performance)
    bondfireCount: v.optional(v.number()),
    responseCount: v.optional(v.number()),
    totalViews: v.optional(v.number()),

    // Pinned bondfires (max 8)
    pinnedBondfireIds: v.optional(v.array(v.id('bondfires'))),

    // Metadata
    createdAt: v.optional(v.number()),
    updatedAt: v.optional(v.number()),

    // Admin flags
    isAdmin: v.optional(v.boolean()),
    role: v.optional(v.union(v.literal('admin'), v.literal('user'))),

    // Trust & safety. Missing moderationStatus is treated as active for
    // backwards compatibility with accounts created before moderation launch.
    moderationStatus: v.optional(v.union(v.literal('active'), v.literal('suspended'))),
    suspendedAt: v.optional(v.number()),
    suspensionReason: v.optional(v.string()),

    // Versioned acceptance is required server-side before creating UGC.
    acceptedTermsVersion: v.optional(v.string()),
    acceptedCommunityGuidelinesVersion: v.optional(v.string()),
    legalAcceptedAt: v.optional(v.number()),
    aiConsent: v.optional(
      v.object({
        enabled: v.boolean(),
        version: v.number(),
        revision: v.number(),
        updatedAt: v.number(),
      }),
    ),

    // Admin-forced subscription tier override for QA and app review.
    // When set, this overrides any store-based subscription in entitlements.
    forcedTier: v.optional(subscriptionTier),

    // UI theme preference ("system" | "light" | "dark")
    themePreference: v.optional(
      v.union(v.literal('system'), v.literal('light'), v.literal('dark')),
    ),

    // Last app open/foreground (heartbeat from the client, throttled).
    // Kill switch for 72h re-engagement nudges — see convex/digest.ts.
    lastActiveAt: v.optional(v.number()),

    // Set before account-deletion work begins. Sessions are revoked in the
    // same transaction, while this tombstone prevents a partially deleted
    // account from being treated as active if an old access token is replayed.
    accountDeletionStatus: v.optional(
      v.union(v.literal('requested'), v.literal('processing'), v.literal('retrying')),
    ),
    accountDeletionRequestedAt: v.optional(v.number()),

    // Per-category push preferences, enforced server-side in sendToUser
    // (convex/sendNotification.ts). Missing field/keys mean enabled.
    // Account-critical notifications (camp lifecycle) always send.
    notificationPrefs: v.optional(
      v.object({
        // New camp bondfires + live notifications
        recordingActivity: v.optional(v.boolean()),
        // Responses to bondfires you've participated in
        responses: v.optional(v.boolean()),
        // Daily digest + 72h nudge
        reminders: v.optional(v.boolean()),
        // Bondfire invites, access requests/approvals
        invitesAndMembership: v.optional(v.boolean()),
        // Hearth bondfires, responses, joins (default on by design)
        hearth: v.optional(v.boolean()),
        // Local hour (0-23) the daily digest window opens. Default 17.
        digestWindowHour: v.optional(v.number()),
      }),
    ),
  })
    .index('email', ['email']) // Required by @convex-dev/auth (must be named exactly 'email')
    .index('by_role', ['role'])
    .index('by_moderation_status', ['moderationStatus', 'createdAt'])
    .index('by_is_admin', ['isAdmin'])
    .index('by_created', ['createdAt'])
    .searchIndex('search_email', { searchField: 'email' }),

  // Audit log for admin-forced subscription tier changes
  tierAuditLog: defineTable({
    action: v.union(v.literal('set'), v.literal('cleared')),
    targetUserId: v.id('users'),
    targetEmail: v.string(),
    tier: v.optional(subscriptionTier),
    adminUserId: v.id('users'),
    adminEmail: v.string(),
    timestamp: v.number(),
  })
    .index('by_target', ['targetUserId'])
    .index('by_admin', ['adminUserId']),

  // Camps - rule-governed spaces where bondfires live
  camps: defineTable({
    slug: v.string(),
    name: v.string(),
    theme: v.optional(v.string()),
    purpose: v.string(),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
    defaultPrompt: v.optional(v.string()),
    // Migration step: accept both old flat format and new nested format.
    // After running camps:resetAndReseed, this should be locked to campRules only.
    rules: campRules,
    nameOverride: v.optional(v.string()), // Private camp custom name override
    ownerDisplayName: v.optional(v.string()), // Denormalized owner display name at camp creation
    crisisBroadcast: v.optional(v.boolean()),
    welcomeBroadcast: v.optional(v.boolean()),
    access: v.union(v.literal('open'), v.literal('approval'), v.literal('invite')),
    // Optional only for a zero-downtime rollout. Missing legacy rows are adult-only.
    ageBand: v.optional(ageBand),
    status: v.union(
      v.literal('active'),
      v.literal('frozen'),
      v.literal('grace'),
      v.literal('inactive'),
      v.literal('archived'),
    ),
    frozenAt: v.optional(v.number()),
    reclaimDeadline: v.optional(v.number()),
    gracePeriodStart: v.optional(v.number()),
    gracePeriodEnd: v.optional(v.number()),
    archivedAt: v.optional(v.number()),
    // Optional until the production backfill has run; all new writes set this.
    ownerId: v.optional(v.id('users')),
    bondfireCount: v.optional(v.number()),
    activeMemberCount: v.optional(v.number()),
    isLaunchCamp: v.optional(v.boolean()),
    coverImageUrl: v.optional(v.string()),
    coverImageStorageId: v.optional(v.id('_storage')),
    accentColor: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_slug', ['slug'])
    .index('by_owner', ['ownerId', 'createdAt'])
    .index('by_status_archived', ['status', 'archivedAt'])
    .index('by_status_created', ['status', 'createdAt']),

  // Camp membership, notification preferences, and moderation roles
  campMembers: defineTable({
    userId: v.id('users'),
    campId: v.id('camps'),
    role: v.union(v.literal('owner'), v.literal('moderator'), v.literal('member')),
    status: v.union(
      v.literal('pending'),
      v.literal('active'),
      v.literal('banned'),
      v.literal('rejected'),
    ),
    muted: v.boolean(),
    moderationReason: v.optional(v.string()),
    joinedAt: v.optional(v.number()),
    requestedAt: v.optional(v.number()),
    approvedAt: v.optional(v.number()),
    rejectedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId', 'status'])
    .index('by_camp', ['campId', 'createdAt'])
    .index('by_user_camp', ['userId', 'campId'])
    .index('by_camp_status', ['campId', 'status'])
    .index('by_camp_status_role', ['campId', 'status', 'role']),

  // Unified invite codes for all invite types.
  inviteCodes: defineTable({
    code: v.string(),
    parentType: v.union(
      v.literal('bondfire'),
      v.literal('personal-bondfire'),
      v.literal('camp'),
      v.literal('family-connection'),
    ),
    parentId: v.string(), // bondfire or camp ID (stored as string since it can be either type)
    uses: v.number(),
    maxUses: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
    createdBy: v.id('users'),
    createdAt: v.number(),
  })
    .index('by_code', ['code'])
    .index('by_parent', ['parentType', 'parentId', 'createdAt'])
    .index('by_created_by', ['createdBy', 'createdAt'])
    .index('by_created_by_type', ['createdBy', 'parentType', 'createdAt'])
    .index('by_expires_at', ['expiresAt']),

  inviteClaims: defineTable({
    inviteCodeId: v.optional(v.id('inviteCodes')),
    bondfireId: v.optional(v.id('bondfires')),
    campId: v.optional(v.id('camps')),
    senderId: v.id('users'),
    claimerId: v.id('users'),
    source: v.union(v.literal('direct'), v.literal('code'), v.literal('camp')),
    seen: v.boolean(),
    dismissed: v.boolean(),
    createdAt: v.number(),
  })
    .index('by_claimer', ['claimerId', 'createdAt'])
    .index('by_sender', ['senderId', 'createdAt'])
    .index('by_sender_claimer', ['senderId', 'claimerId', 'createdAt'])
    .index('by_claimer_unseen', ['claimerId', 'seen', 'dismissed'])
    .index('by_bondfire_claimer', ['bondfireId', 'claimerId'])
    .index('by_camp_claimer', ['campId', 'claimerId'])
    .index('by_invite_code', ['inviteCodeId', 'claimerId']),

  // Transactional fixed-window abuse controls. User subjects are separately
  // indexed so account deletion can remove their enforcement metadata.
  abuseRateLimits: defineTable({
    key: v.string(),
    subjectType: v.literal('user'),
    subjectId: v.id('users'),
    category: v.string(),
    count: v.number(),
    windowStartedAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_key', ['key'])
    .index('by_subject', ['subjectType', 'subjectId'])
    .index('by_updated_at', ['updatedAt']),

  notifications: defineTable({
    userId: v.id('users'),
    bondfireId: v.optional(v.id('bondfires')),
    type: v.string(),
    title: v.string(),
    body: v.string(),
    data: v.any(),
    read: v.boolean(),
    createdAt: v.number(),
  })
    .index('by_user', ['userId', 'createdAt'])
    .index('by_user_unread', ['userId', 'read', 'createdAt'])
    .index('by_bondfire', ['bondfireId', 'createdAt']),

  // Store subscription state. Client sync only records pending receipts; entitlement helpers
  // count active/trialing rows after server-side store validation marks them verified.
  subscriptions: defineTable({
    userId: v.id('users'),
    tier: subscriptionTier,
    status: storeEntitlementStatus,
    verificationStatus: v.optional(storeVerificationStatus),
    platform: storePlatform,
    storeProductId: v.string(),
    storeTransactionId: v.optional(v.string()),
    storeOriginalTransactionId: v.optional(v.string()),
    storePurchaseToken: v.optional(v.string()),
    currentPeriodEnd: v.optional(v.number()),
    storeState: v.optional(storeLifecycleState),
    willRenew: v.optional(v.boolean()),
    storeEnvironment: v.optional(v.string()),
    lastStoreEventAt: v.optional(v.number()),
    lastStoreSyncAt: v.optional(v.number()),
    lastStoreReadStartedAt: v.optional(v.number()),
    replacedByStorePurchaseToken: v.optional(v.string()),
    nextStoreSyncAt: v.optional(v.number()),
    storeSyncFailureCount: v.optional(v.number()),
    lastStoreSyncErrorCode: v.optional(v.string()),
    verifiedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId', 'status'])
    .index('by_store_transaction', ['storeOriginalTransactionId'])
    .index('by_store_purchase_token', ['storePurchaseToken'])
    .index('by_next_store_sync', ['nextStoreSyncAt'])
    .index('by_verification_next_sync', [
      'verificationStatus',
      'replacedByStorePurchaseToken',
      'nextStoreSyncAt',
    ]),

  // Durable webhook idempotency and operational status. Never stores signed
  // payloads, receipts, transaction IDs, or purchase tokens.
  storeBillingEvents: defineTable({
    eventKey: v.string(),
    platform: storePlatform,
    version: v.string(),
    notificationType: v.string(),
    subtype: v.optional(v.string()),
    subjectHash: v.optional(v.string()),
    status: v.union(
      v.literal('processing'),
      v.literal('processed'),
      v.literal('failed'),
      v.literal('ignored'),
    ),
    attempts: v.number(),
    receivedAt: v.number(),
    lastAttemptAt: v.number(),
    processedAt: v.optional(v.number()),
    lastErrorCode: v.optional(v.string()),
  })
    .index('by_event_key', ['eventKey'])
    .index('by_received', ['receivedAt'])
    .index('by_status_received', ['status', 'receivedAt'])
    .index('by_platform_received', ['platform', 'receivedAt']),

  // Immutable ledger of all camp kindling movements. The table and slot_credit
  // type names are retained for existing production data.
  // Balance is always computed from this table, never stored.
  campSlotTransactions: kindlingLedger(),
  appleSandboxKindling: kindlingLedger(),

  // No sandbox identifiers, test credits or subscription statuses in the
  // production purchase tables, deletion tombstones or reporting indexes.
  appleSandboxPurchases: defineTable({
    userId: v.id('users'),
    kind: v.union(v.literal('subscription'), v.literal('consumable')),
    originalId: v.string(),
    transactionId: v.string(),
    storeProductId: v.string(),
    tier: subscriptionTier,
    status: storeEntitlementStatus,
    storeState: storeLifecycleState,
    currentPeriodEnd: v.optional(v.number()),
    willRenew: v.boolean(),
    readStartedAt: v.number(),
    lastEventAt: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index('by_user', ['userId', 'kind'])
    .index('by_original', ['originalId']),

  // Tracks IAP consumable purchases from stores (kindling packs).
  consumablePurchases: defineTable({
    userId: v.id('users'),
    platform: storePlatform,
    storeProductId: v.string(),
    storeTransactionId: v.optional(v.string()),
    storeOriginalTransactionId: v.optional(v.string()),
    storePurchaseToken: v.optional(v.string()),
    quantity: v.number(), // how many kindling purchased
    verificationStatus: storeVerificationStatus,
    verifiedAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_verification_status_created', ['verificationStatus', 'createdAt'])
    .index('by_transaction', ['storeTransactionId'])
    .index('by_store_transaction', ['storeOriginalTransactionId'])
    .index('by_store_purchase_token', ['storePurchaseToken']),

  // Hearths — user-owned containers for private, participant-gated fires.
  personalCamps: defineTable({
    publicId: v.string(),
    ownerId: v.id('users'),
    name: v.string(),
    status: v.union(v.literal('active'), v.literal('frozen')),
    // The owner's current age band selects their active Hearth container.
    // Individual fires may include an explicitly connected family member.
    ageBand: v.optional(ageBand),
    frozenAt: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_public_id', ['publicId'])
    .index('by_owner', ['ownerId', 'createdAt'])
    .index('by_owner_status', ['ownerId', 'status', 'createdAt']),

  // Membership in personal bondfires
  personalBondfireParticipants: defineTable({
    bondfireId: v.id('bondfires'),
    userId: v.id('users'),
    status: v.union(v.literal('active'), v.literal('left'), v.literal('removed')),
    joinedAt: v.number(),
    leftAt: v.optional(v.number()),
    removedAt: v.optional(v.number()),
    removedBy: v.optional(v.id('users')),
    // Cross-age access is tied to the exact accepted relationship grant. A
    // revoked connection never becomes valid again if a new one is created.
    familyConnectionId: v.optional(v.id('familyConnections')),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_bondfire', ['bondfireId', 'joinedAt'])
    .index('by_bondfire_status', ['bondfireId', 'status', 'joinedAt'])
    .index('by_bondfire_user', ['bondfireId', 'userId'])
    .index('by_user', ['userId', 'joinedAt'])
    .index('by_user_status', ['userId', 'status', 'joinedAt'])
    .index('by_removed_by', ['removedBy', 'createdAt'])
    .index('by_family_connection_status', ['familyConnectionId', 'status', 'joinedAt']),

  // Explicit, mutually accepted private relationships used only to authorize
  // cross-age Hearth participation. "Family" is user-declared; Bondfires does
  // not claim to verify a legal or biological relationship.
  familyConnections: defineTable({
    pairKey: v.string(),
    firstUserId: v.id('users'),
    secondUserId: v.id('users'),
    status: v.union(v.literal('active'), v.literal('revoked')),
    initiatedBy: v.id('users'),
    acceptedBy: v.id('users'),
    sourceBondfireId: v.id('bondfires'),
    sourceInviteCodeId: v.id('inviteCodes'),
    acceptedAt: v.number(),
    revokedAt: v.optional(v.number()),
    revokedBy: v.optional(v.id('users')),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_pair_status', ['pairKey', 'status', 'createdAt'])
    .index('by_first_status', ['firstUserId', 'status', 'createdAt'])
    .index('by_second_status', ['secondUserId', 'status', 'createdAt']),

  // Invite codes for personal bondfires
  // REMOVED — replaced by inviteCodes table

  // Reconciliation audit log for daily kindling balance checks and refunds.
  reconciliationLog: defineTable({
    severity: v.union(v.literal('info'), v.literal('warning'), v.literal('error')),
    category: v.string(), // e.g. 'orphaned_credit', 'unverified_purchase', 'balance_drift', 'duplicate_transaction', 'refund'
    message: v.string(),
    userId: v.optional(v.id('users')),
    purchaseId: v.optional(v.id('consumablePurchases')),
    transactionId: v.optional(v.string()), // store transaction ID
    metadata: v.optional(v.any()),
    createdAt: v.number(),
  })
    .index('by_category', ['category', 'createdAt'])
    .index('by_user', ['userId', 'createdAt'])
    .index('by_created', ['createdAt']),

  // Admin audit log — tracks all admin moderation & management actions.
  adminAuditLog: defineTable({
    adminId: v.id('users'),
    // Set for moderation actions so account erasure can remove every audit
    // row directly associated with the subject, regardless of target type.
    subjectUserId: v.optional(v.id('users')),
    action: v.union(
      v.literal('manual_refund'),
      v.literal('camp_archive'),
      v.literal('camp_unarchive'),
      v.literal('member_ban'),
      v.literal('member_remove'),
      v.literal('report_resolve'),
      v.literal('report_dismiss'),
      v.literal('public_config_update'),
      v.literal('content_approve'),
      v.literal('content_remove'),
      v.literal('content_restore'),
      v.literal('user_suspend'),
      v.literal('user_reactivate'),
    ),
    targetType: adminAuditTargetType,
    targetId: v.string(),
    metadata: v.optional(
      v.object({
        reason: v.optional(v.string()),
        amount: v.optional(v.number()),
        previousStatus: v.optional(v.string()),
        campName: v.optional(v.string()),
        membershipId: v.optional(v.id('campMembers')),
        purchaseId: v.optional(v.id('consumablePurchases')),
        reportId: v.optional(v.id('reports')),
        previousVersion: v.optional(v.string()),
        newVersion: v.optional(v.string()),
        previousUpdatePriority: v.optional(v.string()),
        newUpdatePriority: v.optional(v.string()),
      }),
    ),
    createdAt: v.number(),
  })
    .index('by_admin', ['adminId', 'createdAt'])
    .index('by_subject_user', ['subjectUserId', 'createdAt'])
    .index('by_target', ['targetType', 'targetId'])
    .index('by_action', ['action', 'createdAt'])
    .index('by_admin_action', ['adminId', 'action', 'createdAt'])
    .index('by_created', ['createdAt']),

  // Bondfires - main video posts
  bondfires: defineTable({
    // Creator reference
    userId: v.id('users'),
    creatorName: v.optional(v.string()), // Denormalized for display
    campId: v.optional(v.id('camps')),
    personalCampId: v.optional(v.id('personalCamps')),
    title: v.optional(v.string()),
    frozen: v.optional(v.boolean()),
    moderationStatus: v.optional(moderationStatus),
    moderationReason: v.optional(v.string()),
    moderatedAt: v.optional(v.number()),
    moderatedBy: v.optional(v.id('users')),

    // Pre-recording draft lifecycle (Hearth invite-first flow). 'draft' =
    // created from the pre-recording invite screen, no recording yet; 'live' =
    // recording started/attached. undefined = legacy rows, implicitly live.
    status: v.optional(v.union(v.literal('draft'), v.literal('live'))),
    // 24h cleanup deadline set at draft creation. Intentionally kept after
    // activation (only status gates the cleanup cron) so cancel/error paths
    // can revert to 'draft' without recomputing it.
    draftExpiresAt: v.optional(v.number()),

    // Video storage
    videoStatus: v.optional(
      v.union(
        v.literal('pending'),
        v.literal('waiting_for_upload'),
        v.literal('processing'),
        v.literal('live'),
        v.literal('ready'),
        v.literal('errored'),
        // Live asset failed (or never arrived) but a local backup may still
        // recover the recording. Give-up cron → errored/delete after 7 days.
        v.literal('awaiting_recovery'),
      ),
    ),
    segmentRecordingId: v.optional(v.id('segmentRecordings')),
    recordingStopped: v.optional(v.boolean()),
    captionsReadyAt: v.optional(v.number()),
    liveSessionId: v.optional(v.id('liveSessions')),
    muxUploadId: v.optional(v.string()),
    muxCompletionCheckStartedAt: v.optional(v.number()),
    muxAssetId: v.optional(v.string()),
    muxPlaybackId: v.optional(v.string()),
    muxPlaybackPolicy: v.optional(v.union(v.literal('public'), v.literal('signed'))),
    muxAssetStatus: v.optional(v.string()),
    muxAspectRatio: v.optional(v.string()),
    muxMaxResolution: v.optional(v.string()),
    muxLiveStreamId: v.optional(v.string()),
    muxLivePlaybackId: v.optional(v.string()),

    // Video metadata
    durationMs: v.optional(v.number()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    recordedAt: v.optional(v.number()),

    // Content metadata
    tags: v.optional(v.array(v.string())),
    metadata: v.optional(v.any()), // Extensible JSON metadata
    expiresAt: v.optional(v.number()),

    // AI-generated content (see ai.ts). Kept separate from user-set title/tags
    // so regeneration never clobbers what a user typed. Full transcripts live
    // in videoTranscripts, not here — these fields ride along in feed queries.
    summary: v.optional(v.string()),
    aiTags: v.optional(v.array(v.string())),
    aiTitle: v.optional(v.string()),

    // Stats
    videoCount: v.number(), // Total videos including responses (for feed ordering)
    viewCount: v.optional(v.number()),

    // Reaction summaries. The first three are the spark video's own reactions;
    // the thread* fields roll up the spark and every response. Absent means zero.
    reactionTotal: v.optional(v.number()),
    reactionCounts: v.optional(reactionCounts),
    lastReactionAt: v.optional(v.number()),
    threadReactionTotal: v.optional(v.number()),
    threadReactionCounts: v.optional(reactionCounts),
    threadLastReactionAt: v.optional(v.number()),
    threadLastReactorId: v.optional(v.id('users')),
    // max(createdAt, playable response createdAt). Membership rows copy it so
    // My Fires can page by activity without scanning every candidate thread.
    threadLastActivityAt: v.optional(v.number()),

    // Timestamps
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    // Primary feed ordering: video_count ASC (prioritize newer/smaller bondfires)
    .index('by_video_count', ['videoCount', 'createdAt'])
    // User's bondfires
    .index('by_user', ['userId', 'createdAt'])
    // Recent bondfires
    .index('by_created', ['createdAt'])
    .index('by_camp', ['campId', 'createdAt'])
    .index('by_personal_camp', ['personalCampId', 'createdAt'])
    .index('by_expires_at', ['expiresAt'])
    .index('by_mux_upload', ['muxUploadId'])
    .index('by_mux_asset', ['muxAssetId'])
    .index('by_live_stream', ['muxLiveStreamId'])
    .index('by_moderation_status', ['moderationStatus', 'createdAt'])
    .index('by_moderation_video_status', ['moderationStatus', 'videoStatus', 'createdAt'])
    .index('by_moderated_by', ['moderatedBy', 'moderatedAt'])
    // Reconciliation: find records stuck in a non-terminal video status
    .index('by_video_status', ['videoStatus', 'updatedAt'])
    // Draft cleanup cron: expired drafts ordered by deadline
    .index('by_status', ['status', 'draftExpiresAt']),

  // Bondfire Videos - response videos to bondfires
  bondfireVideos: defineTable({
    // References
    bondfireId: v.id('bondfires'),
    userId: v.id('users'),
    creatorName: v.optional(v.string()), // Denormalized for display
    moderationStatus: v.optional(moderationStatus),
    moderationReason: v.optional(v.string()),
    moderatedAt: v.optional(v.number()),
    moderatedBy: v.optional(v.id('users')),

    // Position in the bondfire sequence
    sequenceNumber: v.number(),

    // Video storage
    videoStatus: v.optional(
      v.union(
        v.literal('pending'),
        v.literal('waiting_for_upload'),
        v.literal('processing'),
        v.literal('live'),
        v.literal('ready'),
        v.literal('errored'),
        v.literal('awaiting_recovery'),
      ),
    ),
    segmentRecordingId: v.optional(v.id('segmentRecordings')),
    recordingStopped: v.optional(v.boolean()),
    captionsReadyAt: v.optional(v.number()),
    liveSessionId: v.optional(v.id('liveSessions')),
    muxUploadId: v.optional(v.string()),
    muxCompletionCheckStartedAt: v.optional(v.number()),
    muxAssetId: v.optional(v.string()),
    muxPlaybackId: v.optional(v.string()),
    muxPlaybackPolicy: v.optional(v.union(v.literal('public'), v.literal('signed'))),
    muxAssetStatus: v.optional(v.string()),
    muxAspectRatio: v.optional(v.string()),
    muxMaxResolution: v.optional(v.string()),
    muxLiveStreamId: v.optional(v.string()),
    muxLivePlaybackId: v.optional(v.string()),

    // Video metadata
    durationMs: v.optional(v.number()),
    width: v.optional(v.number()),
    height: v.optional(v.number()),

    // Content metadata
    tags: v.optional(v.array(v.string())),
    metadata: v.optional(v.any()),
    expiresAt: v.optional(v.number()),

    // AI-generated content (see ai.ts)
    summary: v.optional(v.string()),
    aiTags: v.optional(v.array(v.string())),

    // Set when this response was counted into bondfire.videoCount and
    // user.responseCount (see responseCounts.ts). Single source of truth for
    // idempotent count/uncount across webhooks, reapers, and cancels.
    countedAt: v.optional(v.number()),

    // This response's own reaction summary. Absent means zero.
    reactionTotal: v.optional(v.number()),
    reactionCounts: v.optional(reactionCounts),
    lastReactionAt: v.optional(v.number()),

    // Timestamps
    createdAt: v.number(),
  })
    // Get all videos for a bondfire in order
    .index('by_bondfire', ['bondfireId', 'sequenceNumber'])
    .index('by_bondfire_user', ['bondfireId', 'userId'])
    .index('by_bondfire_created', ['bondfireId', 'createdAt'])
    .index('by_bondfire_video_status', ['bondfireId', 'videoStatus'])
    // User's response videos
    .index('by_user', ['userId', 'createdAt'])
    .index('by_expires_at', ['expiresAt'])
    .index('by_mux_upload', ['muxUploadId'])
    .index('by_mux_asset', ['muxAssetId'])
    .index('by_live_stream', ['muxLiveStreamId'])
    .index('by_moderation_status', ['moderationStatus', 'createdAt'])
    .index('by_moderation_video_status', ['moderationStatus', 'videoStatus', 'createdAt'])
    .index('by_moderated_by', ['moderatedBy', 'moderatedAt'])
    // Reconciliation: find records stuck in a non-terminal video status
    .index('by_video_status', ['videoStatus', 'createdAt']),

  // Transcript metadata. Bodies live in transcriptChunks once textChars is set,
  // so sweeps and caption-track lookups do not reread the text. Legacy rows still
  // carry inline text until the daily sweep moves them. Exactly one of
  // bondfireId/bondfireVideoId is set.
  videoTranscripts: defineTable({
    bondfireId: v.optional(v.id('bondfires')),
    bondfireVideoId: v.optional(v.id('bondfireVideos')),
    muxAssetId: v.optional(v.string()),
    segmentRecordingId: v.optional(v.id('segmentRecordings')),
    captionsVtt: v.optional(v.string()),
    muxTrackId: v.optional(v.string()),
    languageCode: v.optional(v.string()),
    text: v.string(),
    // Length of the external body. Absent means this row still stores it inline.
    textChars: v.optional(v.number()),
    captionChars: v.optional(v.number()),
    createdAt: v.number(),
  })
    .index('by_bondfire', ['bondfireId'])
    .index('by_bondfire_video', ['bondfireVideoId']),

  // One row per completed transcript window. cursor -1 is a prefix migrated off
  // a legacy videoTranscripts row. Append does not read earlier chunks.
  transcriptChunks: defineTable({
    transcriptId: v.id('videoTranscripts'),
    cursor: v.number(),
    text: v.string(),
    vtt: v.string(),
  }).index('by_transcript_cursor', ['transcriptId', 'cursor']),

  // Per-user read markers for ongoing Bondfire conversations.
  bondfireThreadReads: defineTable({
    userId: v.id('users'),
    bondfireId: v.id('bondfires'),
    lastReadAt: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId', 'updatedAt'])
    .index('by_user_bondfire', ['userId', 'bondfireId'])
    .index('by_bondfire', ['bondfireId']),

  // One row per participant (owner or responder), ordered by thread activity.
  // listMyFires pages this after threadMembershipBackfill finishes. Until then
  // the legacy candidate scan stays in place so history is not hidden.
  threadMemberships: defineTable({
    userId: v.id('users'),
    bondfireId: v.id('bondfires'),
    lastActivityAt: v.number(),
  })
    .index('by_user_activity', ['userId', 'lastActivityAt'])
    .index('by_bondfire', ['bondfireId'])
    .index('by_user_bondfire', ['userId', 'bondfireId']),

  // Profile Close Circle pins. A user can pin up to 8 other participants.
  closeCirclePins: defineTable({
    ownerId: v.id('users'),
    pinnedUserId: v.id('users'),
    order: v.number(),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_owner', ['ownerId', 'order'])
    .index('by_owner_pinned', ['ownerId', 'pinnedUserId'])
    // Reverse lookup: who pinned this user (Close Circle notification copy)
    .index('by_pinned', ['pinnedUserId']),

  // Live Sessions - Mux live broadcasts before they become replay assets
  liveSessions: defineTable({
    userId: v.id('users'),
    bondfireId: v.optional(v.id('bondfires')),
    bondfireVideoId: v.optional(v.id('bondfireVideos')),
    muxLiveStreamId: v.string(),
    muxLivePlaybackId: v.optional(v.string()),
    muxActiveAssetId: v.optional(v.string()),
    muxRecentAssetId: v.optional(v.string()),
    muxRecordedAssetId: v.optional(v.string()),
    // Set only after the native publisher confirms its on-device MP4 sink.
    // Server failure paths use this to avoid promising recovery where no file exists.
    localBackupAvailable: v.optional(v.boolean()),
    transport: v.optional(v.union(v.literal('rtmps'), v.literal('srt'))),
    latencyMode: v.optional(v.union(v.literal('standard'), v.literal('reduced'), v.literal('low'))),
    status: v.union(
      v.literal('created'),
      v.literal('starting'),
      v.literal('live'),
      v.literal('ending'),
      v.literal('ended'),
      v.literal('errored'),
    ),
    startedAt: v.optional(v.number()),
    endedAt: v.optional(v.number()),
    errorMessage: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId', 'createdAt'])
    .index('by_mux_live_stream', ['muxLiveStreamId'])
    .index('by_status', ['status', 'updatedAt']),

  muxWebhookEvents: defineTable({
    eventId: v.string(),
    eventType: v.string(),
    createdAt: v.number(),
  })
    .index('by_event_id', ['eventId'])
    .index('by_created_at', ['createdAt']),

  // Watch Events - video analytics
  watchEvents: defineTable({
    userId: v.id('users'),

    // Video reference - can be bondfire or bondfireVideo
    videoType: v.union(v.literal('bondfire'), v.literal('response')),
    videoId: v.string(), // ID of bondfire or bondfireVideo

    // Event details
    eventType: v.union(
      v.literal('start'),
      v.literal('milestone_25'),
      v.literal('milestone_50'),
      v.literal('milestone_75'),
      v.literal('complete'),
    ),
    positionMs: v.number(), // Position when event occurred
    durationMs: v.optional(v.number()), // Total video duration
    // Missing on legacy events, which retain the old any-event watched rule.
    completionRequired: v.optional(v.boolean()),

    // Timestamp
    createdAt: v.number(),
  })
    .index('by_user', ['userId', 'createdAt'])
    .index('by_video', ['videoId', 'createdAt'])
    .index('by_user_video', ['userId', 'videoId'])
    .index('by_user_video_event', ['userId', 'videoId', 'eventType']),

  // Device Tokens - for push notifications
  deviceTokens: defineTable({
    userId: v.id('users'),

    // Push notification token
    token: v.string(),
    platform: v.union(v.literal('ios'), v.literal('android')),

    // Token type — native APNs/FCM preferred; 'expo' retained for legacy cleanup
    tokenType: v.optional(v.union(v.literal('apns'), v.literal('fcm'), v.literal('expo'))),

    // Repeated ambiguous token failures pause delivery until the device registers again.
    consecutiveTokenFailures: v.optional(v.number()),
    quarantinedAt: v.optional(v.number()),
    // Mutation-allocated ordering; wall-clock timestamps can collide across sends.
    pushAttemptSequence: v.optional(v.number()),
    lastPushResultSequence: v.optional(v.number()),

    // Device identifier (for managing multiple devices per user)
    deviceId: v.optional(v.string()),

    // IANA timezone (e.g. 'America/Denver') for local-time digest delivery
    timezone: v.optional(v.string()),

    // Timestamps
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_user', ['userId'])
    .index('by_token', ['token']),

  // Durable singleton checkpoints for bounded cron continuations. Each job
  // owns one row and replaces stale runs after its lease expires.
  maintenanceJobRuns: defineTable({
    job: v.string(),
    runId: v.string(),
    status: v.union(v.literal('running'), v.literal('complete'), v.literal('failed')),
    cursor: v.optional(v.string()),
    startedAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
    error: v.optional(v.string()),
    pagesProcessed: v.number(),
    stats: v.any(),
  }).index('by_job', ['job']),

  // Push notification deliveries — one row per (recipient, video) push.
  // Powers per-video dedupe (live-start suppresses publish-time sends)
  // and per-thread response throttling (max 1 response push per
  // bondfire per recipient per hour).
  notificationDeliveries: defineTable({
    userId: v.id('users'),
    // bondfireId or bondfireVideoId the push was about
    videoKey: v.string(),
    // bondfireId of the thread, for throttle lookups
    threadKey: v.string(),
    sentAt: v.number(),
  })
    .index('by_video_user', ['videoKey', 'userId'])
    .index('by_user_thread', ['userId', 'threadKey'])
    .index('by_thread', ['threadKey', 'sentAt']),

  // Pushes that reached none of the recipient's devices (no registered
  // token, or every provider send failed). Product state for the in-app
  // "what you missed" digest, not telemetry: holds the group and thread only,
  // never the notification text. Purged after 30 days.
  missedPushLog: defineTable({
    userId: v.id('users'),
    kind: missedPushKind,
    // Push preference category, for diagnostics ('uncategorized' when absent).
    category: v.string(),
    // bondfireId (or campId) the push was about; cooldown key and future deep links.
    threadKey: v.optional(v.string()),
    outcome: missedPushOutcome,
    createdAt: v.number(),
  })
    .index('by_user_createdAt', ['userId', 'createdAt'])
    .index('by_user_kind_thread', ['userId', 'kind', 'threadKey', 'createdAt'])
    .index('by_createdAt', ['createdAt']),

  // Video Reports - for content moderation / child safety compliance
  reports: defineTable({
    // Reporter reference
    reporterUserId: v.id('users'),

    // Exactly one video or user target must be set (enforced in mutation).
    bondfireId: v.optional(v.id('bondfires')),
    bondfireVideoId: v.optional(v.id('bondfireVideos')),
    reportedUserId: v.optional(v.id('users')),

    // Video owner (for quick reference)
    videoOwnerId: v.id('users'),

    // Report category
    category: v.union(
      v.literal('camp_guidelines'),
      v.literal('community_guidelines'),
      v.literal('terms_of_service'),
      v.literal('privacy_policy'),
    ),

    // Sub-category (for community guidelines)
    subCategory: v.optional(
      v.union(
        v.literal('harassment_or_abuse'),
        v.literal('discrimination'),
        v.literal('harmful_content'),
        v.literal('spam_or_solicitation'),
        v.literal('misinformation'),
        v.literal('impersonation'),
        v.literal('pornographic_content'),
        v.literal('child_safety_concern'),
        v.literal('other'),
      ),
    ),

    // Additional comments from reporter (required, min 30 chars enforced in mutation)
    comments: v.string(),

    // Status for moderation workflow
    status: v.union(
      v.literal('pending'),
      v.literal('reviewed'),
      v.literal('resolved'),
      v.literal('dismissed'),
    ),

    // Timestamps
    createdAt: v.number(),
    reviewedAt: v.optional(v.number()),
    reviewedBy: v.optional(v.id('users')),
    moderatorNote: v.optional(v.string()),
    resolutionAction: v.optional(v.string()),
  })
    .index('by_bondfire', ['bondfireId', 'createdAt'])
    .index('by_bondfire_video', ['bondfireVideoId', 'createdAt'])
    .index('by_reporter', ['reporterUserId', 'createdAt'])
    .index('by_status', ['status', 'createdAt'])
    .index('by_video_owner', ['videoOwnerId', 'createdAt'])
    .index('by_reported_user', ['reportedUserId', 'createdAt'])
    .index('by_reviewed_by', ['reviewedBy', 'reviewedAt']),

  // A block is enforced in both directions by server visibility and
  // interaction helpers, even though only the blocker can remove it.
  userBlocks: defineTable({
    blockerId: v.id('users'),
    blockedUserId: v.id('users'),
    createdAt: v.number(),
  })
    .index('by_blocker', ['blockerId', 'createdAt'])
    .index('by_blocked', ['blockedUserId', 'createdAt'])
    .index('by_blocker_blocked', ['blockerId', 'blockedUserId']),

  // Public configuration values exposed via query (no auth required).
  // Use for min-app-version gating, feature flags, etc.
  publicConfig: defineTable({
    key: v.string(),
    value: v.string(),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_key', ['key']),

  // Client telemetry logs from React Native app
  clientLogs: defineTable({
    userId: v.optional(v.id('users')),
    level: v.union(
      v.literal('error'),
      v.literal('warn'),
      v.literal('info'),
      v.literal('breadcrumb'),
    ),
    event: v.string(),
    message: v.string(),
    data: v.optional(v.any()),
    platform: v.union(v.literal('ios'), v.literal('android'), v.literal('server')),
    appVersion: v.optional(v.string()),
    sessionId: v.optional(v.string()),
    retention: v.optional(v.union(v.literal('standard'), v.literal('forensic'))),
    createdAt: v.number(),
    device: v.optional(
      v.object({
        modelName: v.optional(v.string()),
        osVersion: v.optional(v.string()),
        osName: v.optional(v.string()),
        manufacturer: v.optional(v.string()),
        brand: v.optional(v.string()),
      }),
    ),
  })
    .index('by_log_user', ['userId', 'createdAt'])
    .index('by_log_level', ['level', 'createdAt'])
    .index('by_log_event', ['event', 'createdAt'])
    .index('by_log_session', ['sessionId', 'createdAt'])
    .index('by_log_retention_level', ['retention', 'level', 'createdAt']),

  // Fixed-window abuse controls for authenticated client telemetry. Keeping
  // one row per user makes concurrent reservations serialize in Convex.
  clientLogRateLimits: defineTable({
    userId: v.id('users'),
    minuteWindowStartedAt: v.number(),
    minuteCount: v.number(),
    hourWindowStartedAt: v.number(),
    hourCount: v.number(),
  }).index('by_user', ['userId']),

  // Bondfire Invites - in-app invites sent between users
  bondfireInvites: defineTable({
    bondfireId: v.id('bondfires'),
    senderId: v.id('users'),
    recipientId: v.id('users'),
    seen: v.boolean(),
    createdAt: v.number(),
  })
    .index('by_recipient', ['recipientId', 'createdAt'])
    .index('by_bondfire_recipient', ['bondfireId', 'recipientId'])
    .index('by_sender', ['senderId', 'createdAt'])
    .index('by_sender_recipient', ['senderId', 'recipientId', 'createdAt']),

  // Video Reactions — timestamped emoji reactions on VOD videos
  videoReactions: defineTable({
    // Video reference — exactly one must be set (enforced in mutation)
    bondfireId: v.optional(v.id('bondfires')),
    bondfireVideoId: v.optional(v.id('bondfireVideos')),

    // Reactor info (denormalized for playback performance — no joins needed)
    userId: v.id('users'),
    userDisplayName: v.optional(v.string()),
    userPhotoUrl: v.optional(v.string()),

    // Reaction data
    emoji: v.string(), // Unicode emoji character
    timestampMs: v.number(), // Position in the video (ms from start)

    // Timestamps
    createdAt: v.number(),
  })
    .index('by_bondfire', ['bondfireId', 'timestampMs'])
    .index('by_bondfire_video', ['bondfireVideoId', 'timestampMs'])
    .index('by_user_created', ['userId', 'createdAt']),

  // One row per thread whose reaction summaries have a flush scheduled (see
  // lib/videoReactions.ts). Lets a burst of reactions share one summary write.
  reactionSummaryFlushes: defineTable({
    bondfireId: v.id('bondfires'),
    requestedAt: v.number(),
  }).index('by_bondfire', ['bondfireId']),

  // Presence — real-time viewer tracking
  presence: defineTable({
    videoType: v.union(v.literal('bondfire'), v.literal('response')),
    videoId: v.string(), // ID of the specific video (bondfire or bondfireVideo)
    userId: v.id('users'),
    userName: v.string(), // denormalized for query efficiency
    userPhotoUrl: v.optional(v.string()), // denormalized
    lastHeartbeatAt: v.number(),
    createdAt: v.number(),
  })
    .index('by_video', ['videoType', 'videoId'])
    .index('by_video_user', ['videoType', 'videoId', 'userId'])
    .index('by_user', ['userId', 'createdAt'])
    .index('by_heartbeat', ['lastHeartbeatAt']),

  // Receipt identifiers retained without a user/profile reference after
  // deletion. This prevents the same store transaction from being replayed
  // against a new account and supports refund/accounting obligations without
  // retaining the deleted user's Bondfires identity.
  deletedAccountPurchaseRecords: defineTable({
    source: v.union(v.literal('subscription'), v.literal('consumable')),
    platform: storePlatform,
    storeProductId: v.string(),
    storeTransactionId: v.optional(v.string()),
    storeOriginalTransactionId: v.optional(v.string()),
    storePurchaseToken: v.optional(v.string()),
    deletedAt: v.number(),
  })
    .index('by_transaction', ['storeTransactionId'])
    .index('by_original_transaction', ['storeOriginalTransactionId'])
    .index('by_purchase_token', ['storePurchaseToken']),

  // Retention removes the parent and saves its cleanup work in one transaction.
  // These internal-only queues survive scheduler failures and Mux outages.
  retentionCleanupJobs: defineTable({
    kind: v.union(v.literal('bondfire'), v.literal('response'), v.literal('camp')),
    recordId: v.string(),
    stage: v.number(),
    revision: v.number(),
    updatedAt: v.number(),
  }).index('by_updated', ['updatedAt']),

  retentionMedia: defineTable({
    kind: v.union(v.literal('asset'), v.literal('live_stream'), v.literal('direct_upload')),
    externalId: v.string(),
    attempts: v.number(),
    nextAttemptAt: v.number(),
    lastError: v.optional(v.string()),
  })
    .index('by_external', ['kind', 'externalId'])
    .index('by_next_attempt', ['nextAttemptAt']),

  // Persistent, resumable account deletion. The user-facing request revokes
  // sessions immediately; scheduled workers then inventory media, delete it
  // from Mux, and only afterward remove database pointers and the user row.
  accountDeletionJobs: defineTable({
    userId: v.optional(v.id('users')),
    status: v.union(
      v.literal('inventory'),
      v.literal('media'),
      v.literal('database'),
      v.literal('retrying'),
      v.literal('completed'),
    ),
    inventoryStage: v.optional(
      v.union(v.literal('responses'), v.literal('bondfires'), v.literal('live_sessions')),
    ),
    inventoryCursor: v.optional(v.string()),
    cleanupStage: v.optional(v.string()),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    retryPhase: v.optional(
      v.union(v.literal('inventory'), v.literal('media'), v.literal('database')),
    ),
    requestedAt: v.number(),
    updatedAt: v.number(),
    completedAt: v.optional(v.number()),
    profileStorageId: v.optional(v.id('_storage')),
  })
    .index('by_user', ['userId'])
    .index('by_status_updated', ['status', 'updatedAt']),

  accountDeletionContent: defineTable({
    jobId: v.id('accountDeletionJobs'),
    kind: v.union(v.literal('bondfire'), v.literal('response'), v.literal('live_session')),
    recordId: v.string(),
    mediaStatus: v.union(v.literal('pending'), v.literal('inventoried')),
    childCursor: v.optional(v.string()),
    databaseStatus: v.union(v.literal('pending'), v.literal('deleted')),
    cleanupStage: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_job_record', ['jobId', 'kind', 'recordId'])
    .index('by_job_media', ['jobId', 'mediaStatus'])
    .index('by_job_database', ['jobId', 'databaseStatus'])
    .index('by_job_database_kind', ['jobId', 'databaseStatus', 'kind']),

  accountDeletionMedia: defineTable({
    jobId: v.id('accountDeletionJobs'),
    kind: v.union(v.literal('asset'), v.literal('live_stream'), v.literal('direct_upload')),
    externalId: v.string(),
    status: v.union(
      v.literal('pending'),
      v.literal('deleted'),
      v.literal('missing'),
      v.literal('retired'),
    ),
    attempts: v.number(),
    lastError: v.optional(v.string()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_job_external', ['jobId', 'kind', 'externalId'])
    .index('by_job_status', ['jobId', 'status']),
  segmentRecordings: defineTable({
    // Only new uploads started under a grant can use it. Never backfill this.
    aiConsentRevision: v.optional(v.number()),
    userId: v.id('users'),
    localId: v.string(),
    bondfireId: v.optional(v.id('bondfires')),
    responseId: v.optional(v.id('bondfireVideos')),
    status: v.union(v.literal('uploading'), v.literal('ready'), v.literal('cancelled')),
    segmentCount: v.number(),
    duration: v.number(),
    // Legacy inline playlist cache. New writes leave this empty; the array
    // lives on segmentTimelines so auth, receipt, and per-fragment reads do
    // not pull every duration. Cleared once durationsCached is set.
    durations: v.optional(v.array(v.number())),
    // True once segmentTimelines has one duration per fragment. Checked
    // instead of reading the array, including on the daily reconcile pass.
    durationsCached: v.optional(v.boolean()),
    maxDuration: v.number(),
    initChecksum: v.optional(v.string()),
    finalCount: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  })
    .index('by_owner_local', ['userId', 'localId'])
    .index('by_status_created', ['status', 'createdAt'])
    .index('by_updated', ['updatedAt']),
  // Playlist durations, off the hot recording row. One doc per recording.
  segmentTimelines: defineTable({
    recordingId: v.id('segmentRecordings'),
    durations: v.array(v.number()),
  }).index('by_recording', ['recordingId']),
  segmentTranscriptionJobs: defineTable({
    recordingId: v.id('segmentRecordings'),
    status: v.union(
      v.literal('queued'),
      v.literal('running'),
      v.literal('ready'),
      v.literal('failed'),
    ),
    cursor: v.number(),
    // Optional while jobs/actions from before bounded timeline reads finish.
    timing: v.optional(v.object({ index: v.number(), time: v.number() })),
    pendingTiming: v.optional(v.object({ index: v.number(), time: v.number() })),
    attempts: v.number(),
    leaseUntil: v.number(),
    updatedAt: v.number(),
    autoRetriedAt: v.optional(v.number()),
    failureReason: v.optional(v.string()),
    insightsAttempts: v.optional(v.number()),
    insightsStatus: v.optional(
      v.union(v.literal('queued'), v.literal('ready'), v.literal('failed')),
    ),
  })
    .index('by_recording', ['recordingId'])
    .index('by_status_lease', ['status', 'leaseUntil']),
  mediaImports: defineTable({
    recordId: v.union(v.id('bondfires'), v.id('bondfireVideos')),
    muxAssetId: v.string(),
    muxPlaybackId: v.string(),
    status: v.union(v.literal('staging'), v.literal('ready'), v.literal('rollback')),
    manifestChecksum: v.optional(v.string()),
    duration: v.optional(v.number()),
    createdAt: v.number(),
    updatedAt: v.number(),
  }).index('by_record', ['recordId']),
  mediaSegments: defineTable({
    recordingId: v.id('segmentRecordings'),
    index: v.number(),
    duration: v.number(),
    checksum: v.string(),
    size: v.number(),
  }).index('by_recording_index', ['recordingId', 'index']),
})
