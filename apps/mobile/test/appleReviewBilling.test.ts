import { getFunctionName } from 'convex/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useSubscription } from '../../../packages/app/src/hooks/useSubscription'
import {
  subscriptionActions,
  subscriptionStore$,
} from '../../../packages/app/src/store/subscription.store'

const billing = vi.hoisted(() => ({
  prepare: vi.fn(),
  verify: vi.fn(),
  pending: vi.fn(),
  app: vi.fn(),
  request: vi.fn(),
  sync: vi.fn(),
  available: vi.fn(),
  finish: vi.fn(),
}))
vi.mock('convex/react', () => ({
  useMutation: () => billing.pending,
  useAction: (ref: Parameters<typeof getFunctionName>[0]) =>
    getFunctionName(ref) === 'storeBillingActions:prepareStorePurchase'
      ? billing.prepare
      : billing.verify,
  useQuery: () => undefined,
}))
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => [initial, vi.fn()],
}))
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, Alert: { alert: vi.fn() } }))
vi.mock('@legendapp/state/react', () => ({
  useValue: (value: { get: () => unknown }) => value.get(),
}))
vi.mock('@legendapp/state/sync', () => ({ syncObservable: vi.fn() }))
vi.mock('expo-constants', () => ({ default: {} }))
vi.mock('../../../packages/app/src/services/telemetry', () => ({ telemetry: {} }))
vi.mock('expo-iap', () => ({
  initConnection: async () => true,
  endConnection: vi.fn(),
  getAppTransactionIOS: billing.app,
  requestPurchase: billing.request,
  syncIOS: billing.sync,
  getAvailablePurchases: billing.available,
  finishTransaction: billing.finish,
}))

describe('App Review StoreKit controls', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    subscriptionActions.setCurrentTier('free')
    subscriptionActions.completePurchase(false)
    billing.prepare.mockResolvedValue({ accountToken: 'binding', sandbox: true })
  })
  it('passes the server binding to StoreKit in the sandbox', async () => {
    billing.app.mockResolvedValue({ environment: 'Sandbox' })
    const { purchase } = useSubscription()
    await purchase('plus')
    expect(billing.request).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'subs',
        request: expect.objectContaining({
          apple: { sku: 'bondfires.plus.monthly', appAccountToken: 'binding' },
        }),
      }),
    )
    expect(billing.sync).not.toHaveBeenCalled()
  })
  it('blocks the purchase sheet on a live or unidentified store for a reviewer', async () => {
    const { purchase } = useSubscription()
    for (const app of [{ environment: 'Production' }, null]) {
      billing.app.mockResolvedValue(app)
      await purchase('plus')
      expect(billing.request).not.toHaveBeenCalled()
      expect(subscriptionStore$.isPurchasing.get()).toBe(false)
    }
  })
  it('leaves ordinary customer purchases independent of the sandbox preflight', async () => {
    billing.prepare.mockResolvedValue({ accountToken: 'customer', sandbox: false })
    await useSubscription().purchase('premium')
    expect(billing.app).not.toHaveBeenCalled()
    expect(billing.request).toHaveBeenCalledOnce()
  })
  it('syncs explicitly, skips packs, and restores a verified subscription after an unrelated failure', async () => {
    subscriptionActions.showPaywall()
    const item = {
      store: 'apple',
      productId: 'bondfires.pro.monthly',
      transactionId: '456',
      originalTransactionIdentifierIOS: '123',
      purchaseToken: 'x'.repeat(5000),
    }
    billing.available.mockResolvedValue([
      { ...item, productId: 'bondfires.camp_slots.3pack' },
      { ...item, transactionId: 'unknown' },
      item,
    ])
    billing.verify
      .mockRejectedValueOnce(new Error('Other purchase'))
      .mockResolvedValueOnce({ tier: 'pro', status: 'active', kind: 'subscription' })
    await useSubscription().restore()
    expect(billing.sync).toHaveBeenCalledOnce()
    expect(billing.sync).toHaveBeenCalledBefore(billing.available)
    expect(billing.available).toHaveBeenCalledWith({
      onlyIncludeActiveItemsIOS: true,
      alsoPublishToEventListenerIOS: false,
    })
    expect(billing.verify).toHaveBeenCalledTimes(2)
    expect(billing.verify).toHaveBeenLastCalledWith({
      platform: 'ios',
      storeProductId: item.productId,
      storeTransactionId: '456',
      storeOriginalTransactionId: '123',
      storePurchaseToken: undefined,
    })
    expect(billing.pending).not.toHaveBeenCalled()
    expect(billing.finish).not.toHaveBeenCalled()
    expect(subscriptionStore$.get()).toMatchObject({
      currentTier: 'pro',
      isRestoring: false,
      isPaywallVisible: false,
      lastError: null,
    })
  })
})
