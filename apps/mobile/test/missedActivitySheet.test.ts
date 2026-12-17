import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MissedDigestSummary } from '../../../packages/app/src/utils/missedDigest'
import type { PushPermissionState } from '../../../packages/app/src/utils/pushNudge'
import { MissedActivitySheet } from '../components/MissedActivitySheet'

const SESSION = 1_000_000

const mocks = vi.hoisted(() => ({
  physical: true,
  enabled: true,
  osRevoked: false,
  digestLastShownAt: null as number | null,
  primerLastShownAt: null as number | null,
  settledThrough: null as number | null,
  summary: vi.fn<() => Promise<MissedDigestSummary | null>>(),
  permission: vi.fn<() => Promise<PushPermissionState | null>>(),
  request: vi.fn<() => Promise<boolean>>(),
  claimPrimer: vi.fn(),
  settle: vi.fn(),
  accepted: vi.fn(),
  declined: vi.fn(),
  openSettings: vi.fn(),
  returnToApp: vi.fn(),
  cancelReturn: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('@bondfires/app', async () => ({
  ...(await import('../../../packages/app/src/utils/pushNudge')),
  ...(await import('../../../packages/app/src/utils/missedDigest')),
  appActions: {
    getMissedDigestState: () => ({
      lastShownAt: mocks.digestLastShownAt,
      settledThrough: mocks.settledThrough,
    }),
    claimMissedDigest: () => {
      const previous = mocks.digestLastShownAt
      const claimedAt = SESSION + 10
      mocks.digestLastShownAt = claimedAt
      return () => {
        if (mocks.digestLastShownAt === claimedAt) mocks.digestLastShownAt = previous
      }
    },
    settleMissedDigest: mocks.settle,
    claimPushPrimer: mocks.claimPrimer,
    recordPushPrimerAccepted: mocks.accepted,
    recordPushPrimerDeclined: mocks.declined,
  },
  appSessionStore$: { startedAt: { peek: () => SESSION } },
  appStore$: {
    preferences: { notificationsEnabled: { peek: () => mocks.enabled } },
    pushPrimer: {
      osRevoked: { peek: () => mocks.osRevoked },
      lastShownAt: { peek: () => mocks.primerLastShownAt },
    },
  },
  getPushPermissionState: mocks.permission,
  requestPushPermission: mocks.request,
  onReturnToApp: mocks.returnToApp,
  telemetry: { breadcrumb: mocks.breadcrumb, warn: vi.fn() },
}))
vi.mock('@bondfires/ui', () => ({ Button: 'Button', Text: 'Text' }))
vi.mock('@bondfires/ui/icons', () => ({
  BellOff: 'BellOff',
  Flame: 'Flame',
  MessageCircle: 'MessageCircle',
  UserPlus: 'UserPlus',
  Video: 'Video',
}))
vi.mock('convex/react', () => {
  const client = { query: () => mocks.summary() }
  return { useConvex: () => client }
})
vi.mock('../../../convex/_generated/api', () => ({
  api: { missedPush: { summarize: 'missedPush:summarize' } },
}))
vi.mock('expo-device', () => ({
  get isDevice() {
    return mocks.physical
  },
}))
vi.mock('react-native', () => ({
  Linking: { openSettings: mocks.openSettings },
  Platform: { OS: 'ios' },
}))
vi.mock('tamagui', async () => {
  const { createElement } = await import('react')
  const Sheet = Object.assign((props: Record<string, unknown>) => createElement('Sheet', props), {
    Overlay: 'Overlay',
    Container: 'Container',
    Background: 'Background',
  })
  return { Sheet, XStack: 'XStack', YStack: 'YStack' }
})

const granted = { status: 'granted', granted: true, canAskAgain: true }
const deniedForGood = { status: 'denied', granted: false, canAskAgain: false }
const summary: MissedDigestSummary = {
  total: 3,
  counts: { response: 2, live: 1, new: 0, membership: 0 },
  newestAt: 4242,
}

describe('MissedActivitySheet lifecycle', () => {
  let renderer: ReturnType<typeof create> | undefined
  const onResolved = vi.fn()
  const sheet = () => renderer?.root.findAllByType('Sheet')[0]
  const text = () => JSON.stringify(renderer?.toJSON())
  async function render(trigger: boolean) {
    await act(async () => {
      const element = createElement(MissedActivitySheet, { trigger, onResolved })
      if (renderer) renderer.update(element)
      else renderer = create(element)
    })
  }
  const buttons = () => renderer?.root.findAllByType('Button') ?? []
  async function press(index: number) {
    await act(async () => buttons()[index].props.onPress())
  }

  beforeEach(() => {
    vi.resetAllMocks()
    mocks.physical = true
    mocks.enabled = true
    mocks.osRevoked = false
    mocks.digestLastShownAt = null
    mocks.primerLastShownAt = null
    mocks.settledThrough = null
    mocks.summary.mockResolvedValue(summary)
    mocks.permission.mockResolvedValue(granted)
    mocks.openSettings.mockResolvedValue(undefined)
    mocks.returnToApp.mockReturnValue(mocks.cancelReturn)
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  })

  afterEach(async () => {
    if (renderer) await act(async () => renderer?.unmount())
    renderer = undefined
  })

  it('opens with counts and Got it once notifications work again, and takes the primer slot', async () => {
    await render(true)
    expect(sheet()?.props.open).toBe(true)
    expect(text()).toContain('You missed 3 notifications')
    expect(text()).toContain('Responses')
    expect(text()).toContain('Live Bondfires')
    expect(text()).not.toContain('New Bondfires')
    expect(buttons()).toHaveLength(1)
    expect(text()).toContain('Got it')
    expect(mocks.claimPrimer).toHaveBeenCalledOnce()
    expect(onResolved).toHaveBeenCalledOnce()
  })

  it('settles through the newest miss on Got it, and does not reopen this session', async () => {
    await render(true)
    await press(0)
    expect(sheet()?.props.open).toBe(false)
    expect(mocks.settle).toHaveBeenCalledWith(4242)
    expect(mocks.declined).not.toHaveBeenCalled()
    // A native close callback can follow the button.
    await act(async () => sheet()?.props.onOpenChange(false))
    expect(mocks.settle).toHaveBeenCalledOnce()
    await render(false)
    await render(true)
    expect(sheet()?.props.open).toBe(false)
    expect(mocks.summary).toHaveBeenCalledOnce()
  })

  it('opens Settings in recovery mode and settles the return like the primer', async () => {
    mocks.enabled = false
    mocks.osRevoked = true
    mocks.permission.mockResolvedValue(deniedForGood)
    await render(true)
    expect(text()).toContain('Notifications are still off')
    expect(text()).toContain('Tap Notifications, then turn on Allow Notifications.')
    await press(0)
    expect(mocks.openSettings).toHaveBeenCalledOnce()
    expect(mocks.settle).toHaveBeenCalledWith(4242)
    mocks.permission.mockResolvedValue(granted)
    await act(async () => mocks.returnToApp.mock.calls[0][0]())
    expect(mocks.accepted).toHaveBeenCalledOnce()
    expect(mocks.declined).not.toHaveBeenCalled()
  })

  it('counts Not now as the primer’s decline in recovery mode', async () => {
    mocks.permission.mockResolvedValue(deniedForGood)
    await render(true)
    await press(1)
    expect(mocks.settle).toHaveBeenCalledWith(4242)
    expect(mocks.declined).toHaveBeenCalledOnce()
    expect(mocks.openSettings).not.toHaveBeenCalled()
  })

  it('stays quiet for a deliberate in-app opt-out', async () => {
    mocks.enabled = false
    await render(true)
    expect(mocks.summary).not.toHaveBeenCalled()
    expect(sheet()).toBeUndefined()
    expect(onResolved).toHaveBeenCalledOnce()
  })

  it('waits for the next session when the primer already showed in this one', async () => {
    mocks.primerLastShownAt = SESSION + 1
    await render(true)
    expect(mocks.summary).not.toHaveBeenCalled()
    expect(onResolved).toHaveBeenCalledOnce()
  })

  it.each([
    ['nothing was missed', () => mocks.summary.mockResolvedValue({ ...summary, total: 0 })],
    ['the summary fails', () => mocks.summary.mockRejectedValue(new Error('offline'))],
    ['permission is unavailable', () => mocks.permission.mockResolvedValue(null)],
  ])('hands the session back when %s', async (_label, arrange) => {
    arrange()
    await render(true)
    expect(sheet()).toBeUndefined()
    expect(mocks.digestLastShownAt).toBeNull()
    expect(mocks.claimPrimer).not.toHaveBeenCalled()
    expect(onResolved).toHaveBeenCalledOnce()
  })

  it('closes when blocked without settling', async () => {
    await render(true)
    await render(false)
    expect(sheet()?.props.open).toBe(false)
    await act(async () => sheet()?.props.onOpenChange(false))
    expect(mocks.settle).not.toHaveBeenCalled()
  })

  it('returns an unused claim when blocked before the summary arrives', async () => {
    let resolveSummary: (value: MissedDigestSummary) => void = () => {}
    mocks.summary.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSummary = resolve
      }),
    )
    await render(true)
    expect(mocks.digestLastShownAt).not.toBeNull()
    await render(false)
    expect(mocks.digestLastShownAt).toBeNull()
    await act(async () => resolveSummary(summary))
    expect(sheet()).toBeUndefined()
  })
})
