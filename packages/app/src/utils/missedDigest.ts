/**
 * Pure decision helpers for the missed-push digest (MissedActivitySheet).
 * Kept free of native imports so they can be unit tested in node.
 */
import { type PushPermissionState, pushNudgeMode } from './pushNudge'

/** Only misses this recent are shown; the server keeps them for 30 days. */
export const MISSED_DIGEST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** Give up on the summary after this long, so a slow network cannot hold the primer back. */
export const MISSED_DIGEST_SUMMARY_TIMEOUT_MS = 5_000

export type MissedDigestKind = 'response' | 'live' | 'new' | 'membership'

export type MissedDigestCounts = Record<MissedDigestKind, number>

/** The server's `missedPush.summarize` result. */
export interface MissedDigestSummary {
  total: number
  counts: MissedDigestCounts
  newestAt: number | null
}

/** Persisted digest bookkeeping (`appStore$.missedDigest`). */
export interface MissedDigestState {
  /** When the sheet was last opened (ms epoch); once per app session. */
  lastShownAt: number | null
  /** Server `createdAt` of the newest miss the user has already seen. */
  settledThrough: number | null
}

/**
 * - `ack`: notifications work again; the sheet only reports.
 * - `request`: the OS dialog can still be shown.
 * - `settings`: only system Settings can turn notifications back on.
 */
export type MissedDigestMode = 'ack' | 'request' | 'settings'

export function missedDigestMode(permission: PushPermissionState): MissedDigestMode {
  return pushNudgeMode(permission) ?? 'ack'
}

/** Count misses after the last settled digest, but never older than the window. */
export function missedDigestSinceMs(settledThrough: number | null, now: number): number {
  return Math.max(settledThrough ?? 0, now - MISSED_DIGEST_WINDOW_MS)
}

export interface MissedDigestContext {
  isPhysicalDevice: boolean
  /** In-app notifications preference. */
  notificationsEnabled: boolean
  /** OS permission was revoked in system settings (`pushPrimer.osRevoked`). */
  osRevoked: boolean
  digest: MissedDigestState
  /** `pushPrimer.lastShownAt`: the primer and the digest share one slot per session. */
  primerLastShownAt: number | null
  sessionStartedAt: number
}

/**
 * Synchronous preconditions checked before asking the server.
 *
 * A user who turned notifications off in the app chose not to hear from us;
 * their misses are still logged, but the sheet stays quiet. An OS revocation
 * flips that preference off by itself, so it does not count as opting out.
 *
 * At most one push sheet per session: if the primer already showed (say, on
 * the completion screen), the digest waits for the next session.
 */
export function canConsiderMissedDigest(context: MissedDigestContext): boolean {
  if (!context.isPhysicalDevice) return false
  if (!context.notificationsEnabled && !context.osRevoked) return false
  const shownThisSession = (at: number | null) => at !== null && at >= context.sessionStartedAt
  if (shownThisSession(context.digest.lastShownAt)) return false
  if (shownThisSession(context.primerLastShownAt)) return false
  return true
}

export interface MissedDigestGroup {
  kind: MissedDigestKind
  label: string
  count: number
}

const GROUP_LABELS: Array<[MissedDigestKind, string]> = [
  ['response', 'Responses'],
  ['live', 'Live Bondfires'],
  ['new', 'New Bondfires'],
  ['membership', 'Invites & requests'],
]

/** Rows to show, in a fixed order, skipping empty groups. */
export function missedDigestGroups(counts: MissedDigestCounts): MissedDigestGroup[] {
  return GROUP_LABELS.map(([kind, label]) => ({ kind, label, count: counts[kind] ?? 0 })).filter(
    (group) => group.count > 0,
  )
}

export interface MissedDigestCopy {
  title: string
  body: string
  primary: string
  /** Secondary "Not now" button; the report-only sheet has just one button. */
  showNotNow: boolean
}

export function missedDigestCopy(total: number, mode: MissedDigestMode): MissedDigestCopy {
  const missed = `You missed ${total} ${total === 1 ? 'notification' : 'notifications'}`
  switch (mode) {
    case 'settings':
      return {
        title: 'Notifications are still off',
        body: `${total} didn’t reach you. Turn them on so you catch the next one.`,
        primary: 'Open Settings',
        showNotNow: true,
      }
    case 'request':
      return {
        title: missed,
        body: 'Turn on notifications so you catch the next one. Everything is still in your feed.',
        primary: 'Turn on notifications',
        showNotNow: true,
      }
    default:
      return {
        title: missed,
        body: 'Notifications weren’t reaching this phone. Everything is still in your feed.',
        primary: 'Got it',
        showNotNow: false,
      }
  }
}
