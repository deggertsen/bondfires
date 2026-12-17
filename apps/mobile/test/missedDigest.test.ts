import { describe, expect, it } from 'vitest'
import {
  canConsiderMissedDigest,
  MISSED_DIGEST_WINDOW_MS,
  type MissedDigestContext,
  missedDigestCopy,
  missedDigestGroups,
  missedDigestMode,
  missedDigestSinceMs,
} from '../../../packages/app/src/utils/missedDigest'

const SESSION = 1_000_000

function context(overrides: Partial<MissedDigestContext> = {}): MissedDigestContext {
  return {
    isPhysicalDevice: true,
    notificationsEnabled: true,
    osRevoked: false,
    digest: { lastShownAt: null, settledThrough: null },
    primerLastShownAt: null,
    sessionStartedAt: SESSION,
    ...overrides,
  }
}

describe('canConsiderMissedDigest', () => {
  it('allows a user with notifications on whose delivery failed', () => {
    expect(canConsiderMissedDigest(context())).toBe(true)
  })

  it('stays quiet for a deliberate in-app opt-out', () => {
    expect(canConsiderMissedDigest(context({ notificationsEnabled: false }))).toBe(false)
  })

  it('shows during OS-revocation recovery, though the app flipped the preference off', () => {
    expect(canConsiderMissedDigest(context({ notificationsEnabled: false, osRevoked: true }))).toBe(
      true,
    )
  })

  it('never shows on a simulator', () => {
    expect(canConsiderMissedDigest(context({ isPhysicalDevice: false }))).toBe(false)
  })

  it('shows at most once per session', () => {
    const digest = { lastShownAt: SESSION + 5, settledThrough: null }
    expect(canConsiderMissedDigest(context({ digest }))).toBe(false)
    const lastSession = { lastShownAt: SESSION - 5, settledThrough: null }
    expect(canConsiderMissedDigest(context({ digest: lastSession }))).toBe(true)
  })

  it('waits for the next session when the primer already showed in this one', () => {
    expect(canConsiderMissedDigest(context({ primerLastShownAt: SESSION + 1 }))).toBe(false)
    expect(canConsiderMissedDigest(context({ primerLastShownAt: SESSION - 1 }))).toBe(true)
  })
})

describe('missedDigestSinceMs', () => {
  const now = 50 * MISSED_DIGEST_WINDOW_MS
  it('starts at the display window when nothing is settled yet', () => {
    expect(missedDigestSinceMs(null, now)).toBe(now - MISSED_DIGEST_WINDOW_MS)
  })
  it('counts only misses newer than the last settled digest', () => {
    expect(missedDigestSinceMs(now - 1_000, now)).toBe(now - 1_000)
  })
  it('never reaches past the window, even if the last digest was long ago', () => {
    expect(missedDigestSinceMs(1, now)).toBe(now - MISSED_DIGEST_WINDOW_MS)
  })
})

describe('missedDigestMode', () => {
  it.each([
    [{ status: 'granted', granted: true, canAskAgain: true }, 'ack'],
    [{ status: 'undetermined', granted: false, canAskAgain: true }, 'request'],
    [{ status: 'denied', granted: false, canAskAgain: false }, 'settings'],
  ] as const)('%j → %s', (permission, mode) => {
    expect(missedDigestMode(permission)).toBe(mode)
  })
})

describe('missedDigestGroups', () => {
  it('lists non-empty groups in a fixed order', () => {
    expect(missedDigestGroups({ response: 9, live: 4, new: 0, membership: 1 })).toEqual([
      { kind: 'response', label: 'Responses', count: 9 },
      { kind: 'live', label: 'Live Bondfires', count: 4 },
      { kind: 'membership', label: 'Invites & requests', count: 1 },
    ])
  })
})

describe('missedDigestCopy', () => {
  it('reports with one Got it button once notifications work again', () => {
    expect(missedDigestCopy(14, 'ack')).toMatchObject({
      title: 'You missed 14 notifications',
      primary: 'Got it',
      showNotNow: false,
    })
    expect(missedDigestCopy(1, 'ack').title).toBe('You missed 1 notification')
  })

  it('funnels to Settings while the OS permission is still off', () => {
    expect(missedDigestCopy(5, 'settings')).toMatchObject({
      title: 'Notifications are still off',
      primary: 'Open Settings',
      showNotNow: true,
    })
  })
})
