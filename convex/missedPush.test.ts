/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, internal } from './_generated/api'
import type { Id } from './_generated/dataModel'
import {
  MISSED_PUSH_COOLDOWN_MS,
  MISSED_PUSH_RETENTION_MS,
  missedPushKindForData,
} from './lib/missedPush'
import * as providers from './lib/pushProviders'
import schema from './schema'

const modules = import.meta.glob('./**/*.ts')

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const response = (bondfireId = 'bf1') => ({ type: 'bondfire_response', bondfireId })

async function setup() {
  const t = convexTest(schema, modules)
  const userId = await t.run((ctx) => ctx.db.insert('users', { gender: 'other' }))
  const rows = () => t.run((ctx) => ctx.db.query('missedPushLog').collect())
  return { t, userId, rows }
}

async function withFcmToken(t: Awaited<ReturnType<typeof setup>>['t'], userId: Id<'users'>) {
  const tokenId = await t
    .withIdentity({ subject: userId })
    .mutation(api.notifications.registerDevice, {
      token: 'opaque-fcm-token',
      platform: 'android',
      tokenType: 'fcm',
    })
  vi.spyOn(providers, 'getPushProviderConfig').mockReturnValue({
    apns: null,
    fcm: { projectId: 'test', clientEmail: 'test@example.com', privateKey: 'unused' },
  })
  return tokenId
}

describe('missedPushKindForData', () => {
  it.each([
    ['bondfire_response', 'response'],
    ['bondfire_live', 'live'],
    ['hearth_bondfire', 'new'],
    ['camp_bondfire', 'new'],
    ['camp_crisis', 'new'],
    ['camp_welcome', 'new'],
    ['bondfire_invite', 'membership'],
    ['camp_access_request', 'membership'],
    ['camp_access_approved', 'membership'],
    ['hearth_join', 'membership'],
  ])('groups %s as %s', (type, kind) => {
    expect(missedPushKindForData({ type })).toBe(kind)
  })

  it.each([
    { type: 'digest' },
    { type: 'nudge' },
    { type: 'camp_lifecycle' },
    { type: 'upload-resume' },
    { type: 'test' },
    {},
    undefined,
  ])('leaves %j out of the digest', (data) => {
    expect(missedPushKindForData(data)).toBeNull()
  })
})

describe('sendToUser missed-push logging', () => {
  it('writes exactly one row when the user has no device tokens', async () => {
    const { t, userId, rows } = await setup()
    const result = await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Hearth',
      body: 'Hello',
      category: 'hearth',
      data: response(),
    })
    expect(result).toMatchObject({ success: false })
    expect(await rows()).toEqual([
      expect.objectContaining({
        userId,
        kind: 'response',
        category: 'hearth',
        threadKey: 'bf1',
        outcome: 'no_tokens',
      }),
    ])
  })

  it('stores no notification text', async () => {
    const { t, userId, rows } = await setup()
    await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Secret title',
      body: 'Secret body',
      data: response(),
    })
    expect(JSON.stringify(await rows())).not.toContain('Secret')
  })

  it('writes no row when a device accepted the push', async () => {
    const { t, userId, rows } = await setup()
    await withFcmToken(t, userId)
    vi.spyOn(providers, 'sendFcmPushNotification').mockResolvedValue({
      successCount: 1,
      failureCount: 0,
      invalidTokens: [],
      tokenResults: [{ token: 'opaque-fcm-token', outcome: 'success' }],
    })
    await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Hearth',
      body: 'Hello',
      data: response(),
    })
    expect(await rows()).toHaveLength(0)
  })

  it('writes no row for pushes the digest leaves out, or when the category is off', async () => {
    const { t, userId, rows } = await setup()
    await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Waiting for you',
      body: 'Hello',
      category: 'reminder',
      data: { type: 'digest' },
    })
    await t.run((ctx) => ctx.db.patch(userId, { notificationPrefs: { responses: false } }))
    await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Hearth',
      body: 'Hello',
      category: 'responses',
      data: response(),
    })
    expect(await rows()).toHaveLength(0)
  })

  it('logs a provider flap once per thread, however many attempts fail', async () => {
    const { t, userId, rows } = await setup()
    await withFcmToken(t, userId)
    vi.spyOn(providers, 'sendFcmPushNotification').mockResolvedValue({
      successCount: 0,
      failureCount: 1,
      invalidTokens: [],
      tokenResults: [{ token: 'opaque-fcm-token', outcome: 'other_failure' }],
    })
    for (let n = 0; n < 6; n++) {
      await t.action(internal.sendNotification.sendToUser, {
        userId,
        title: 'Live',
        body: 'Hello',
        data: { type: 'bondfire_live', bondfireId: 'bf1' },
      })
    }
    await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Live',
      body: 'Hello',
      data: { type: 'bondfire_live', bondfireId: 'bf2' },
    })
    const logged = await rows()
    expect(logged.map((row) => [row.threadKey, row.outcome])).toEqual([
      ['bf1', 'provider_failure'],
      ['bf2', 'provider_failure'],
    ])
  })

  it('logs a provider exception as a provider failure without throwing', async () => {
    const { t, userId, rows } = await setup()
    await withFcmToken(t, userId)
    vi.spyOn(providers, 'sendFcmPushNotification').mockRejectedValue(new Error('FCM down'))
    const result = await t.action(internal.sendNotification.sendToUser, {
      userId,
      title: 'Hearth',
      body: 'Hello',
      data: response(),
    })
    expect(result.success).toBe(false)
    expect((await rows()).map((row) => row.outcome)).toEqual(['provider_failure'])
  })
})

describe('missedPush.record cooldown', () => {
  it('logs the same thread again once the cooldown has passed', async () => {
    const { t, userId, rows } = await setup()
    const now = Date.UTC(2026, 11, 17)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const args = {
      userId,
      kind: 'response' as const,
      category: 'responses',
      threadKey: 'bf1',
      outcome: 'no_tokens' as const,
    }
    expect(await t.mutation(internal.missedPush.record, args)).toEqual({ recorded: true })
    clock.mockReturnValue(now + MISSED_PUSH_COOLDOWN_MS - 1)
    expect(await t.mutation(internal.missedPush.record, args)).toEqual({ recorded: false })
    clock.mockReturnValue(now + MISSED_PUSH_COOLDOWN_MS + 1)
    expect(await t.mutation(internal.missedPush.record, args)).toEqual({ recorded: true })
    // A different group in the same thread is its own miss.
    expect(await t.mutation(internal.missedPush.record, { ...args, kind: 'live' })).toEqual({
      recorded: true,
    })
    expect(await rows()).toHaveLength(3)
  })
})

describe('missedPush.summarize', () => {
  it('counts the signed-in user’s misses after sinceMs, by group', async () => {
    const { t, userId } = await setup()
    const otherId = await t.run((ctx) => ctx.db.insert('users', { gender: 'other' }))
    await t.run(async (ctx) => {
      const row = { category: 'hearth', outcome: 'no_tokens' as const }
      await ctx.db.insert('missedPushLog', { ...row, userId, kind: 'response', createdAt: 100 })
      await ctx.db.insert('missedPushLog', { ...row, userId, kind: 'response', createdAt: 200 })
      await ctx.db.insert('missedPushLog', { ...row, userId, kind: 'live', createdAt: 300 })
      await ctx.db.insert('missedPushLog', { ...row, userId, kind: 'new', createdAt: 50 })
      await ctx.db.insert('missedPushLog', { ...row, userId: otherId, kind: 'new', createdAt: 400 })
    })
    const summary = await t
      .withIdentity({ subject: userId })
      .query(api.missedPush.summarize, { sinceMs: 99 })
    expect(summary).toEqual({
      total: 3,
      counts: { response: 2, live: 1, new: 0, membership: 0 },
      newestAt: 300,
    })
    expect(
      await t.withIdentity({ subject: userId }).query(api.missedPush.summarize, { sinceMs: 300 }),
    ).toEqual({ total: 0, counts: { response: 0, live: 0, new: 0, membership: 0 }, newestAt: null })
  })

  it('returns null when signed out', async () => {
    const { t } = await setup()
    expect(await t.query(api.missedPush.summarize, { sinceMs: 0 })).toBeNull()
  })
})

describe('missedPush.purgeOld', () => {
  it('deletes rows past the 30-day retention and keeps newer ones', async () => {
    const { t, userId, rows } = await setup()
    const now = Date.UTC(2026, 11, 17)
    vi.spyOn(Date, 'now').mockReturnValue(now)
    await t.run(async (ctx) => {
      const row = {
        userId,
        kind: 'response' as const,
        category: 'hearth',
        outcome: 'no_tokens' as const,
      }
      await ctx.db.insert('missedPushLog', {
        ...row,
        createdAt: now - MISSED_PUSH_RETENTION_MS - 1,
      })
      await ctx.db.insert('missedPushLog', {
        ...row,
        createdAt: now - MISSED_PUSH_RETENTION_MS + 1,
      })
    })
    expect(await t.mutation(internal.missedPush.purgeOld, {})).toEqual({ deleted: 1 })
    expect((await rows()).map((row) => row.createdAt)).toEqual([now - MISSED_PUSH_RETENTION_MS + 1])
  })
})
