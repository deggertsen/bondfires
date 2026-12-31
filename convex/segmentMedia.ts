import { ConvexError, v } from 'convex/values'
import { mediaBackendEnabled } from '../packages/media/src/environment'
import {
  MAX_SEGMENT_BYTES,
  MAX_SEGMENTS,
  MAX_THUMBNAIL_BYTES,
  MEDIA_AUDIENCE,
  signCapability,
} from '../packages/media/src/protocol'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from './_generated/server'
import { auth } from './auth'
import {
  buildViewerVisibilityContext,
  isBondfireVisibleToViewer,
  isUserContentVisibleToViewer,
  type ViewerVisibilityContext,
} from './bondfireVisibility'
import { isModeratedContentVisible } from './contentSafety'
import { getEntitlementSubscriptionTier, getTierMaxVideoDurationMs } from './entitlements'
import { throwUserError } from './errors'
import { recordingMaxDurationSeconds } from './lib/recordingLimits'
import { readTranscriptBody } from './lib/transcriptBody'
import { getSegmentVideoStatus, isPlayableVideoRecord } from './lib/videoLifecycle'
import { countResponse, uncountResponse } from './responseCounts'
import { enqueueTranscription } from './segmentTranscription'
import { assertCanViewBondfire, assertCanViewResponse, createPendingVideoRecord } from './videos'

function isMediaEnabled() {
  return mediaBackendEnabled(
    process.env.CONVEX_CLOUD_URL,
    process.env.SEGMENT_MEDIA_ENABLED,
    process.env.INTERNAL_SEGMENT_MEDIA,
  )
}
export function requireSegmentMedia() {
  if (!isMediaEnabled()) throwUserError('Segment media is disabled')
}
async function requireUser(ctx: QueryCtx | MutationCtx) {
  requireSegmentMedia()
  const userId = await auth.getUserId(ctx)
  const user = userId && (await ctx.db.get(userId))
  if (!user || user.accountDeletionStatus) throwUserError('Sign in required')
  return user._id
}
async function linkedAccess(
  ctx: QueryCtx,
  recording: Doc<'segmentRecordings'>,
  userId: Id<'users'>,
) {
  const user = await ctx.db.get(userId)
  const owner = await ctx.db.get(recording.userId)
  if (
    !user ||
    user.accountDeletionStatus ||
    !owner ||
    owner.accountDeletionStatus ||
    recording.status === 'cancelled'
  )
    throwUserError('Forbidden')
  if (recording.responseId) {
    const response = await ctx.db.get(recording.responseId)
    const bondfire = response && (await ctx.db.get(response.bondfireId))
    if (!response || !bondfire || response.segmentRecordingId !== recording._id)
      throwUserError('Forbidden')
    await assertCanViewResponse(ctx, { userId, bondfire, response })
  } else {
    const bondfire = recording.bondfireId && (await ctx.db.get(recording.bondfireId))
    if (!bondfire || bondfire.segmentRecordingId !== recording._id) throwUserError('Forbidden')
    await assertCanViewBondfire(ctx, { userId, bondfire })
  }
}
export const begin = mutation({
  args: {
    localId: v.string(),
    isResponse: v.boolean(),
    bondfireId: v.optional(v.id('bondfires')),
    campId: v.optional(v.id('camps')),
    personalCamp: v.optional(v.boolean()),
    tags: v.optional(v.array(v.string())),
    // Released internal clients persist null when recording without a draft.
    // Accept it so their durable upload journals can recover after an update.
    draftBondfireId: v.optional(v.union(v.id('bondfires'), v.null())),
  },
  handler: async (ctx, args) => {
    try {
      return await beginRecording(ctx, args)
    } catch (error) {
      if (error instanceof ConvexError) {
        // The mutation rolls back, so this console line is the only server copy.
        // The client writes the durable row from ConvexError.data.
        console.warn('[segmentMedia:begin] rejected', {
          localId: args.localId,
          isResponse: args.isResponse,
          personalCamp: args.personalCamp === true,
          campId: args.campId,
          bondfireId: args.bondfireId,
          reason: typeof error.data === 'string' ? error.data : 'rejected',
        })
        throw error
      }
      // Prod redacts raw throws to "Server Error", and this mutation rolls
      // back, so the console line is the only copy of the real cause.
      console.error('[segmentMedia:begin] unexpected error', {
        localId: args.localId,
        isResponse: args.isResponse,
        personalCamp: args.personalCamp === true,
        campId: args.campId,
        bondfireId: args.bondfireId,
        draftBondfireId: args.draftBondfireId,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      })
      throwUserError('Could not start this upload. It will retry.')
    }
  },
})

async function beginRecording(
  ctx: MutationCtx,
  args: {
    localId: string
    isResponse: boolean
    bondfireId?: Id<'bondfires'>
    campId?: Id<'camps'>
    personalCamp?: boolean
    tags?: string[]
    draftBondfireId?: Id<'bondfires'> | null
  },
) {
  const userId = await requireUser(ctx)
  if (!/^[a-f0-9-]{36}$/.test(args.localId)) throwUserError('Invalid recording identifier')
  const existing = await ctx.db
    .query('segmentRecordings')
    .withIndex('by_owner_local', (q) => q.eq('userId', userId).eq('localId', args.localId))
    .unique()
  if (existing) {
    await linkedAccess(ctx, existing, userId)
    const recordId = existing.responseId ?? existing.bondfireId
    if (!recordId) throwUserError('Missing recording destination')
    return {
      recordingId: existing._id,
      recordId,
      maxDuration: existing.maxDuration,
    }
  }
  const parent = args.bondfireId ? await ctx.db.get(args.bondfireId) : null
  const campId = args.campId ?? parent?.campId
  const camp = campId ? await ctx.db.get(campId) : null
  const maxDuration = recordingMaxDurationSeconds(
    camp,
    getTierMaxVideoDurationMs(await getEntitlementSubscriptionTier(ctx, userId)),
  )
  const now = Date.now()
  const recordingId = await ctx.db.insert('segmentRecordings', {
    userId,
    localId: args.localId,
    status: 'uploading',
    segmentCount: 0,
    duration: 0,
    maxDuration,
    createdAt: now,
    updatedAt: now,
  })
  const result = await createPendingVideoRecord(ctx, {
    ...args,
    draftBondfireId: args.draftBondfireId ?? undefined,
    userId,
    segmentRecordingId: recordingId,
    playbackPolicy: 'signed',
    width: 720,
    height: 1280,
  })
  await ctx.db.patch(
    recordingId,
    result.recordType === 'response'
      ? { responseId: result.recordId as Id<'bondfireVideos'> }
      : { bondfireId: result.recordId as Id<'bondfires'> },
  )
  return { recordingId, recordId: result.recordId, maxDuration }
}

/** Observe an upload's destination without putting a network request before capture. */
export const getOwnRecording = query({
  args: { localId: v.string() },
  handler: async (ctx, { localId }) => {
    requireSegmentMedia()
    const userId = await auth.getUserId(ctx)
    const user = userId && (await ctx.db.get(userId))
    if (!user || user.accountDeletionStatus) return null
    const recording = await ctx.db
      .query('segmentRecordings')
      .withIndex('by_owner_local', (q) => q.eq('userId', user._id).eq('localId', localId))
      .unique()
    if (!recording || recording.status === 'cancelled') return null
    const response = recording.responseId ? await ctx.db.get(recording.responseId) : null
    const bondfireId = response?.bondfireId ?? recording.bondfireId
    const bondfire = bondfireId ? await ctx.db.get(bondfireId) : null
    const linked = recording.responseId ? response : bondfire
    if (!bondfire || !linked || linked.segmentRecordingId !== recording._id) return null
    return {
      bondfireId: bondfire._id,
      responseId: response?._id,
      videoStatus: linked.videoStatus,
    }
  },
})
/** Only the active player subscribes to this growing timeline. */
export const playbackDuration = query({
  args: { recordingId: v.id('segmentRecordings') },
  handler: async (ctx, { recordingId }) => {
    const userId = await requireUser(ctx)
    const recording = await ctx.db.get(recordingId)
    if (!recording) throwUserError('Video unavailable')
    await linkedAccess(ctx, recording, userId)
    return recording.duration
  },
})
export const authorize = internalQuery({
  args: {
    recordingId: v.id('segmentRecordings'),
    userId: v.id('users'),
    operation: v.union(v.literal('upload'), v.literal('read')),
  },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, args.userId)
    if (
      args.operation === 'upload' &&
      (recording.userId !== args.userId || recording.createdAt < Date.now() - 7 * 86400_000)
    )
      throw new Error('Forbidden')
    return recording
  },
})
export const capability = action({
  args: {
    recordingId: v.id('segmentRecordings'),
    operation: v.union(v.literal('upload'), v.literal('read')),
  },
  handler: async (ctx, args): Promise<{ token: string; baseUrl: string; expiresAt: number }> => {
    requireSegmentMedia()
    const userId = await auth.getUserId(ctx)
    if (!userId) throw new Error('Sign in required')
    await ctx.runQuery(internal.segmentMedia.authorize, { ...args, userId })
    const baseUrl = process.env.MEDIA_WORKER_URL
    const secret = process.env.MEDIA_TOKEN_SECRET
    if (!baseUrl || !secret) throw new Error('Media is not configured')
    const expiresAt = Date.now() + (args.operation === 'upload' ? 30 : 720) * 60_000
    const token = await signCapability(
      { audience: MEDIA_AUDIENCE, ...args, userId, expiresAt },
      secret,
    )
    return { token, baseUrl: `${baseUrl}/v1/${args.recordingId}`, expiresAt }
  },
})
async function updatePlayable(ctx: MutationCtx, recording: Doc<'segmentRecordings'>) {
  const videoStatus = getSegmentVideoStatus(recording)
  if (videoStatus !== 'ready' && videoStatus !== 'live') return
  const complete = videoStatus === 'ready'
  const durationMs = Math.round(recording.duration * 1000)
  // The recording and HLS timeline carry the growing duration. Updating the
  // feed/thread document for every fragment invalidates its subscribers.
  // Publish only lifecycle transitions and the authoritative final duration.
  if (recording.responseId) {
    const video = await ctx.db.get(recording.responseId)
    if (!video) throw new Error('Forbidden')
    if (video.videoStatus !== videoStatus || (complete && video.durationMs !== durationMs))
      await ctx.db.patch(video._id, { videoStatus, durationMs })
    await countResponse(ctx, video)
    if (!isPlayableVideoRecord(video)) {
      await ctx.scheduler.runAfter(0, internal.sendNotification.notifyBondfireResponse, {
        bondfireId: video.bondfireId,
        bondfireVideoId: video._id,
        responderId: video.userId,
        responderName: video.creatorName ?? 'Someone',
      })
    }
  } else if (recording.bondfireId) {
    const bondfire = await ctx.db.get(recording.bondfireId)
    if (!bondfire) throw new Error('Forbidden')
    if (bondfire.videoStatus !== videoStatus || (complete && bondfire.durationMs !== durationMs))
      await ctx.db.patch(recording.bondfireId, {
        videoStatus,
        durationMs,
        updatedAt: Date.now(),
      })
    if (!isPlayableVideoRecord(bondfire)) {
      await ctx.scheduler.runAfter(0, internal.sendNotification.notifyCampBondfire, {
        bondfireId: bondfire._id,
        creatorId: bondfire.userId,
        creatorName: bondfire.creatorName ?? 'Someone',
      })
    }
  }
  if (complete) {
    await materializeDurations(ctx, recording)
    if (recording.status !== 'ready') await ctx.db.patch(recording._id, { status: 'ready' })
    await enqueueTranscription(ctx, recording._id)
  }
}
export const receipt = internalMutation({
  args: {
    recordingId: v.id('segmentRecordings'),
    userId: v.id('users'),
    index: v.number(),
    duration: v.number(),
    size: v.number(),
    checksum: v.string(),
  },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording || recording.userId !== args.userId) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, args.userId)
    const { index, duration, size, checksum } = args
    if (
      !Number.isInteger(index) ||
      index < -1 ||
      index >= MAX_SEGMENTS ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > MAX_SEGMENT_BYTES ||
      !/^[a-f0-9]{64}$/.test(checksum)
    )
      throw new Error('Invalid segment')
    if (index === -1) {
      if (recording.initChecksum && recording.initChecksum !== checksum)
        throw new Error('Conflicting initialization')
      if (recording.initChecksum === checksum) return
      await ctx.db.patch(recording._id, { initChecksum: checksum, updatedAt: Date.now() })
      return
    }
    const old = await ctx.db
      .query('mediaSegments')
      .withIndex('by_recording_index', (q) => q.eq('recordingId', recording._id).eq('index', index))
      .unique()
    if (old) {
      if (old.checksum !== checksum || old.size !== size || old.duration !== duration)
        throw new Error('Conflicting segment')
      return
    }
    if (
      !recording.initChecksum ||
      index !== recording.segmentCount ||
      (recording.finalCount !== undefined && index >= recording.finalCount) ||
      duration <= 0 ||
      duration > 15 ||
      !Number.isFinite(duration) ||
      recording.duration + duration > recording.maxDuration + 1
    )
      throw new Error('Invalid media timeline')
    await ctx.db.insert('mediaSegments', {
      recordingId: recording._id,
      index,
      duration,
      size,
      checksum,
    })
    // Keep the playlist cache off this row. Receipts are ordered (index ===
    // segmentCount), so seed at 0 and append; a gap keeps no partial cache
    // and is materialized by finalization or daily reconciliation.
    const durationsCached = await appendCachedDuration(ctx, recording, index, duration)
    const next = {
      ...recording,
      segmentCount: index + 1,
      duration: recording.duration + duration,
      durations: undefined,
      durationsCached,
      updatedAt: Date.now(),
    }
    await ctx.db.patch(recording._id, {
      segmentCount: next.segmentCount,
      duration: next.duration,
      // Clear stale inline data and keep the flag true only for a complete cache.
      durations: undefined,
      durationsCached,
      updatedAt: next.updatedAt,
    })
    await updatePlayable(ctx, next)
  },
})
export const finish = mutation({
  args: { recordingId: v.id('segmentRecordings'), segmentCount: v.number() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx)
    const recording = await ctx.db.get(args.recordingId)
    if (!recording || recording.userId !== userId) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, userId)
    if (
      !Number.isInteger(args.segmentCount) ||
      args.segmentCount < 1 ||
      args.segmentCount > MAX_SEGMENTS ||
      args.segmentCount < recording.segmentCount ||
      (recording.finalCount !== undefined && recording.finalCount !== args.segmentCount)
    )
      throw new Error('Invalid final segment count')
    if (recording.finalCount !== args.segmentCount) {
      await ctx.db.patch(recording._id, { finalCount: args.segmentCount, updatedAt: Date.now() })
      // One stop signal on the thread row, never a per-fragment duration write.
      const targetId = recording.responseId ?? recording.bondfireId
      if (targetId && recording.segmentCount < args.segmentCount) {
        await ctx.db.patch(targetId, { recordingStopped: true })
      }
    }
    await updatePlayable(ctx, { ...recording, finalCount: args.segmentCount })
    return { complete: recording.segmentCount === args.segmentCount }
  },
})
export const timeline = internalQuery({
  args: {
    recordingId: v.id('segmentRecordings'),
    userId: v.id('users'),
    index: v.union(v.number(), v.null()),
  },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, args.userId)
    if (
      args.index !== null &&
      (args.index < -1 || !Number.isInteger(args.index) || args.index >= recording.segmentCount)
    )
      throw new Error('Forbidden')
    // Per-fragment reads only authorize. Do not touch the playlist cache;
    // that array is what made every segment request re-read the whole timeline.
    // A query cannot persist the legacy fallback. Until reconciliation writes
    // the cache, serve the original fragment indexes and durations unchanged.
    const cached = args.index === null ? await readCachedDurations(ctx, recording) : undefined
    const segments =
      args.index !== null
        ? []
        : cached
          ? cached.map((duration, index) => ({ index, duration }))
          : await readTimelineSegments(ctx, recording._id)
    return {
      complete: recording.status === 'ready',
      segments,
    }
  },
})

async function readTimelineSegments(ctx: QueryCtx, recordingId: Id<'segmentRecordings'>) {
  const segments = await ctx.db
    .query('mediaSegments')
    .withIndex('by_recording_index', (q) => q.eq('recordingId', recordingId))
    .take(MAX_SEGMENTS)
  return segments.map(({ index, duration }) => ({ index, duration }))
}

async function timelineRow(ctx: QueryCtx, recordingId: Id<'segmentRecordings'>) {
  return await ctx.db
    .query('segmentTimelines')
    .withIndex('by_recording', (q) => q.eq('recordingId', recordingId))
    .unique()
}

/** Legacy inline array, only while it still matches the expected length. */
function legacyDurations(recording: Doc<'segmentRecordings'>, expectedLength: number) {
  return recording.durations?.length === expectedLength ? recording.durations : undefined
}

/**
 * Playlist cache. Segment authorization must not call this: the array grows
 * with the recording, and reading it on every fragment dominated DB egress.
 * A legacy inline array is served as-is so migration does not add a read.
 */
async function readCachedDurations(ctx: QueryCtx, recording: Doc<'segmentRecordings'>) {
  if (!recording.durationsCached) return legacyDurations(recording, recording.segmentCount)
  const row = await timelineRow(ctx, recording._id)
  return row && row.durations.length === recording.segmentCount ? row.durations : undefined
}

/** Extend the side cache. Returns false when the prefix is not contiguous. */
async function appendCachedDuration(
  ctx: MutationCtx,
  recording: Doc<'segmentRecordings'>,
  index: number,
  duration: number,
) {
  const row = await timelineRow(ctx, recording._id)
  const base =
    index === 0
      ? []
      : row && row.durations.length === index
        ? row.durations
        : legacyDurations(recording, index)
  if (!base) return false
  const durations = [...base, duration]
  if (row) await ctx.db.patch(row._id, { durations })
  else await ctx.db.insert('segmentTimelines', { recordingId: recording._id, durations })
  return true
}

/** All completion paths and daily reconciliation migrate legacy recordings once. */
async function materializeDurations(ctx: MutationCtx, recording: Doc<'segmentRecordings'>) {
  // The flag avoids reading the array or fragments again on retries.
  if (recording.durationsCached || recording.segmentCount === 0) return
  const durations =
    legacyDurations(recording, recording.segmentCount) ?? (await backfillDurations(ctx, recording))
  if (!durations) return
  const row = await timelineRow(ctx, recording._id)
  if (row) await ctx.db.patch(row._id, { durations })
  else await ctx.db.insert('segmentTimelines', { recordingId: recording._id, durations })
  await ctx.db.patch(recording._id, { durations: undefined, durationsCached: true })
}

/** Only a complete, contiguous timeline can be represented by an index-aligned cache. */
async function backfillDurations(
  ctx: QueryCtx,
  recording: Doc<'segmentRecordings'>,
): Promise<number[] | undefined> {
  const segments = await readTimelineSegments(ctx, recording._id)
  if (
    segments.length !== recording.segmentCount ||
    segments.some((segment, index) => segment.index !== index)
  )
    return undefined
  return segments.map(({ duration }) => duration)
}

const CACHED_READY_CHECK_DAYS = 7

/** Spreads full checks of cached ready rows across the week by creation time. */
export function cachedReadyRowDueForFullCheck(
  recording: Pick<Doc<'segmentRecordings'>, '_creationTime'>,
  now: number,
) {
  const day = Math.floor(now / 86400_000) % CACHED_READY_CHECK_DAYS
  return Math.floor(recording._creationTime) % CACHED_READY_CHECK_DAYS === day
}

/** Recheck destructive eligibility in the revocation transaction as well as discovery. */
async function cleanupDisposition(
  ctx: QueryCtx,
  recording: Doc<'segmentRecordings'>,
  now: number,
): Promise<'delete' | 'finalize' | 'materialize' | null> {
  if (recording.status === 'cancelled') return 'delete'
  // Delete paths call cancelSegmentMedia themselves, so most cached ready rows
  // skip the owner/parent reads. Each one still gets the full check one day a
  // week, which catches account deletion, expiry, and any path that skipped it.
  if (
    recording.status === 'ready' &&
    recording.durationsCached &&
    !cachedReadyRowDueForFullCheck(recording, now)
  )
    return null
  const owner = await ctx.db.get(recording.userId)
  const response = recording.responseId ? await ctx.db.get(recording.responseId) : null
  const source = recording.bondfireId
    ? await ctx.db.get(recording.bondfireId)
    : response
      ? await ctx.db.get(response.bondfireId)
      : null
  if (
    !owner ||
    owner.accountDeletionStatus ||
    !source ||
    (recording.responseId && !response) ||
    (source.expiresAt !== undefined && source.expiresAt <= now)
  )
    return 'delete'
  if (recording.status !== 'uploading') {
    // Ready rows on the daily reconcile pass also materialize durations for
    // recordings that predate the side cache. The flag is on this row, so the
    // check does not read the duration array.
    if (recording.status === 'ready' && recording.segmentCount > 0 && !recording.durationsCached)
      return 'materialize'
    return null
  }
  // Fresh uploads are owned by their receipts; nothing is due yet.
  if (recording.createdAt >= now - 7 * 86400_000) return null
  // Past the recovery window, a destination no longer pointing at this
  // recording can never resume: it was replaced by a retry, re-attach, or a
  // finalize elsewhere. Leaving it uploading keeps it in the 5-minute sweep
  // forever, re-reading owner and destination every hourly pass.
  const destination = response ?? source
  if (destination.segmentRecordingId !== recording._id) return 'delete'
  return recording.initChecksum && recording.segmentCount > 0 ? 'finalize' : 'delete'
}

export const cleanupPage = internalQuery({
  args: {
    cursor: v.union(v.string(), v.null()),
    cutoff: v.optional(v.number()),
    mode: v.optional(
      v.union(v.literal('uploading'), v.literal('cancelled'), v.literal('reconcile')),
    ),
    reconcileStatus: v.optional(v.union(v.literal('ready'), v.literal('uploading'))),
  },
  handler: async (ctx, { cursor, mode, cutoff, reconcileStatus }) => {
    requireSegmentMedia()
    const cleanupMode = mode ?? (cursor ? 'reconcile' : 'uploading')
    const now = Date.now()
    // Reconciliation visits ready and uploading indexes once daily. Cancelled
    // recordings remain covered by the hourly indexed tombstone retry.
    const candidates = ctx.db.query('segmentRecordings').withIndex('by_status_created', (q) => {
      if (cleanupMode === 'reconcile') return q.eq('status', reconcileStatus ?? 'ready')
      if (cleanupMode === 'uploading')
        return q.eq('status', 'uploading').lt('createdAt', cutoff ?? now - 7 * 86400_000)
      return q.eq('status', 'cancelled')
    })
    // Old scheduled continuations (with reconcile mode or no mode) contain a
    // full-table cursor. Restart them on the ready index instead of reusing an
    // incompatible cursor. New continuations always carry their index status.
    const indexedCursor = cleanupMode === 'reconcile' && !reconcileStatus ? null : cursor
    const page = await candidates.paginate({ cursor: indexedCursor, numItems: 50 })
    const ids: Id<'segmentRecordings'>[] = []
    const interrupted: Id<'segmentRecordings'>[] = []
    const materialize: Id<'segmentRecordings'>[] = []
    for (const recording of page.page) {
      const disposition = await cleanupDisposition(ctx, recording, now)
      if (disposition === 'delete') ids.push(recording._id)
      else if (disposition === 'finalize') interrupted.push(recording._id)
      else if (disposition === 'materialize') materialize.push(recording._id)
    }
    return {
      ids,
      interrupted,
      materialize,
      cursor: page.isDone ? null : page.continueCursor,
    }
  },
})
/** End a long-interrupted recording at its durable prefix instead of deleting playable video. */
export const finalizeInterrupted = internalMutation({
  args: { recordingId: v.id('segmentRecordings') },
  handler: async (ctx, { recordingId }) => {
    requireSegmentMedia()
    const record = await ctx.db.get(recordingId)
    if (
      !record ||
      record.status !== 'uploading' ||
      record.createdAt >= Date.now() - 7 * 86400_000 ||
      !record.initChecksum ||
      !record.segmentCount
    )
      return
    try {
      // linkedAccess checks the destination's recording ID for roots and responses.
      await linkedAccess(ctx, record, record.userId)
    } catch {
      return // Deletion/revocation is handled by the next cleanup scan.
    }
    const finished = { ...record, finalCount: record.segmentCount, updatedAt: Date.now() }
    await ctx.db.patch(record._id, {
      finalCount: finished.finalCount,
      updatedAt: finished.updatedAt,
    })
    await updatePlayable(ctx, finished)
  },
})

/**
 * Materialize denormalized durations for a legacy recording that predates the
 * field. Idempotent; the daily reconcile discovers candidates, not the
 * frequent sweep.
 */
export const backfillRecordingDurations = internalMutation({
  args: { recordingId: v.id('segmentRecordings') },
  handler: async (ctx, { recordingId }) => {
    requireSegmentMedia()
    const record = await ctx.db.get(recordingId)
    if (!record || record.status === 'cancelled' || record.segmentCount === 0) return
    await materializeDurations(ctx, record)
  },
})

export const revoke = internalMutation({
  args: {
    recordingId: v.id('segmentRecordings'),
    onlyIfCleanupEligible: v.optional(v.boolean()),
  },
  handler: async (ctx, { recordingId, onlyIfCleanupEligible }) => {
    requireSegmentMedia()
    const record = await ctx.db.get(recordingId)
    if (!record) return false
    if (onlyIfCleanupEligible && (await cleanupDisposition(ctx, record, Date.now())) !== 'delete')
      return false
    if (record.status !== 'cancelled') {
      await ctx.db.patch(recordingId, { status: 'cancelled', updatedAt: Date.now() })
      const sourceId = record.responseId ?? record.bondfireId
      const source = sourceId && (await ctx.db.get(sourceId))
      if (source && source.segmentRecordingId === record._id) {
        if ('bondfireId' in source) await uncountResponse(ctx, source)
        await ctx.db.patch(source._id, { videoStatus: 'errored' })
      }
    }
    return true
  },
})
export const purge = internalMutation({
  args: { recordingId: v.id('segmentRecordings') },
  handler: async (ctx, { recordingId }) => {
    requireSegmentMedia()
    const tombstone = await ctx.db.get(recordingId)
    if (
      !tombstone ||
      tombstone.status !== 'cancelled' ||
      tombstone.updatedAt > Date.now() - 3600_000
    )
      return
    const segments = await ctx.db
      .query('mediaSegments')
      .withIndex('by_recording_index', (q) => q.eq('recordingId', recordingId))
      .take(MAX_SEGMENTS)
    for (const segment of segments) await ctx.db.delete(segment._id)
    const timeline = await timelineRow(ctx, recordingId)
    if (timeline) await ctx.db.delete(timeline._id)
    // Upload reminders are keyed by recording, so destination cleanup cannot
    // remove them. There is at most one terminal delivery for its owner.
    const reminder = await ctx.db
      .query('notificationDeliveries')
      .withIndex('by_video_user', (q) =>
        q.eq('videoKey', `upload-resume:${recordingId}`).eq('userId', tombstone.userId),
      )
      .first()
    if (reminder) await ctx.db.delete(reminder._id)
    if (await ctx.db.get(recordingId)) await ctx.db.delete(recordingId)
  },
})

/** One failed/slow R2 deletion must not block other candidates or later pages. */
export const cleanupRecording = internalAction({
  args: { recordingId: v.id('segmentRecordings') },
  handler: async (ctx, { recordingId }) => {
    if (!isMediaEnabled()) return
    const revoked = await ctx.runMutation(internal.segmentMedia.revoke, {
      recordingId,
      onlyIfCleanupEligible: true,
    })
    if (!revoked) return
    const response = await fetch(`${process.env.MEDIA_WORKER_URL}/v1/${recordingId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${process.env.MEDIA_WORKER_SECRET}` },
      signal: AbortSignal.timeout(15000),
    })
    // Scheduled actions are not automatically retried. A failed attempt leaves
    // the tombstone in the cancelled index for the next hourly retry.
    if (!response.ok) throw new Error('Media cleanup will retry')
    await ctx.runMutation(internal.segmentMedia.purge, { recordingId })
  },
})

export const cleanup = internalAction({
  args: {
    cursor: v.optional(v.string()),
    cutoff: v.optional(v.number()),
    mode: v.optional(
      v.union(v.literal('uploading'), v.literal('cancelled'), v.literal('reconcile')),
    ),
    reconcileStatus: v.optional(v.union(v.literal('ready'), v.literal('uploading'))),
  },
  handler: async (ctx, { cursor, mode, cutoff, reconcileStatus }) => {
    if (!isMediaEnabled()) return
    const cleanupMode = mode ?? (cursor ? 'reconcile' : 'uploading')
    // Convex pagination cursors require identical index bounds on every page.
    const cleanupCutoff = cutoff ?? Date.now() - 7 * 86400_000
    const status = cleanupMode === 'reconcile' ? (reconcileStatus ?? 'ready') : undefined
    const indexedCursor = cleanupMode === 'reconcile' && !reconcileStatus ? null : (cursor ?? null)
    const page = await ctx.runQuery(internal.segmentMedia.cleanupPage, {
      cursor: indexedCursor,
      mode: cleanupMode,
      cutoff: cleanupCutoff,
      ...(status ? { reconcileStatus: status } : {}),
    })
    for (const recordingId of page.interrupted) {
      await ctx.scheduler.runAfter(0, internal.segmentMedia.finalizeInterrupted, { recordingId })
    }
    for (const recordingId of page.ids) {
      await ctx.scheduler.runAfter(0, internal.segmentMedia.cleanupRecording, { recordingId })
    }
    for (const recordingId of page.materialize) {
      // Ready legacy rows get denormalized durations once; the daily reconcile
      // pass discovers them, not the frequent sweep.
      await ctx.scheduler.runAfter(0, internal.segmentMedia.backfillRecordingDurations, {
        recordingId,
      })
    }
    if (page.cursor)
      await ctx.scheduler.runAfter(0, internal.segmentMedia.cleanup, {
        cursor: page.cursor,
        mode: cleanupMode,
        cutoff: cleanupCutoff,
        ...(status ? { reconcileStatus: status } : {}),
      })
    else if (status === 'ready')
      await ctx.scheduler.runAfter(0, internal.segmentMedia.cleanup, {
        mode: 'reconcile',
        reconcileStatus: 'uploading',
      })
  },
})

/** Private caption delivery uses the same current membership/deletion checks as video. */
export const captions = internalQuery({
  args: { recordingId: v.id('segmentRecordings'), userId: v.id('users') },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, args.userId)
    const id = recording.responseId ?? recording.bondfireId
    const record = id ? await ctx.db.get(id) : null
    if (!record?.captionsReadyAt) return { captionsVtt: null }
    const row = recording.responseId
      ? await ctx.db
          .query('videoTranscripts')
          .withIndex('by_bondfire_video', (q) => q.eq('bondfireVideoId', recording.responseId))
          .first()
      : await ctx.db
          .query('videoTranscripts')
          .withIndex('by_bondfire', (q) => q.eq('bondfireId', recording.bondfireId))
          .first()
    if (!row || row.segmentRecordingId !== recording._id) return { captionsVtt: null }
    const body = await readTranscriptBody(ctx, row)
    return { captionsVtt: body.captionsVtt ?? null }
  },
})

/** Record id → its stored-frame recording, without touching viewer authorization. */
export const thumbnailSource = internalQuery({
  args: { recordId: v.union(v.id('bondfires'), v.id('bondfireVideos')) },
  handler: async (ctx, { recordId }) => {
    const record = await ctx.db.get(recordId)
    if (!record?.segmentRecordingId) return null
    const recording = await ctx.db.get(record.segmentRecordingId)
    if (recording?.status !== 'ready') return null
    return { recordingId: recording._id, thumbnailChecksum: recording.thumbnailChecksum ?? null }
  },
})

/**
 * Private stored-frame read uses the same current membership/moderation/deletion
 * checks as video playback. A recording someone can no longer open loses the
 * frame too.
 */
export const readThumbnail = internalQuery({
  args: { recordingId: v.id('segmentRecordings'), userId: v.id('users') },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording) throw new Error('Forbidden')
    await linkedAccess(ctx, recording, args.userId)
    if (!recording.thumbnailChecksum) return { exists: false, checksum: null }
    return { exists: true, checksum: recording.thumbnailChecksum }
  },
})

/**
 * Record the stored frame after the Worker verified and stored the upload.
 * Upload-owner receipts may land while the recording is still uploading; a
 * backfill always marks finished recordings. The frame is immutable: the first
 * checksum wins and conflicting marks are rejected.
 */
export const markThumbnail = internalMutation({
  args: {
    recordingId: v.id('segmentRecordings'),
    checksum: v.string(),
    size: v.number(),
  },
  handler: async (ctx, args) => {
    requireSegmentMedia()
    const recording = await ctx.db.get(args.recordingId)
    if (!recording || recording.status === 'cancelled') throw new Error('Forbidden')
    if (
      !/^[a-f0-9]{64}$/.test(args.checksum) ||
      !Number.isInteger(args.size) ||
      args.size < 1 ||
      args.size > MAX_THUMBNAIL_BYTES
    )
      throw new Error('Invalid thumbnail')
    if (recording.thumbnailChecksum === args.checksum) return
    if (recording.thumbnailChecksum) throw new Error('Conflicting thumbnail')
    await ctx.db.patch(recording._id, { thumbnailChecksum: args.checksum, updatedAt: Date.now() })
  },
})

const BACKFILL_PAGE_SIZE = 100
/** Idempotent backfill discovery: ready recordings without a stored frame yet. */
export const backfillPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    requireSegmentMedia()
    const candidates = ctx.db
      .query('segmentRecordings')
      .withIndex('by_status_created', (q) => q.eq('status', 'ready'))
      .order('desc')
    const page = await candidates.paginate({ cursor: cursor ?? null, numItems: BACKFILL_PAGE_SIZE })
    const recordingIds = page.page
      .filter((recording) => recording.segmentCount > 0 && !recording.thumbnailChecksum)
      .map(({ _id }) => _id)
    return { recordingIds, cursor: page.isDone ? null : page.continueCursor }
  },
})

export type ThumbnailCandidate =
  | { kind: 'import'; importId: Id<'mediaImports'> }
  | { kind: 'recording'; recordingId: Id<'segmentRecordings'> }
  | null

/**
 * One internal query resolves every row's thumbnail source, sharing a single
 * viewer context across membership/moderation checks. Delivery of imported
 * frames still verifies per item afterward; native frames are fully checked
 * here. Anything unverifiable resolves to null and the row falls back.
 */
export const thumbnailBatch = internalQuery({
  args: {
    recordIds: v.array(v.union(v.id('bondfires'), v.id('bondfireVideos'))),
    userId: v.id('users'),
  },
  handler: async (ctx, { recordIds, userId }) => {
    // Deliberately not gated on segment media: the same query serves legacy
    // imported rows, and deployments with media disabled still resolve those.
    const viewer = await buildViewerVisibilityContext(ctx, userId)
    return await Promise.all(
      recordIds.map((recordId) => thumbnailCandidateFor(ctx, viewer, userId, recordId)),
    )
  },
})

async function thumbnailCandidateFor(
  ctx: QueryCtx,
  viewer: ViewerVisibilityContext,
  userId: Id<'users'>,
  recordId: Id<'bondfires'> | Id<'bondfireVideos'>,
): Promise<ThumbnailCandidate> {
  try {
    const record = await ctx.db.get(recordId)
    if (!record) return null
    if (record.segmentRecordingId) return await nativeCandidate(ctx, viewer, userId, record)
    return await importCandidate(ctx, viewer, userId, record)
  } catch {
    // Batch isolation: one unresolvable row never poisons the batch.
    return null
  }
}

/** Native recordings deliver their stored frame behind the playback checks. */
async function nativeCandidate(
  ctx: QueryCtx,
  viewer: ViewerVisibilityContext,
  userId: Id<'users'>,
  record: Doc<'bondfires'> | Doc<'bondfireVideos'>,
): Promise<ThumbnailCandidate> {
  const recording = record.segmentRecordingId ? await ctx.db.get(record.segmentRecordingId) : null
  if (!recording || recording.status !== 'ready' || !recording.thumbnailChecksum) return null
  const owner = await ctx.db.get(recording.userId)
  if (!owner || owner.accountDeletionStatus) return null
  const visible = recording.responseId
    ? await nativeResponseVisible(ctx, viewer, userId, recording)
    : await nativeSparkVisible(ctx, viewer, userId, recording)
  if (!visible) return null
  return { kind: 'recording', recordingId: recording._id }
}

async function nativeResponseVisible(
  ctx: QueryCtx,
  viewer: ViewerVisibilityContext,
  userId: Id<'users'>,
  recording: Doc<'segmentRecordings'>,
): Promise<boolean> {
  if (recording.status === 'cancelled') return false
  const response = recording.responseId ? await ctx.db.get(recording.responseId) : null
  const bondfire = response && (await ctx.db.get(response.bondfireId))
  if (!response || !bondfire || response.segmentRecordingId !== recording._id) return false
  if (!viewer.user) return false
  return (
    (await isBondfireVisibleToViewer(ctx, bondfire, viewer, {
      allowAdminModerationReview: true,
    })) &&
    (await isUserContentVisibleToViewer(ctx, response.userId, viewer)) &&
    isModeratedContentVisible(response.moderationStatus, {
      isOwner: response.userId === userId,
      isAdmin: viewer.isAdmin,
    })
  )
}

async function nativeSparkVisible(
  ctx: QueryCtx,
  viewer: ViewerVisibilityContext,
  userId: Id<'users'>,
  recording: Doc<'segmentRecordings'>,
): Promise<boolean> {
  if (recording.status === 'cancelled') return false
  const bondfire = recording.bondfireId && (await ctx.db.get(recording.bondfireId))
  if (!bondfire || bondfire.segmentRecordingId !== recording._id) return false
  if (!viewer.user) return false
  return await isBondfireVisibleToViewer(ctx, bondfire, viewer, {
    allowAdminModerationReview: true,
  })
}

/**
 * Mirrors mediaImports lookup + authorize with a shared viewer context: the
 * record must remain the linked, ready, unexpired source of a ready import,
 * and the frame must pass the same membership/moderation/deletion checks.
 */
async function importCandidate(
  ctx: QueryCtx,
  viewer: ViewerVisibilityContext,
  userId: Id<'users'>,
  record: Doc<'bondfires'> | Doc<'bondfireVideos'>,
): Promise<ThumbnailCandidate> {
  if (record.videoStatus !== 'ready') return null
  const item = await ctx.db
    .query('mediaImports')
    .withIndex('by_record', (q) => q.eq('recordId', record._id))
    .unique()
  if (
    !item ||
    item.status !== 'ready' ||
    record.segmentRecordingId ||
    record.muxAssetId !== item.muxAssetId ||
    record.muxPlaybackId !== item.muxPlaybackId
  ) {
    return null
  }
  const owner = await ctx.db.get(record.userId)
  if (!owner || owner.accountDeletionStatus || !viewer.user) return null
  if ('bondfireId' in record && record.bondfireId !== undefined) {
    if (record.expiresAt !== undefined && record.expiresAt <= Date.now()) return null
    const bondfire = await ctx.db.get(record.bondfireId)
    if (
      !bondfire ||
      !(await isBondfireVisibleToViewer(ctx, bondfire, viewer, {
        allowAdminModerationReview: true,
      }))
    ) {
      return null
    }
  } else if (record.expiresAt !== undefined && record.expiresAt <= Date.now()) {
    return null
  }
  return { kind: 'import', importId: item._id }
}
