import { v } from 'convex/values'
import { internal } from './_generated/api'
import { internalMutation, query } from './_generated/server'
import { auth } from './auth'
import {
  MISSED_PUSH_COOLDOWN_MS,
  MISSED_PUSH_RETENTION_MS,
  MISSED_PUSH_SUMMARY_LIMIT,
  type MissedPushSummary,
  missedPushKind,
  missedPushOutcome,
  summarizeMissedPushRows,
} from './lib/missedPush'

const PURGE_BATCH_SIZE = 500

/**
 * Log one push that reached none of the user's devices. Called best-effort
 * from `sendToUser`. A miss for the same group and thread inside the cooldown
 * is dropped, so retries during a provider outage count once.
 */
export const record = internalMutation({
  args: {
    userId: v.id('users'),
    kind: missedPushKind,
    category: v.string(),
    threadKey: v.optional(v.string()),
    outcome: missedPushOutcome,
  },
  handler: async (ctx, args): Promise<{ recorded: boolean }> => {
    const now = Date.now()
    const recent = await ctx.db
      .query('missedPushLog')
      .withIndex('by_user_kind_thread', (q) =>
        q
          .eq('userId', args.userId)
          .eq('kind', args.kind)
          .eq('threadKey', args.threadKey)
          .gt('createdAt', now - MISSED_PUSH_COOLDOWN_MS),
      )
      .first()
    if (recent) return { recorded: false }

    await ctx.db.insert('missedPushLog', { ...args, createdAt: now })
    return { recorded: true }
  },
})

/**
 * Counts of the signed-in user's missed pushes newer than `sinceMs`, grouped
 * for the digest sheet. The client passes the later of its last settled
 * digest and its display window, so the server needs no clock here.
 */
export const summarize = query({
  args: { sinceMs: v.number() },
  handler: async (ctx, args): Promise<MissedPushSummary | null> => {
    const userId = await auth.getUserId(ctx)
    if (!userId) return null
    const rows = await ctx.db
      .query('missedPushLog')
      .withIndex('by_user_createdAt', (q) => q.eq('userId', userId).gt('createdAt', args.sinceMs))
      .order('desc')
      .take(MISSED_PUSH_SUMMARY_LIMIT)
    return summarizeMissedPushRows(rows)
  },
})

/** Delete rows past retention; reschedules itself while a full batch comes back. */
export const purgeOld = internalMutation({
  args: {},
  handler: async (ctx): Promise<{ deleted: number }> => {
    const cutoff = Date.now() - MISSED_PUSH_RETENTION_MS
    const old = await ctx.db
      .query('missedPushLog')
      .withIndex('by_createdAt', (q) => q.lt('createdAt', cutoff))
      .take(PURGE_BATCH_SIZE)
    for (const row of old) await ctx.db.delete(row._id)
    if (old.length === PURGE_BATCH_SIZE) {
      await ctx.scheduler.runAfter(0, internal.missedPush.purgeOld, {})
    }
    return { deleted: old.length }
  },
})
