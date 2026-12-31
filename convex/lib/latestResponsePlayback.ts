import type { Doc, Id } from '../_generated/dataModel'
import type { QueryCtx } from '../_generated/server'
import { auth } from '../auth'
import {
  buildViewerVisibilityContext,
  isUserContentVisibleToViewer,
  type ViewerVisibilityContext,
} from '../bondfireVisibility'
import { isModeratedContentVisible } from '../contentSafety'
import { getVideoLifecycle } from './videoLifecycle'

export type VideoPlaybackReference = {
  bondfireVideoId?: Id<'bondfireVideos'>
  muxPlaybackId?: string
  muxPlaybackPolicy?: 'public' | 'signed'
}

/** The row's thumbnail slot is the newest visible video's creator. */
export type LatestResponsePlayback = VideoPlaybackReference & {
  creatorName?: string
  creatorPhotoUrl?: string
}

function toPublicCreator(user: Doc<'users'> | null) {
  if (!user) return {}
  return {
    creatorName: user.displayName ?? user.name,
    creatorPhotoUrl: user.photoUrl,
  }
}

type VideoPlaybackRecord = {
  _id?: Id<'bondfireVideos'>
  videoStatus?: string
  muxPlaybackId?: string
  muxPlaybackPolicy?: 'public' | 'signed'
  muxLivePlaybackId?: string
  segmentRecordingId?: Id<'segmentRecordings'>
  expiresAt?: number
}

export function getPlayableVideoPlayback(
  record: VideoPlaybackRecord,
  now = Date.now(),
): VideoPlaybackReference | null {
  if (record.expiresAt !== undefined && record.expiresAt <= now) {
    return null
  }

  const lifecycle = getVideoLifecycle(record, now)
  if (lifecycle === 'ready' || lifecycle === 'live') {
    return {
      bondfireVideoId: record._id,
      // Compatibility hints for older clients. Delivery resolves by record ID.
      muxPlaybackId: lifecycle === 'live' ? record.muxLivePlaybackId : record.muxPlaybackId,
      muxPlaybackPolicy: record.muxPlaybackPolicy,
    }
  }

  return null
}

/** Returns the newest playable response, following the bondfire sequence index. */
export async function getLatestResponsePlayback(
  ctx: QueryCtx,
  bondfireId: Id<'bondfires'>,
  viewerContext?: ViewerVisibilityContext,
): Promise<VideoPlaybackReference | null> {
  const playback = await findLatestResponsePlayback(ctx, bondfireId, viewerContext)
  return playback?.playback ?? null
}

/**
 * Newest playable response plus who speaks in it, for rows that surface the
 * latest video and need a correct person to fall back to.
 */
export async function getLatestResponsePlaybackWithCreator(
  ctx: QueryCtx,
  bondfireId: Id<'bondfires'>,
  viewer?: ViewerVisibilityContext,
): Promise<LatestResponsePlayback | null> {
  const found = await findLatestResponsePlayback(ctx, bondfireId, viewer)
  if (!found) return null
  const creator = await ctx.db.get(found.creatorId)
  return { ...found.playback, ...toPublicCreator(creator) }
}

async function findLatestResponsePlayback(
  ctx: QueryCtx,
  bondfireId: Id<'bondfires'>,
  viewerContext?: ViewerVisibilityContext,
): Promise<{ playback: VideoPlaybackReference; creatorId: Id<'users'> } | null> {
  const now = Date.now()
  const viewer =
    viewerContext ?? (await buildViewerVisibilityContext(ctx, await auth.getUserId(ctx)))
  const responses = await ctx.db
    .query('bondfireVideos')
    .withIndex('by_bondfire', (q) => q.eq('bondfireId', bondfireId))
    .order('desc')
    .take(10)
  for (const response of responses) {
    const playback = getPlayableVideoPlayback(response, now)
    if (
      !playback ||
      !isModeratedContentVisible(response.moderationStatus, {
        isOwner: response.userId === viewer.userId,
        isAdmin: viewer.isAdmin,
      })
    )
      continue
    if (await isUserContentVisibleToViewer(ctx, response.userId, viewer))
      return { playback, creatorId: response.userId }
  }
  return null
}
