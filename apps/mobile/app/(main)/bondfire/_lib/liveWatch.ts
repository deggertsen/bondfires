import { PLAYBACK_END_TOLERANCE_SECONDS } from './videoPlayerState'

/** Shared header geometry keeps presence below navigation on both platforms. */
export const PLAYBACK_HEADER_TOP_PADDING = 10
export const PLAYBACK_HEADER_HEIGHT = 40
export const PLAYBACK_HEADER_BOTTOM_PADDING = 12
export const PRESENCE_LABEL = 'here'
export function presenceTop(topInset: number) {
  return (
    topInset +
    PLAYBACK_HEADER_TOP_PADDING +
    PLAYBACK_HEADER_HEIGHT +
    PLAYBACK_HEADER_BOTTOM_PADDING +
    8
  )
}

export function liveWatchLabel(isLive: boolean, recordingStopped = false) {
  return isLive ? (recordingStopped ? 'PROCESSING' : 'LIVE') : null
}

const safeSeconds = (value: number) => (Number.isFinite(value) ? Math.max(0, value) : 0)

// Segments start at media time zero. Expo already converts program date/time
// to an offset in seconds, so the clock never needs a wall-clock timestamp.
export function playbackTimeline(
  currentTime: number,
  duration: number,
  bufferedPosition: number,
  serverDuration = 0,
  live?: { offset: number | null },
) {
  const elapsed = safeSeconds(currentTime)
  const buffered = safeSeconds(bufferedPosition)
  if (live) {
    if (
      live.offset !== null &&
      Number.isFinite(live.offset) &&
      live.offset >= 0 &&
      Number.isFinite(currentTime)
    ) {
      const head = elapsed + live.offset
      if (head > 0) return { total: head, seekEnd: head }
    }
    if (buffered > elapsed) return { total: buffered, seekEnd: buffered }
  }
  // Receipts can advance ahead of native metadata. Without a native
  // duration, a live player can still seek back through the aired prefix.
  const native = safeSeconds(duration)
  const total = Math.max(elapsed, native, buffered, safeSeconds(serverDuration))
  return { total, seekEnd: native || (live ? total : 0) }
}

export function playbackClock(
  currentTime: number,
  duration: number,
  bufferedPosition: number,
  serverDuration = 0,
  live?: { offset: number | null },
) {
  const elapsedMs = safeSeconds(currentTime) * 1000
  const totalMs =
    playbackTimeline(currentTime, duration, bufferedPosition, serverDuration, live).total * 1000
  return { elapsedMs, totalMs, progress: totalMs > 0 ? Math.min(1, elapsedMs / totalMs) : 0 }
}

export function playbackSeekTarget(
  timeline: ReturnType<typeof playbackTimeline>,
  target: { fraction: number } | { positionMs: number },
) {
  const seconds = 'fraction' in target ? target.fraction * timeline.total : target.positionMs / 1000
  if (!Number.isFinite(seconds) || timeline.seekEnd <= 0) return null
  return Math.max(0, Math.min(seconds, timeline.seekEnd))
}

// Owned by the detail route because processing unmounts the entire pager.
export function createLiveHandoff(videoId: string | undefined) {
  let position: number | null = null
  let restored = false
  return {
    videoId,
    remember(seconds: number) {
      if (Number.isFinite(seconds) && seconds >= 0) position = seconds
    },
    takeForVod(duration: number) {
      if (position === null || !Number.isFinite(duration) || duration <= 0) return null
      const target = Math.max(0, Math.min(position, duration - PLAYBACK_END_TOLERANCE_SECONDS))
      // Consume before touching the native player: a seek may emit ready again.
      position = null
      restored = true
      return target
    },
    wasRestored: () => restored,
  }
}

export type LiveHandoff = ReturnType<typeof createLiveHandoff>
