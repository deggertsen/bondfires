import { MAX_RECORDING_SECONDS, MAX_SEGMENTS } from '../../packages/media/src/protocol'

export function isValidFinalCount(
  recording: { segmentCount: number; finalCount?: number; duration: number; maxDuration: number },
  count: number,
): boolean {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > MAX_SEGMENTS ||
    count < recording.segmentCount
  )
    return false
  if (recording.finalCount === undefined || count === recording.finalCount) return true
  // Auto-stop can flush empty fragments. Only a full-length accepted timeline
  // can justify shortening an already announced count.
  return count < recording.finalCount && recording.duration >= recording.maxDuration - 1
}

type DurationCamp = {
  rules?: {
    participation?: {
      maxDurationMs?: number
    }
  }
} | null

/**
 * Camp rules are optional on legacy rows. A missing `rules` or `participation`
 * object must fall through to the product cap, not throw while starting an upload.
 */
export function recordingMaxDurationSeconds(
  camp: DurationCamp,
  tierLimitMs: number | undefined,
): number {
  return Math.min(
    (camp?.rules?.participation?.maxDurationMs ?? MAX_RECORDING_SECONDS * 1000) / 1000,
    MAX_RECORDING_SECONDS,
    (tierLimitMs ?? MAX_RECORDING_SECONDS * 1000) / 1000,
  )
}
