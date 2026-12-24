import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import { internalMutation, internalQuery, type QueryCtx, query } from './_generated/server'
import { auth } from './auth'
import {
  boundedReconciliationLimit,
  canClaimStoreEvent,
  isAppleSandboxAccount,
  nextStoreSyncAt,
  usesAppleSandbox,
} from './lib/storeBillingPolicy'

const EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1_000

const platformValidator = v.union(v.literal('ios'), v.literal('android'))

export async function assertDedicatedSandboxAccount(ctx: QueryCtx, user: Doc<'users'>) {
  const userId = user._id
  if (
    !usesAppleSandbox(userId) ||
    user.accountDeletionStatus ||
    user.forcedTier ||
    user.isAdmin ||
    user.role === 'admin'
  )
    throw new Error('Sandbox account unavailable')
  for (const table of ['subscriptions', 'consumablePurchases', 'campSlotTransactions'] as const) {
    if (
      await ctx.db
        .query(table)
        .withIndex('by_user', (q) => q.eq('userId', userId))
        .first()
    )
      throw new Error('Sandbox billing requires a dedicated account')
  }
}

// Operators can preflight an ID before giving a reviewer the login.
export const checkAppleSandboxAccount = internalQuery({
  args: { userId: v.id('users') },
  handler: async (ctx, { userId }) => {
    const user = await ctx.db.get(userId)
    if (!user) throw new Error('Account unavailable')
    await assertDedicatedSandboxAccount(ctx, user)
    return { ready: true }
  },
})

export const setStoreAccountTokenIfMissing = internalMutation({
  args: { userId: v.id('users'), candidate: v.string() },
  handler: async (ctx, args) => {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.candidate)
    ) {
      throw new Error('Invalid store account token')
    }
    const user = await ctx.db.get(args.userId)
    if (!user || user.accountDeletionStatus) throw new Error('Account unavailable')
    if (isAppleSandboxAccount(args.userId)) await assertDedicatedSandboxAccount(ctx, user)
    if (user.storeAccountToken) return user.storeAccountToken
    await ctx.db.patch(args.userId, { storeAccountToken: args.candidate })
    return args.candidate
  },
})

export const getVerificationContext = internalQuery({
  args: {
    userId: v.id('users'),
    kind: v.union(v.literal('subscription'), v.literal('consumable')),
    storeOriginalTransactionId: v.optional(v.string()),
    storePurchaseToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await ctx.db.get(args.userId)
    if (!user || user.accountDeletionStatus) throw new Error('Account unavailable')

    const existing =
      args.kind === 'subscription'
        ? args.storeOriginalTransactionId
          ? (
              await ctx.db
                .query('subscriptions')
                .withIndex('by_store_transaction', (q) =>
                  q.eq('storeOriginalTransactionId', args.storeOriginalTransactionId),
                )
                .collect()
            ).find(
              (record) =>
                record.storeEnvironment !== 'Sandbox' &&
                record.userId === args.userId &&
                (record.verificationStatus === 'verified' ||
                  record.verificationStatus === 'refunded'),
            )
          : args.storePurchaseToken
            ? (
                await ctx.db
                  .query('subscriptions')
                  .withIndex('by_store_purchase_token', (q) =>
                    q.eq('storePurchaseToken', args.storePurchaseToken),
                  )
                  .collect()
              ).find(
                (record) =>
                  record.storeEnvironment !== 'Sandbox' &&
                  record.userId === args.userId &&
                  (record.verificationStatus === 'verified' ||
                    record.verificationStatus === 'refunded'),
              )
            : null
        : args.storeOriginalTransactionId
          ? (
              await ctx.db
                .query('consumablePurchases')
                .withIndex('by_store_transaction', (q) =>
                  q.eq('storeOriginalTransactionId', args.storeOriginalTransactionId),
                )
                .collect()
            ).find(
              (record) =>
                record.userId === args.userId &&
                (record.verificationStatus === 'verified' ||
                  record.verificationStatus === 'refunded'),
            )
          : args.storePurchaseToken
            ? (
                await ctx.db
                  .query('consumablePurchases')
                  .withIndex('by_store_purchase_token', (q) =>
                    q.eq('storePurchaseToken', args.storePurchaseToken),
                  )
                  .collect()
              ).find(
                (record) =>
                  record.userId === args.userId &&
                  (record.verificationStatus === 'verified' ||
                    record.verificationStatus === 'refunded'),
              )
            : null

    return {
      expectedAccountToken: user.storeAccountToken,
      alreadyVerifiedForUser:
        existing?.userId === args.userId &&
        (existing.verificationStatus === 'verified' || existing.verificationStatus === 'refunded'),
    }
  },
})

export const findSubscriptionForStoreSubject = internalQuery({
  args: {
    platform: platformValidator,
    storeOriginalTransactionId: v.optional(v.string()),
    storePurchaseToken: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const subscriptions = args.storeOriginalTransactionId
      ? await ctx.db
          .query('subscriptions')
          .withIndex('by_store_transaction', (q) =>
            q.eq('storeOriginalTransactionId', args.storeOriginalTransactionId),
          )
          .collect()
      : args.storePurchaseToken
        ? await ctx.db
            .query('subscriptions')
            .withIndex('by_store_purchase_token', (q) =>
              q.eq('storePurchaseToken', args.storePurchaseToken),
            )
            .collect()
        : []
    return (
      subscriptions.find(
        (subscription) =>
          subscription.platform === args.platform &&
          subscription.storeEnvironment !== 'Sandbox' &&
          (subscription.verificationStatus === 'verified' ||
            subscription.verificationStatus === 'refunded'),
      ) ?? null
    )
  },
})

export const claimEvent = internalMutation({
  args: {
    eventKey: v.string(),
    platform: platformValidator,
    version: v.string(),
    notificationType: v.string(),
    subtype: v.optional(v.string()),
    subjectHash: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const now = Date.now()
    const existing = await ctx.db
      .query('storeBillingEvents')
      .withIndex('by_event_key', (q) => q.eq('eventKey', args.eventKey))
      .first()
    if (!canClaimStoreEvent(existing, now)) {
      return {
        claimed: false,
        complete: existing?.status === 'processed' || existing?.status === 'ignored',
        attempts: existing?.attempts ?? 0,
      }
    }

    if (existing) {
      await ctx.db.patch(existing._id, {
        status: 'processing',
        attempts: existing.attempts + 1,
        lastAttemptAt: now,
        lastErrorCode: undefined,
      })
    } else {
      await ctx.db.insert('storeBillingEvents', {
        ...args,
        status: 'processing',
        attempts: 1,
        receivedAt: now,
        lastAttemptAt: now,
      })
    }
    return { claimed: true, complete: false, attempts: (existing?.attempts ?? 0) + 1 }
  },
})

export const completeEvent = internalMutation({
  args: { eventKey: v.string(), attempt: v.number(), ignored: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const event = await ctx.db
      .query('storeBillingEvents')
      .withIndex('by_event_key', (q) => q.eq('eventKey', args.eventKey))
      .first()
    if (event?.status !== 'processing' || event.attempts !== args.attempt) return
    await ctx.db.patch(event._id, {
      status: args.ignored ? 'ignored' : 'processed',
      processedAt: Date.now(),
      lastErrorCode: undefined,
    })
  },
})

export const failEvent = internalMutation({
  args: { eventKey: v.string(), attempt: v.number(), errorCode: v.string() },
  handler: async (ctx, args) => {
    const event = await ctx.db
      .query('storeBillingEvents')
      .withIndex('by_event_key', (q) => q.eq('eventKey', args.eventKey))
      .first()
    if (event?.status !== 'processing' || event.attempts !== args.attempt) return
    await ctx.db.patch(event._id, { status: 'failed', lastErrorCode: args.errorCode.slice(0, 80) })
  },
})

export const getReconciliationBatch = internalQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = boundedReconciliationLimit(args.limit)
    const now = Date.now()
    const candidates = await ctx.db
      .query('subscriptions')
      .withIndex('by_verification_next_sync', (q) =>
        q
          .eq('verificationStatus', 'verified')
          .eq('replacedByStorePurchaseToken', undefined)
          .lte('nextStoreSyncAt', now),
      )
      .order('asc')
      .take(limit)
    return candidates
  },
})

export const recordReconciliationFailure = internalMutation({
  args: { subscriptionId: v.id('subscriptions'), errorCode: v.string() },
  handler: async (ctx, args) => {
    const subscription = await ctx.db.get(args.subscriptionId)
    if (!subscription) return
    const now = Date.now()
    const failureCount = (subscription.storeSyncFailureCount ?? 0) + 1
    await ctx.db.patch(args.subscriptionId, {
      storeSyncFailureCount: failureCount,
      lastStoreSyncErrorCode: args.errorCode.slice(0, 80),
      nextStoreSyncAt: nextStoreSyncAt(now, subscription.storeState ?? 'pending', failureCount),
      updatedAt: now,
    })
  },
})

export const purgeOldEvents = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query('storeBillingEvents')
      .withIndex('by_received', (q) => q.lt('receivedAt', Date.now() - EVENT_RETENTION_MS))
      .take(100)
    for (const row of rows) await ctx.db.delete(row._id)
    if (rows.length === 100)
      await ctx.scheduler.runAfter(0, internal.storeBilling.purgeOldEvents, {})
    return { deleted: rows.length, remainingMayExist: rows.length === 100 }
  },
})

export const billingHealth = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) throw new Error('Not authenticated')
    const user = await ctx.db.get(userId)
    if (!user?.isAdmin && user?.role !== 'admin') throw new Error('Admin access required')
    const now = Date.now()
    const [failedEvents, processingEvents, overdueSubscriptions] = await Promise.all([
      ctx.db
        .query('storeBillingEvents')
        .withIndex('by_status_received', (q) => q.eq('status', 'failed'))
        .order('desc')
        .take(50),
      ctx.db
        .query('storeBillingEvents')
        .withIndex('by_status_received', (q) => q.eq('status', 'processing'))
        .order('desc')
        .take(50),
      ctx.db
        .query('subscriptions')
        .withIndex('by_verification_next_sync', (q) =>
          q
            .eq('verificationStatus', 'verified')
            .eq('replacedByStorePurchaseToken', undefined)
            .lte('nextStoreSyncAt', now),
        )
        .order('asc')
        .take(50),
    ])
    return {
      failedEvents: failedEvents.map(
        ({ platform, notificationType, attempts, receivedAt, lastErrorCode }) => ({
          platform,
          notificationType,
          attempts,
          receivedAt,
          lastErrorCode,
        }),
      ),
      processingOlderThanFiveMinutes: processingEvents.filter(
        (event) => event.lastAttemptAt < now - 5 * 60 * 1_000,
      ).length,
      overdueReconciliations: overdueSubscriptions.filter(
        (subscription) =>
          subscription.nextStoreSyncAt === undefined || subscription.nextStoreSyncAt <= now,
      ).length,
      overdueReconciliationsMayExceedLimit:
        overdueSubscriptions.length === 50 &&
        overdueSubscriptions.every(
          (subscription) =>
            subscription.nextStoreSyncAt === undefined || subscription.nextStoreSyncAt <= now,
        ),
    }
  },
})

// The sandbox never takes part in production revenue, reconciliation,
// retention, camp transfers or subscription downgrade processing.
export async function sandboxSubscription(ctx: QueryCtx, userId: Id<'users'>) {
  if (!usesAppleSandbox(userId)) return null
  const rows = await ctx.db
    .query('appleSandboxPurchases')
    .withIndex('by_user', (q) => q.eq('userId', userId).eq('kind', 'subscription'))
    .collect()
  const rank = { free: 0, plus: 1, premium: 2, pro: 3 }
  return (
    rows
      .filter(
        (row) =>
          (row.status === 'active' || row.status === 'trialing') &&
          row.currentPeriodEnd !== undefined &&
          row.currentPeriodEnd > Date.now(),
      )
      .sort((a, b) => rank[b.tier] - rank[a.tier])[0] ?? null
  )
}

export const getSandboxPurchase = internalQuery({
  args: { originalId: v.string() },
  handler: async (ctx, { originalId }) => {
    const row = await ctx.db
      .query('appleSandboxPurchases')
      .withIndex('by_original', (q) => q.eq('originalId', originalId))
      .unique()
    if (!row || !usesAppleSandbox(row.userId)) return null
    const user = await ctx.db.get(row.userId)
    return user && !user.accountDeletionStatus ? row : null
  },
})
