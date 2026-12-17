import { v } from 'convex/values'

/**
 * What a missed push was about, grouped the way the digest sheet shows it.
 *
 * Push categories (`notificationCategory`) are preference buckets and do not
 * line up with these: a live start goes out as `recording` or `hearth`, and
 * `hearth` covers new sparks, responses and joins alike. So the group comes
 * from the payload's `data.type`.
 */
export const MISSED_PUSH_KINDS = ['response', 'live', 'new', 'membership'] as const
export type MissedPushKind = (typeof MISSED_PUSH_KINDS)[number]

export const missedPushKind = v.union(
  v.literal('response'),
  v.literal('live'),
  v.literal('new'),
  v.literal('membership'),
)

export const missedPushOutcome = v.union(v.literal('no_tokens'), v.literal('provider_failure'))
export type MissedPushOutcome = 'no_tokens' | 'provider_failure'

/** Rows older than this are purged by the daily cron. */
export const MISSED_PUSH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * A second miss for the same user, group and thread inside this window is not
 * logged, so a provider outage that retries one push many times counts once.
 * Same spirit as `RESPONSE_THROTTLE_MS` (one response push per thread per hour).
 */
export const MISSED_PUSH_COOLDOWN_MS = 60 * 60 * 1000

/** Upper bound on rows read when summarizing, so a long outage stays cheap. */
export const MISSED_PUSH_SUMMARY_LIMIT = 200

const KIND_BY_DATA_TYPE: Record<string, MissedPushKind> = {
  bondfire_response: 'response',
  bondfire_live: 'live',
  hearth_bondfire: 'new',
  camp_bondfire: 'new',
  camp_crisis: 'new',
  camp_welcome: 'new',
  bondfire_invite: 'membership',
  camp_access_request: 'membership',
  camp_access_approved: 'membership',
  hearth_join: 'membership',
}

function readString(data: unknown, key: string): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const value = (data as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * The digest group for a push payload, or null for pushes the digest leaves
 * out: reminders and nudges (they point at content the feed already shows),
 * account lifecycle and upload notices, and test pushes.
 */
export function missedPushKindForData(data: unknown): MissedPushKind | null {
  const type = readString(data, 'type')
  return type ? (KIND_BY_DATA_TYPE[type] ?? null) : null
}

/** The thread (or Camp) a push was about, used for the cooldown. */
export function missedPushThreadKey(data: unknown): string | undefined {
  return readString(data, 'bondfireId') ?? readString(data, 'campId')
}

export type MissedPushCounts = Record<MissedPushKind, number>

export interface MissedPushSummary {
  total: number
  counts: MissedPushCounts
  /** `createdAt` of the newest row counted; the client settles through it. */
  newestAt: number | null
}

export function summarizeMissedPushRows(
  rows: ReadonlyArray<{ kind: MissedPushKind; createdAt: number }>,
): MissedPushSummary {
  const counts: MissedPushCounts = { response: 0, live: 0, new: 0, membership: 0 }
  let newestAt: number | null = null
  for (const row of rows) {
    counts[row.kind] += 1
    if (newestAt === null || row.createdAt > newestAt) newestAt = row.createdAt
  }
  return { total: rows.length, counts, newestAt }
}
