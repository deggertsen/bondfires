import { paginationOptsValidator } from 'convex/server'
import { v } from 'convex/values'
import type { Doc, Id } from './_generated/dataModel'
import type { QueryCtx } from './_generated/server'
import { mutation, query } from './_generated/server'
import { auth } from './auth'
import {
  buildViewerVisibilityContext,
  getCampCached,
  getUserCached,
  isBondfireVisibleToViewer,
  isUserContentVisibleToViewer,
  type ViewerVisibilityContext,
} from './bondfireVisibility'
import { throwUserError } from './errors'
import { addInviteBadgesToBondfires, type BondfireBadge } from './inviteBadges'
import { getPlayableVideoPlayback, type VideoPlaybackReference } from './lib/latestResponsePlayback'
import { boundedInteger } from './lib/queryBounds'
import { threadMembershipIndexReady } from './lib/threadMembership'
import { isPlayableVideoRecord } from './lib/videoLifecycle'
import { isVideoWatchedByViewer } from './lib/viewerWatchState'
import { assertUsersMayInteract } from './userSafety'

type ThreadParticipant = {
  user: PublicUser
  latestAt: number
  videoCount: number
  isPinned: boolean
}

type ThreadSummary = Doc<'bondfires'> & {
  camp: Doc<'camps'> | null
  lastActivityAt: number
  unread: boolean
  /** Someone else reacted after the viewer last opened the thread. */
  hasNewReactions: boolean
  participants: ThreadParticipant[]
  badge: BondfireBadge | null
  latestResponseBondfireVideoId?: Id<'bondfireVideos'>
  latestResponseMuxPlaybackId?: string
  latestResponseMuxPlaybackPolicy?: 'public' | 'signed'
  /** Latest video's creator, for the thumbnail's no-frame fallback. */
  latestResponseCreatorName?: string
  latestResponseCreatorPhotoUrl?: string
  /**
   * Who an unread row names: the global first unwatched creator in thread
   * order. Detail starts within its loaded window, which may be newer. Falls
   * back to the latest participant other than the viewer when everything is
   * watched. Never the viewer themselves. Only listMyFires resolves this, after
   * sorting and limiting the rows; other callers return null without scanning.
   */
  firstUnwatchedResponder: PublicUser | null
}

type PublicUser = {
  _id: Id<'users'>
  displayName?: string
  name?: string
  photoUrl?: string
}

const DEFAULT_THREAD_LIMIT = 50
const MAX_THREAD_LIMIT = 80
const MY_FIRES_PAGE_DEFAULT = 20
// Matches the legacy cap so the home rail can fill its window in one round trip.
const MY_FIRES_PAGE_MAX = MAX_THREAD_LIMIT
const THREAD_CANDIDATE_MULTIPLIER = 4
const CLOSE_CIRCLE_LIMIT = 8
const CLOSE_CIRCLE_THREAD_CANDIDATE_LIMIT = 80
// Sparse/hidden participants and equal-time activity can require the full scan.
const THREAD_RESPONSE_SCAN_LIMIT = 250
const THREAD_AVATAR_LIMIT = 4

function toPublicUser(user: Doc<'users'>): PublicUser {
  return {
    _id: user._id,
    displayName: user.displayName,
    name: user.name,
    photoUrl: user.photoUrl,
  }
}

function clampLimit(limit: number | undefined) {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_THREAD_LIMIT
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_THREAD_LIMIT)
}

async function getThreadResponseSummary(
  ctx: QueryCtx,
  bondfire: Doc<'bondfires'>,
  args: {
    viewer: ViewerVisibilityContext
    viewerId: Id<'users'>
  },
) {
  const participants = new Map<Id<'users'>, { latestAt: number; videoCount: number }>()
  participants.set(bondfire.userId, { latestAt: bondfire.createdAt, videoCount: 1 })

  const isVisible = async (response: Doc<'bondfireVideos'>) => {
    if (
      response.moderationStatus === 'removed' ||
      (response.moderationStatus === 'pending_review' &&
        args.viewerId !== response.userId &&
        !args.viewer.isAdmin) ||
      !isPlayableVideoRecord(response)
    ) {
      return false
    }
    return await isUserContentVisibleToViewer(ctx, response.userId, args.viewer)
  }

  // Activity and avatars always use chronological order, including sparse and
  // R2-only threads. Sequence numbers can disagree with createdAt after retries.
  const responses = ctx.db
    .query('bondfireVideos')
    .withIndex('by_bondfire_created', (q) => q.eq('bondfireId', bondfire._id))
    .order('desc')
  let scanned = 0
  let newestVisibleAt = bondfire.createdAt
  let latestResponsePlayback: VideoPlaybackReference | null = null
  let latestResponseCreatorId: Id<'users'> | null = null
  const responseAuthors = new Set<Id<'users'>>()
  for await (const response of responses) {
    // Finish the newest timestamp's ties: the viewer may have posted at exactly
    // that time, which suppresses unread even if their avatar is not in the four.
    if (responseAuthors.size >= THREAD_AVATAR_LIMIT && response.createdAt < newestVisibleAt) {
      break
    }
    scanned++
    if (await isVisible(response)) {
      if (!latestResponsePlayback) {
        latestResponsePlayback = getPlayableVideoPlayback(response)
        latestResponseCreatorId = response.userId
      }
      newestVisibleAt = Math.max(newestVisibleAt, response.createdAt)
      if (await getUserCached(ctx, args.viewer, response.userId)) {
        responseAuthors.add(response.userId)
      }
      const current = participants.get(response.userId)
      participants.set(response.userId, {
        latestAt: Math.max(current?.latestAt ?? 0, response.createdAt),
        // This is a sample count, not the row total (bondfire.videoCount).
        videoCount: (current?.videoCount ?? 0) + 1,
      })
    }
    if (scanned === THREAD_RESPONSE_SCAN_LIMIT) break
  }

  return { participants, latestResponsePlayback, latestResponseCreatorId }
}

/**
 * Walk the detail screen's order (spark, then sequenceNumber), stopping at the
 * first playable, visible, unwatched video. A thread read marker does not mean
 * every video was watched. Iterate lazily so early matches avoid reading the
 * rest of the thread, without silently skipping responses beyond a fixed cap.
 * Callers must check the bondfire's visibility before invoking this helper.
 */
export async function getFirstUnwatchedResponder(
  ctx: QueryCtx,
  args: {
    bondfire: Doc<'bondfires'>
    viewerId: Id<'users'>
    viewer: ViewerVisibilityContext
  },
): Promise<PublicUser | null> {
  const { bondfire, viewerId, viewer } = args
  if (isPlayableVideoRecord(bondfire) && !(await isVideoWatchedByViewer(ctx, viewerId, bondfire))) {
    const user = await getUserCached(ctx, viewer, bondfire.userId)
    return user ? toPublicUser(user) : null
  }

  const responses = ctx.db
    .query('bondfireVideos')
    .withIndex('by_bondfire', (q) => q.eq('bondfireId', bondfire._id))
    .order('asc')

  for await (const response of responses) {
    if (response.userId === viewerId || !isPlayableVideoRecord(response)) continue
    if (
      response.moderationStatus === 'removed' ||
      (response.moderationStatus === 'pending_review' && !viewer.isAdmin)
    )
      continue
    if (!(await isUserContentVisibleToViewer(ctx, response.userId, viewer))) continue
    if (await isVideoWatchedByViewer(ctx, viewerId, response)) continue
    const user = await getUserCached(ctx, viewer, response.userId)
    return user ? toPublicUser(user) : null
  }
  return null
}

async function getParticipantThreadIds(ctx: QueryCtx, userId: Id<'users'>, candidateLimit: number) {
  const threadIds = new Set<Id<'bondfires'>>()

  const ownBondfires = await ctx.db
    .query('bondfires')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .order('desc')
    .take(candidateLimit)
  for (const bondfire of ownBondfires) {
    threadIds.add(bondfire._id)
  }

  const responses = await ctx.db
    .query('bondfireVideos')
    .withIndex('by_user', (q) => q.eq('userId', userId))
    .order('desc')
    .take(candidateLimit)
  for (const response of responses) {
    threadIds.add(response.bondfireId)
  }

  return threadIds
}

async function getPinnedUserIds(ctx: QueryCtx, ownerId: Id<'users'>) {
  const pins = await ctx.db
    .query('closeCirclePins')
    .withIndex('by_owner', (q) => q.eq('ownerId', ownerId))
    .collect()

  return new Set(pins.map((pin) => pin.pinnedUserId))
}

function getThreadActivityAt(
  bondfire: Doc<'bondfires'>,
  participantMap: Map<Id<'users'>, { latestAt: number; videoCount: number }>,
) {
  return Math.max(
    bondfire.createdAt,
    ...[...participantMap.values()].map((entry) => entry.latestAt),
  )
}

export async function buildThreadSummary(
  ctx: QueryCtx,
  args: {
    bondfire: Doc<'bondfires'>
    viewerId: Id<'users'>
    viewer: ViewerVisibilityContext
    pinnedUserIds: Set<Id<'users'>>
  },
): Promise<ThreadSummary | null> {
  const {
    participants: participantMap,
    latestResponsePlayback,
    latestResponseCreatorId,
  } = await getThreadResponseSummary(ctx, args.bondfire, {
    viewer: args.viewer,
    viewerId: args.viewerId,
  })
  const latestResponseCreator = latestResponseCreatorId
    ? await getUserCached(ctx, args.viewer, latestResponseCreatorId)
    : null
  const participantUsers = await Promise.all(
    [...participantMap.keys()].map((userId) => getUserCached(ctx, args.viewer, userId)),
  )
  const participants = participantUsers.flatMap((user) => {
    if (!user) {
      return []
    }

    const participation = participantMap.get(user._id)
    if (!participation) {
      return []
    }

    return [
      {
        user: toPublicUser(user),
        latestAt: participation.latestAt,
        videoCount: participation.videoCount,
        isPinned: args.pinnedUserIds.has(user._id),
      },
    ]
  })

  const lastActivityAt = getThreadActivityAt(args.bondfire, participantMap)
  const readMarker = await ctx.db
    .query('bondfireThreadReads')
    .withIndex('by_user_bondfire', (q) =>
      q.eq('userId', args.viewerId).eq('bondfireId', args.bondfire._id),
    )
    .first()
  const lastViewerActivityAt = participantMap.get(args.viewerId)?.latestAt ?? 0
  const unread =
    lastActivityAt > (readMarker?.lastReadAt ?? 0) && lastActivityAt > lastViewerActivityAt
  const hasNewReactions = await hasNewReactionsForViewer(
    ctx,
    args.bondfire,
    args.viewerId,
    readMarker ?? null,
  )
  const camp = args.bondfire.campId
    ? await getCampCached(ctx, args.viewer, args.bondfire.campId)
    : null
  participants.sort((a, b) => b.latestAt - a.latestAt)

  return {
    ...args.bondfire,
    camp,
    lastActivityAt,
    unread,
    hasNewReactions,
    participants,
    badge: null,
    latestResponseBondfireVideoId: latestResponsePlayback?.bondfireVideoId,
    latestResponseMuxPlaybackId: latestResponsePlayback?.muxPlaybackId,
    latestResponseMuxPlaybackPolicy: latestResponsePlayback?.muxPlaybackPolicy,
    ...(latestResponsePlayback && latestResponseCreator
      ? {
          latestResponseCreatorName:
            latestResponseCreator.displayName ?? latestResponseCreator.name,
          latestResponseCreatorPhotoUrl: latestResponseCreator.photoUrl,
        }
      : {}),
    firstUnwatchedResponder: null,
  }
}

async function listSharedThreads(
  ctx: QueryCtx,
  args: {
    viewerId: Id<'users'>
    pinnedUserId: Id<'users'>
    viewer: ViewerVisibilityContext
    pinnedUserIds: Set<Id<'users'>>
    limit: number
    candidateLimit: number
  },
) {
  const [viewerThreadIds, pinnedThreadIds] = await Promise.all([
    getParticipantThreadIds(ctx, args.viewerId, args.candidateLimit),
    getParticipantThreadIds(ctx, args.pinnedUserId, args.candidateLimit),
  ])
  const sharedThreadIds = [...viewerThreadIds].filter((threadId) => pinnedThreadIds.has(threadId))

  const threads: ThreadSummary[] = []
  for (const threadId of sharedThreadIds) {
    const bondfire = await ctx.db.get(threadId)
    if (!bondfire || !isPlayableVideoRecord(bondfire)) {
      continue
    }
    if (!(await isBondfireVisibleToViewer(ctx, bondfire, args.viewer))) {
      continue
    }

    const summary = await buildThreadSummary(ctx, {
      bondfire,
      viewerId: args.viewerId,
      viewer: args.viewer,
      pinnedUserIds: args.pinnedUserIds,
    })
    if (summary) {
      threads.push(summary)
    }
  }

  return threads.sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, args.limit)
}

async function listVisiblePrivateCampThreadsByUser(
  ctx: QueryCtx,
  args: {
    viewerId: Id<'users'>
    ownerId: Id<'users'>
    viewer: ViewerVisibilityContext
    pinnedUserIds: Set<Id<'users'>>
    limit: number
    candidateLimit: number
  },
) {
  const ownedBondfires = await ctx.db
    .query('bondfires')
    .withIndex('by_user', (q) => q.eq('userId', args.ownerId))
    .order('desc')
    .take(args.candidateLimit)

  const threads: ThreadSummary[] = []
  for (const bondfire of ownedBondfires) {
    if (!bondfire.campId || !isPlayableVideoRecord(bondfire)) {
      continue
    }

    const camp = await getCampCached(ctx, args.viewer, bondfire.campId)
    if (camp?.access !== 'invite' || !args.viewer.memberCampIds.has(camp._id)) {
      continue
    }

    const summary = await buildThreadSummary(ctx, {
      bondfire,
      viewerId: args.viewerId,
      viewer: args.viewer,
      pinnedUserIds: args.pinnedUserIds,
    })
    if (summary) {
      threads.push(summary)
    }
  }

  return threads.sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, args.limit)
}

function isListableMyFire(bondfire: Doc<'bondfires'>, userId: Id<'users'>) {
  // A creator keeps seeing their own fire while its on-device backup uploads
  // (videoStatus 'awaiting_recovery'). Hiding it until playable makes a
  // recording that is safely saved look like it was lost.
  const isRecoveringForCreator =
    bondfire.userId === userId && bondfire.videoStatus === 'awaiting_recovery'
  return isPlayableVideoRecord(bondfire) || isRecoveringForCreator
}

async function finalizeMyFireThreads(
  ctx: QueryCtx,
  args: {
    userId: Id<'users'>
    viewer: ViewerVisibilityContext
    threads: ThreadSummary[]
    pinnedFirst?: boolean
    pinnedBondfireIds: Set<Id<'bondfires'>>
    limit?: number
    /**
     * 'index' keeps the caller's membership-index order. Pages are stitched
     * together on the client, so re-sorting one page by the viewer's summary
     * time would interleave badly with the next page.
     */
    order: 'activity' | 'index'
  },
) {
  const threads = [...args.threads]
  const pinRank = (thread: ThreadSummary) =>
    args.pinnedFirst && args.pinnedBondfireIds.has(thread._id) ? 1 : 0
  // Array.prototype.sort is stable, so 'index' order survives the pin partition.
  threads.sort((a, b) => {
    const pinned = pinRank(b) - pinRank(a)
    if (pinned !== 0 || args.order === 'index') return pinned
    return b.lastActivityAt - a.lastActivityAt
  })

  // Resolve names only for returned unread rows; candidate summaries need no watch lookups.
  const visibleThreads = args.limit === undefined ? threads : threads.slice(0, args.limit)
  for (const thread of visibleThreads) {
    if (!thread.unread) continue
    thread.firstUnwatchedResponder =
      (await getFirstUnwatchedResponder(ctx, {
        bondfire: thread,
        viewerId: args.userId,
        viewer: args.viewer,
      })) ??
      thread.participants.find((participant) => participant.user._id !== args.userId)?.user ??
      null
  }
  return await addInviteBadgesToBondfires(ctx, args.userId, visibleThreads)
}

async function loadLegacyMyFires(
  ctx: QueryCtx,
  userId: Id<'users'>,
  limit: number,
  pinnedFirst: boolean | undefined,
) {
  const candidateLimit = limit * THREAD_CANDIDATE_MULTIPLIER
  const [threadIds, viewer, pinnedUserIds] = await Promise.all([
    getParticipantThreadIds(ctx, userId, candidateLimit),
    buildViewerVisibilityContext(ctx, userId),
    getPinnedUserIds(ctx, userId),
  ])
  const pinnedBondfireIds = new Set(viewer.user?.pinnedBondfireIds ?? [])
  const threads: ThreadSummary[] = []
  for (const threadId of threadIds) {
    const bondfire = await ctx.db.get(threadId)
    if (!bondfire || !isListableMyFire(bondfire, userId)) continue
    if (!(await isBondfireVisibleToViewer(ctx, bondfire, viewer))) continue
    const summary = await buildThreadSummary(ctx, {
      bondfire,
      viewerId: userId,
      viewer,
      pinnedUserIds,
    })
    if (summary) threads.push(summary)
  }
  return await finalizeMyFireThreads(ctx, {
    userId,
    viewer,
    threads,
    pinnedFirst,
    pinnedBondfireIds,
    limit,
    order: 'activity',
  })
}

async function loadIndexedMyFires(
  ctx: QueryCtx,
  userId: Id<'users'>,
  args: {
    numItems: number
    cursor: string | null
    endCursor?: string | null
    pinnedFirst?: boolean
  },
) {
  const [viewer, pinnedUserIds] = await Promise.all([
    buildViewerVisibilityContext(ctx, userId),
    getPinnedUserIds(ctx, userId),
  ])
  const pinnedBondfireIds = new Set(viewer.user?.pinnedBondfireIds ?? [])
  const result = await ctx.db
    .query('threadMemberships')
    .withIndex('by_user_activity', (q) => q.eq('userId', userId))
    .order('desc')
    .paginate({
      cursor: args.cursor,
      ...(args.endCursor ? { endCursor: args.endCursor } : {}),
      numItems: args.numItems,
      maximumRowsRead: args.numItems,
      maximumBytesRead: 500_000,
    })

  const bondfires: Doc<'bondfires'>[] = []
  for (const membership of result.page) {
    const bondfire = await ctx.db.get(membership.bondfireId)
    if (!bondfire || !isListableMyFire(bondfire, userId)) continue
    if (!(await isBondfireVisibleToViewer(ctx, bondfire, viewer))) continue
    bondfires.push(bondfire)
  }

  // Pins are at most eight. Put any that missed this activity page on the first
  // page so pin-first does not depend on scanning the whole index.
  if (args.pinnedFirst && args.cursor === null) {
    const seen = new Set(bondfires.map((bondfire) => bondfire._id))
    for (const pinnedId of viewer.user?.pinnedBondfireIds ?? []) {
      if (seen.has(pinnedId)) continue
      const bondfire = await ctx.db.get(pinnedId)
      if (!bondfire || !isListableMyFire(bondfire, userId)) continue
      const member = await ctx.db
        .query('threadMemberships')
        .withIndex('by_user_bondfire', (q) => q.eq('userId', userId).eq('bondfireId', pinnedId))
        .unique()
      if (!member) continue
      if (!(await isBondfireVisibleToViewer(ctx, bondfire, viewer))) continue
      bondfires.push(bondfire)
    }
  }

  const threads: ThreadSummary[] = []
  for (const bondfire of bondfires) {
    const summary = await buildThreadSummary(ctx, {
      bondfire,
      viewerId: userId,
      viewer,
      pinnedUserIds,
    })
    if (summary) threads.push(summary)
  }
  const page = await finalizeMyFireThreads(ctx, {
    userId,
    viewer,
    threads,
    pinnedFirst: args.pinnedFirst && args.cursor === null,
    pinnedBondfireIds,
    order: 'index',
  })
  return { ...result, page }
}

function finishedMyFiresPage<T>(page: T[], cursor: string | null) {
  return { page, isDone: true, continueCursor: cursor ?? 'done' }
}

export const listMyFires = query({
  args: {
    limit: v.optional(v.number()),
    pinnedFirst: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) return []
    const limit = clampLimit(args.limit)
    // Installed clients keep this capped array. Once the index exists, the cap
    // is an indexed page instead of a candidate scan. New clients use listMyFiresPage.
    if (!(await threadMembershipIndexReady(ctx))) {
      return await loadLegacyMyFires(ctx, userId, limit, args.pinnedFirst)
    }
    const indexed = await loadIndexedMyFires(ctx, userId, {
      numItems: limit,
      cursor: null,
      pinnedFirst: args.pinnedFirst,
    })
    return indexed.page
  },
})

/** Load-more My Fires. Falls back to one legacy page until the membership backfill finishes. */
export const listMyFiresPage = query({
  args: {
    paginationOpts: paginationOptsValidator,
    pinnedFirst: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) return finishedMyFiresPage([], args.paginationOpts.cursor)
    if (!(await threadMembershipIndexReady(ctx))) {
      if (args.paginationOpts.cursor) return finishedMyFiresPage([], args.paginationOpts.cursor)
      // One legacy window, then stop. A short page here would hide history the
      // index has not recorded yet.
      const page = await loadLegacyMyFires(ctx, userId, MAX_THREAD_LIMIT, args.pinnedFirst)
      return finishedMyFiresPage(page, null)
    }
    const numItems = boundedInteger(args.paginationOpts.numItems, {
      defaultValue: MY_FIRES_PAGE_DEFAULT,
      min: 1,
      max: MY_FIRES_PAGE_MAX,
      name: 'paginationOpts.numItems',
    })
    return await loadIndexedMyFires(ctx, userId, {
      numItems,
      cursor: args.paginationOpts.cursor,
      endCursor: args.paginationOpts.endCursor,
      pinnedFirst: args.pinnedFirst,
    })
  },
})

export const listCloseCircle = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) {
      return []
    }

    const [pins, viewer, pinnedUserIds] = await Promise.all([
      ctx.db
        .query('closeCirclePins')
        .withIndex('by_owner', (q) => q.eq('ownerId', userId))
        .take(CLOSE_CIRCLE_LIMIT),
      buildViewerVisibilityContext(ctx, userId),
      getPinnedUserIds(ctx, userId),
    ])

    const entries = []
    for (const pin of pins) {
      if (!(await isUserContentVisibleToViewer(ctx, pin.pinnedUserId, viewer))) continue
      const user = await getUserCached(ctx, viewer, pin.pinnedUserId)
      if (!user) {
        continue
      }

      const [sharedThreads, privateCampThreads] = await Promise.all([
        listSharedThreads(ctx, {
          viewerId: userId,
          pinnedUserId: pin.pinnedUserId,
          viewer,
          pinnedUserIds,
          limit: 3,
          candidateLimit: CLOSE_CIRCLE_THREAD_CANDIDATE_LIMIT,
        }),
        listVisiblePrivateCampThreadsByUser(ctx, {
          viewerId: userId,
          ownerId: pin.pinnedUserId,
          viewer,
          pinnedUserIds,
          limit: 3,
          candidateLimit: CLOSE_CIRCLE_THREAD_CANDIDATE_LIMIT,
        }),
      ])
      const threadsById = new Map<Id<'bondfires'>, ThreadSummary>()
      for (const thread of [...sharedThreads, ...privateCampThreads]) {
        threadsById.set(thread._id, thread)
      }
      const threads = [...threadsById.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt)

      entries.push({
        pin,
        user: toPublicUser(user),
        sharedThreads,
        privateCampThreads,
        primaryThread: threads[0] ?? null,
      })
    }

    return entries
  },
})

/**
 * Whether a thread participant should see its reactions as new: someone else
 * reacted after the viewer last opened the thread (no read marker counts as
 * never opened). Non-participants never see it. Pass `readMarker` when the
 * caller already loaded it; `undefined` means "look it up".
 */
export async function hasNewReactionsForViewer(
  ctx: QueryCtx,
  bondfire: Doc<'bondfires'>,
  viewerId: Id<'users'> | null,
  readMarker?: Doc<'bondfireThreadReads'> | null,
): Promise<boolean> {
  const lastReactionAt = bondfire.threadLastReactionAt
  if (!viewerId || !lastReactionAt || !bondfire.threadReactionTotal) return false
  if (bondfire.threadLastReactorId === viewerId) return false
  const marker =
    readMarker !== undefined
      ? readMarker
      : await ctx.db
          .query('bondfireThreadReads')
          .withIndex('by_user_bondfire', (q) =>
            q.eq('userId', viewerId).eq('bondfireId', bondfire._id),
          )
          .first()
  if (marker && marker.lastReadAt >= lastReactionAt) return false
  return await isThreadParticipant(ctx, bondfire, viewerId)
}

/** Match the existing participant rules, reading only this user's responses. */
export async function isThreadParticipant(
  ctx: QueryCtx,
  bondfire: Doc<'bondfires'>,
  userId: Id<'users'>,
): Promise<boolean> {
  if (bondfire.userId === userId) return true
  const responses = ctx.db
    .query('bondfireVideos')
    .withIndex('by_bondfire_user', (q) => q.eq('bondfireId', bondfire._id).eq('userId', userId))
  // Stop at the first qualifying response; do not cap the search, as an older
  // playable response still grants participation after failed/expired uploads.
  for await (const response of responses) {
    if (
      response.moderationStatus !== 'removed' &&
      response.moderationStatus !== 'pending_review' &&
      isPlayableVideoRecord(response)
    ) {
      return true
    }
  }
  return false
}

export const markThreadRead = mutation({
  args: {
    bondfireId: v.id('bondfires'),
    // Paginated detail cannot infer membership from its loaded participants.
    // Keep the indexed server check authoritative, with a no-op for observers.
    skipNonParticipant: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) {
      throwUserError('Not authenticated')
    }

    const bondfire = await ctx.db.get(args.bondfireId)
    if (!bondfire) {
      throwUserError('Bondfire not found')
    }

    if (!(await isThreadParticipant(ctx, bondfire, userId))) {
      if (args.skipNonParticipant) return null
      throwUserError('Only thread participants can mark this Bondfire read')
    }

    const now = Date.now()
    const existing = await ctx.db
      .query('bondfireThreadReads')
      .withIndex('by_user_bondfire', (q) =>
        q.eq('userId', userId).eq('bondfireId', args.bondfireId),
      )
      .first()

    if (existing) {
      await ctx.db.patch(existing._id, {
        lastReadAt: now,
        updatedAt: now,
      })
      return existing._id
    }

    return await ctx.db.insert('bondfireThreadReads', {
      userId,
      bondfireId: args.bondfireId,
      lastReadAt: now,
      createdAt: now,
      updatedAt: now,
    })
  },
})

export const pinPerson = mutation({
  args: {
    userId: v.id('users'),
  },
  handler: async (ctx, args) => {
    const ownerId = await auth.getUserId(ctx)
    if (!ownerId) {
      throwUserError('Not authenticated')
    }
    await assertUsersMayInteract(ctx, ownerId, args.userId)
    if (ownerId === args.userId) {
      throwUserError('You cannot pin yourself')
    }

    const pinnedUser = await ctx.db.get(args.userId)
    if (!pinnedUser) {
      throwUserError('User not found')
    }

    const existing = await ctx.db
      .query('closeCirclePins')
      .withIndex('by_owner_pinned', (q) => q.eq('ownerId', ownerId).eq('pinnedUserId', args.userId))
      .first()
    if (existing) {
      return existing._id
    }

    const pins = await ctx.db
      .query('closeCirclePins')
      .withIndex('by_owner', (q) => q.eq('ownerId', ownerId))
      .collect()
    if (pins.length >= 8) {
      throwUserError('Close Circle is full')
    }

    const now = Date.now()
    const nextOrder = pins.reduce((highest, pin) => Math.max(highest, pin.order), -1) + 1
    return await ctx.db.insert('closeCirclePins', {
      ownerId,
      pinnedUserId: args.userId,
      order: nextOrder,
      createdAt: now,
      updatedAt: now,
    })
  },
})

export const unpinPerson = mutation({
  args: {
    userId: v.id('users'),
  },
  handler: async (ctx, args) => {
    const ownerId = await auth.getUserId(ctx)
    if (!ownerId) {
      throwUserError('Not authenticated')
    }

    const existing = await ctx.db
      .query('closeCirclePins')
      .withIndex('by_owner_pinned', (q) => q.eq('ownerId', ownerId).eq('pinnedUserId', args.userId))
      .first()
    if (!existing) {
      return { removed: false }
    }

    await ctx.db.delete(existing._id)
    return { removed: true }
  },
})
