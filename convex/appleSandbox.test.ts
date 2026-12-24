/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, internal } from './_generated/api'
import schema from './schema'

// Only the Apple SDK boundary is faked. The authenticated Convex actions,
// database, ownership checks, webhook routing and entitlement reads are real.
const apple = vi.hoisted(() => ({
  status: vi.fn(),
  transaction: vi.fn(),
  notification: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@apple/app-store-server-library', () => ({
  Environment: { SANDBOX: 'Sandbox', PRODUCTION: 'Production' },
  Status: { REVOKED: 5 },
  AppStoreServerAPIClient: class {
    constructor(
      _key: string,
      _id: string,
      _issuer: string,
      _bundle: string,
      readonly environment: string,
    ) {}
    getAllSubscriptionStatuses(id: string) {
      return apple.status(this.environment, id)
    }
    getTransactionInfo(id: string) {
      return apple.info(this.environment, id)
    }
  },
  SignedDataVerifier: class {
    verifyAndDecodeTransaction = apple.transaction
    verifyAndDecodeNotification = apple.notification
  },
}))
const modules = import.meta.glob('./**/*.ts')
const product = 'bondfires.pro.monthly'
const bundleId = 'org.bondfires'
const args = {
  platform: 'ios' as const,
  storeProductId: product,
  storeTransactionId: '123',
  storeOriginalTransactionId: '123',
}
const now = Date.UTC(2026, 11, 22)
const sandbox = { environment: 'Sandbox', bundleId }
const notification = { environment: 'sandbox' as const, signedPayload: 'example' }
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(now)
  for (const [name, value] of Object.entries({
    APPLE_IAP_ENVIRONMENT: 'production',
    APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS: 'true',
    APPLE_APP_ID: '6755933598',
    APPLE_BUNDLE_ID: bundleId,
    APPLE_ROOT_CA_CERTIFICATES_BASE64: 'AQ==',
    APPLE_IAP_KEY_ID: 'test',
    APPLE_IAP_ISSUER_ID: 'test',
    APPLE_IAP_PRIVATE_KEY: 'test',
  }))
    vi.stubEnv(name, value)
})
afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})
async function setup() {
  const t = convexTest(schema, modules)
  const { reviewer, customer } = await t.run(async (ctx) => {
    const reviewer = await ctx.db.insert('users', { gender: 'other' })
    const customer = await ctx.db.insert('users', { gender: 'other', birthDate: '1990-01-01' })
    await ctx.db.insert('subscriptions', {
      ...args,
      userId: customer,
      tier: 'plus',
      storeProductId: 'bondfires.plus.monthly',
      status: 'active',
      verificationStatus: 'verified',
      storeEnvironment: 'Production',
      createdAt: now,
      updatedAt: now,
    })
    return { reviewer, customer }
  })
  vi.stubEnv('APPLE_IAP_SANDBOX_USER_IDS', reviewer)
  const account = t.withIdentity({ subject: reviewer })
  const live = t.withIdentity({ subject: customer })
  const { accountToken, sandbox: enabled } = await account.action(
    api.storeBillingActions.prepareStorePurchase,
    {},
  )
  expect(enabled).toBe(true)
  const transaction = {
    ...sandbox,
    productId: product,
    appAccountToken: accountToken.toUpperCase(),
    transactionId: '123',
    originalTransactionId: '123',
    expiresDate: now + 300000,
  }
  const response = {
    ...sandbox,
    data: [{ lastTransactions: [{ signedTransactionInfo: 'test', status: 1 }] }],
  }
  apple.transaction.mockResolvedValue(transaction)
  apple.status.mockResolvedValue(response)
  apple.notification.mockResolvedValue({
    notificationUUID: 'uuid',
    notificationType: 'DID_RENEW',
    version: '2.0',
    signedDate: now,
    data: { ...sandbox, signedTransactionInfo: 'test' },
  })
  const production = () =>
    t.run(async (ctx) => ({
      subscriptions: await ctx.db.query('subscriptions').collect(),
      ledger: await ctx.db.query('campSlotTransactions').collect(),
      packs: await ctx.db.query('consumablePurchases').collect(),
      events: await ctx.db.query('storeBillingEvents').collect(),
      hearths: await ctx.db.query('personalCamps').collect(),
    }))
  return { t, account, live, transaction, response, production, reviewer, customer }
}
describe('isolated App Review billing', () => {
  it('purchases and restores Pro with a colliding production ID, credits once and expires', async () => {
    const { t, account, live, production } = await setup()
    const before = await production()
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({ tier: 'free' })
    await account.mutation(api.subscriptions.syncStorePurchase, args)
    for (let i = 0; i < 2; i++) {
      expect(await account.action(api.subscriptions.verifyStorePurchase, args)).toMatchObject({
        tier: 'pro',
        status: 'active',
      })
      expect(await account.query(api.subscriptions.current, {})).toMatchObject({
        tier: 'pro',
        kindlingBalance: 3,
        canCreateBondfires: true,
      })
    }
    expect(apple.status.mock.calls).toEqual([
      ['Sandbox', '123'],
      ['Sandbox', '123'],
    ])
    expect(await live.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'plus',
      kindlingBalance: 0,
    })
    expect(await t.run((ctx) => ctx.db.query('appleSandboxPurchases').collect())).toHaveLength(1)
    vi.setSystemTime(now + 300001)
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'free',
      canCreateBondfires: false,
    })
    expect(await production()).toEqual(before)
  })
  it('rejects a missing or wrong token, a wrong environment and an unbounded subscription', async () => {
    const { account, t, transaction } = await setup()
    for (const override of [
      { appAccountToken: undefined },
      { appAccountToken: 'different' },
      { environment: 'Production' },
      { expiresDate: undefined },
    ]) {
      apple.transaction.mockResolvedValue({ ...transaction, ...override })
      await expect(account.action(api.subscriptions.verifyStorePurchase, args)).rejects.toThrow()
    }
    expect(await t.run((ctx) => ctx.db.query('appleSandboxPurchases').collect())).toEqual([])
  })
  it('never retries production in sandbox or writes a failed pending claim', async () => {
    const { live, production, account } = await setup()
    const before = await production()
    apple.status.mockRejectedValue(new Error('unavailable'))
    await expect(live.action(api.subscriptions.verifyStorePurchase, args)).rejects.toThrow()
    vi.stubEnv('APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS', 'false')
    await expect(account.action(api.subscriptions.verifyStorePurchase, args)).rejects.toThrow()
    await expect(account.action(api.storeBillingActions.prepareStorePurchase, {})).rejects.toThrow()
    expect(apple.status.mock.calls).toEqual([['Production', '123']])
    expect(await production()).toEqual(before)
  })
  it('blocks accounts with live billing history before showing a purchase sheet', async () => {
    const { t, live, reviewer, customer } = await setup()
    expect(
      await t.query(internal.storeBilling.checkAppleSandboxAccount, { userId: reviewer }),
    ).toEqual({ ready: true })
    vi.stubEnv('APPLE_IAP_SANDBOX_USER_IDS', `${reviewer}, ${customer}`)
    await expect(live.action(api.storeBillingActions.prepareStorePurchase, {})).rejects.toThrow(
      'dedicated account',
    )
    expect(await live.query(api.subscriptions.current, {})).toMatchObject({ tier: 'plus' })
    await t.run((ctx) => ctx.db.patch(reviewer, { forcedTier: 'plus' }))
    await expect(
      t.query(internal.storeBilling.checkAppleSandboxAccount, { userId: reviewer }),
    ).rejects.toThrow()
  })
  it('does not transfer a linked transaction to another reviewer or grant after shutdown', async () => {
    const { t, account, reviewer, transaction, production } = await setup()
    const before = await production()
    await account.action(api.subscriptions.verifyStorePurchase, args)
    const other = await t.run((ctx) => ctx.db.insert('users', { gender: 'other' }))
    vi.stubEnv('APPLE_IAP_SANDBOX_USER_IDS', `${reviewer}, ${other}`)
    const second = t.withIdentity({ subject: other })
    await second.action(api.storeBillingActions.prepareStorePurchase, {})
    apple.transaction.mockResolvedValue({ ...transaction, appAccountToken: undefined })
    await expect(second.action(api.subscriptions.verifyStorePurchase, args)).rejects.toThrow()
    expect(await second.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'free',
      kindlingBalance: 0,
    })
    await account.action(api.subscriptions.verifyStorePurchase, args)
    vi.stubEnv('APPLE_IAP_ALLOW_SANDBOX_NOTIFICATIONS', 'false')
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'free',
      kindlingBalance: 0,
    })
    expect(await production()).toEqual(before)
  })
  it('restores the real purchase with the same ID independently', async () => {
    const { account, live, transaction, response } = await setup()
    await account.action(api.subscriptions.verifyStorePurchase, args)
    const { accountToken, sandbox } = await live.action(
      api.storeBillingActions.prepareStorePurchase,
      {},
    )
    expect(sandbox).toBe(false)
    const productId = 'bondfires.plus.monthly'
    apple.transaction.mockResolvedValue({
      ...transaction,
      environment: 'Production',
      appAccountToken: accountToken,
      productId,
    })
    apple.status.mockResolvedValue({
      ...response,
      environment: 'Production',
      appAppleId: 6755933598,
    })
    expect(
      await live.action(api.subscriptions.verifyStorePurchase, {
        ...args,
        storeProductId: productId,
      }),
    ).toMatchObject({ tier: 'plus', status: 'active' })
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'pro',
      kindlingBalance: 3,
    })
    expect(apple.status.mock.calls).toEqual([
      ['Sandbox', '123'],
      ['Production', '123'],
    ])
  })
  it('refreshes at expiry if a renewal notification was missed and skips stale jobs', async () => {
    const { account, t, transaction, production } = await setup()
    const before = await production()
    await account.action(api.subscriptions.verifyStorePurchase, args)
    vi.setSystemTime(now + 301000)
    apple.transaction.mockResolvedValue({
      ...transaction,
      transactionId: '456',
      expiresDate: now + 600000,
    })
    for (let i = 0; i < 2; i++)
      await t.action(internal.storeBillingActions.refreshSandboxSubscription, {
        originalId: '123',
        expectedEnd: now + 300000,
      })
    expect(apple.status).toHaveBeenCalledTimes(2)
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'pro',
      kindlingBalance: 3,
      subscription: { currentPeriodEnd: now + 600000 },
    })
    expect(await production()).toEqual(before)
  })
  it('rejects sandbox notifications at the live endpoint before event tracking', async () => {
    const { t, production } = await setup()
    const before = await production()
    const send = () =>
      t.action(internal.storeBillingActions.processAppleNotification, {
        ...notification,
        environment: 'production',
      })
    expect(await send()).toMatchObject({ ok: false })
    apple.notification.mockResolvedValue({
      notificationUUID: 'uuid',
      notificationType: 'DID_RENEW',
      version: '2.0',
      signedDate: now,
      data: {
        environment: 'Production',
        appAppleId: 6755933598,
        bundleId,
        signedTransactionInfo: 'test',
      },
    })
    expect(await send()).toMatchObject({ ok: false })
    expect(apple.status).not.toHaveBeenCalled()
    expect(await production()).toEqual(before)
  })
  it('handles unmatched notifications, renewal, duplicate and refund without production lifecycle writes', async () => {
    const { account, t, transaction, production } = await setup()
    const before = await production()
    const notify = () =>
      t.action(internal.storeBillingActions.processAppleNotification, notification)
    expect(await notify()).toMatchObject({ status: 'accepted_unmatched' })
    await account.action(api.subscriptions.verifyStorePurchase, args)
    apple.transaction.mockResolvedValue({
      ...transaction,
      transactionId: '456',
      expiresDate: now + 600000,
    })
    expect(await notify()).toMatchObject({ status: 'processed' })
    expect(await notify()).toMatchObject({ status: 'duplicate' })
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({
      tier: 'pro',
      subscription: { currentPeriodEnd: now + 600000 },
    })
    apple.notification.mockResolvedValue({
      notificationUUID: 'uuid2',
      version: '2.0',
      notificationType: 'REFUND',
      signedDate: now + 1,
      data: { ...sandbox, signedTransactionInfo: 'test' },
    })
    expect(await notify()).toMatchObject({ status: 'processed' })
    expect(await account.query(api.subscriptions.current, {})).toMatchObject({ tier: 'free' })
    expect(await production()).toEqual(before)
  })
  it('keeps sandbox pack credits, replay and revocation off the real ledger', async () => {
    const { account, transaction, production, t } = await setup()
    const before = await production()
    const pack = { ...args, storeProductId: 'bondfires.camp_slots.3pack' }
    const signed = { ...transaction, type: 'Consumable', productId: pack.storeProductId }
    apple.transaction.mockResolvedValue(signed)
    apple.info.mockResolvedValue({ signedTransactionInfo: 'test' })
    for (let i = 0; i < 2; i++) await account.action(api.subscriptions.verifyStorePurchase, pack)
    expect(await account.query(api.campKindling.getKindlingBalance, {})).toMatchObject({
      balance: 3,
    })
    apple.transaction.mockResolvedValue({ ...signed, revocationDate: now })
    await t.action(internal.storeBillingActions.processAppleNotification, notification)
    expect(await account.query(api.campKindling.getKindlingBalance, {})).toMatchObject({
      balance: 0,
    })
    expect(await production()).toEqual(before)
  })
})
