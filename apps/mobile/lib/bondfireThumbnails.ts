import type { Id } from '../../../convex/_generated/dataModel'

export type BondfireThumbnailFields = {
  muxPlaybackId?: string
  muxPlaybackPolicy?: 'public' | 'signed'
  /** Live sparks only expose muxLivePlaybackId until the VOD is ready. */
  muxLivePlaybackId?: string
  videoStatus?: string
  latestResponseBondfireVideoId?: Id<'bondfireVideos'>
  latestResponseMuxPlaybackId?: string
  latestResponseMuxPlaybackPolicy?: 'public' | 'signed'
  /**
   * Who speaks in the latest video, for the no-frame thumbnail fallback.
   * Present on rows the server decorated; the spark creator otherwise.
   */
  latestResponseCreatorName?: string
  latestResponseCreatorPhotoUrl?: string
  /** Row creator, the fallback speaker when the newest video is the spark. */
  creatorName?: string | null
}

export type BondfireThumbnailPlayback = {
  bondfireVideoId?: Id<'bondfireVideos'>
  cacheKey: string
  muxPlaybackId?: string
  muxPlaybackPolicy?: 'public' | 'signed'
}

export type BondfireThumbnailRequest = {
  muxPlaybackId?: string
  muxPlaybackPolicy?: 'public' | 'signed'
  bondfireId?: Id<'bondfires'>
  bondfireVideoId?: Id<'bondfireVideos'>
}

export type PendingBondfireThumbnail = {
  bondfireId: string
  cacheKey: string
  request: BondfireThumbnailRequest
}

export function getBondfireThumbnailPlayback(
  bondfire: BondfireThumbnailFields & { _id: string },
): BondfireThumbnailPlayback | null {
  if (bondfire.videoStatus && !['ready', 'live'].includes(bondfire.videoStatus)) return null
  const responseId = bondfire.latestResponseBondfireVideoId
  return {
    bondfireVideoId: responseId,
    cacheKey: responseId ? `${bondfire._id}:response:${responseId}` : `bondfire:${bondfire._id}`,
  }
}

export function getCachedBondfireThumbnail(
  bondfire: BondfireThumbnailFields & { _id: string },
  thumbnailUrls: Record<string, string | null | undefined>,
) {
  const playback = getBondfireThumbnailPlayback(bondfire)
  return playback ? (thumbnailUrls[playback.cacheKey] ?? null) : null
}

/**
 * Who to show when the newest video has no frame: its creator (the latest
 * responder), or the spark creator when there are no responses. Never another
 * video's frame — that can name the wrong speaker.
 */
export function getBondfireThumbnailSpeaker(bondfire: BondfireThumbnailFields): {
  name?: string | null
  photoUrl?: string | null
} {
  if (bondfire.latestResponseBondfireVideoId) {
    return {
      name: bondfire.latestResponseCreatorName,
      photoUrl: bondfire.latestResponseCreatorPhotoUrl,
    }
  }
  return { name: bondfire.creatorName, photoUrl: undefined }
}

/**
 * Build one ordered request batch while skipping thumbnails that are cached,
 * already loading, missing playback data, or duplicated in the input window.
 */
export function getPendingBondfireThumbnails(
  bondfires: Array<BondfireThumbnailFields & { _id: string }>,
  thumbnailUrls: Record<string, string | null | undefined>,
  loadingKeys: ReadonlySet<string>,
): PendingBondfireThumbnail[] {
  const pending: PendingBondfireThumbnail[] = []
  const seenKeys = new Set<string>()

  for (const bondfire of bondfires) {
    const playback = getBondfireThumbnailPlayback(bondfire)
    if (!playback) continue
    if (thumbnailUrls[playback.cacheKey] !== undefined) continue
    if (loadingKeys.has(playback.cacheKey) || seenKeys.has(playback.cacheKey)) continue

    seenKeys.add(playback.cacheKey)
    pending.push({
      bondfireId: bondfire._id,
      cacheKey: playback.cacheKey,
      request: {
        bondfireId: bondfire._id as Id<'bondfires'>,
        bondfireVideoId: playback.bondfireVideoId,
      },
    })
  }

  return pending
}
