import { describe, expect, it } from 'vitest'
import {
  createLiveHandoff,
  liveWatchLabel,
  PRESENCE_LABEL,
  playbackClock,
  playbackSeekTarget,
  playbackTimeline,
  presenceTop,
} from '../../app/(main)/bondfire/_lib/liveWatch'

describe('live watch presentation', () => {
  it('shows LIVE until stop, PROCESSING for the uploading tail, and no ready pill', () => {
    expect(liveWatchLabel(true)).toBe('LIVE')
    expect(liveWatchLabel(true, false)).toBe('LIVE')
    expect(liveWatchLabel(true, true)).toBe('PROCESSING')
    expect(liveWatchLabel(false, true)).toBeNull()
    expect(liveWatchLabel(false)).toBeNull()
  })
  it('places here below the header even with a small Android inset', () => {
    expect(PRESENCE_LABEL).toBe('here')
    expect(presenceTop(4)).toBe(4 + 10 + 40 + 12 + 8)
    expect(presenceTop(59)).toBe(59 + 10 + 40 + 12 + 8)
  })
  it.each([
    [15, 12, 12, 12],
    [62, 32, 32, 32],
    [336, 212, 212, 212],
    [0, Infinity, -1, 0],
  ])('never renders elapsed beyond total (%s/%s)', (time, duration, buffered, server) => {
    const clock = playbackClock(time, duration, buffered, server)
    expect(clock.elapsedMs).toBeLessThanOrEqual(clock.totalMs)
    expect(clock.progress).toBeLessThanOrEqual(1)
    expect(Number.isFinite(clock.totalMs)).toBe(true)
  })
  it('grows the total from server receipts ahead of a stationary playhead', () => {
    expect(playbackClock(12, 12, 13, 16)).toEqual({
      elapsedMs: 12000,
      totalMs: 16000,
      progress: 0.75,
    })
    expect(playbackClock(12, 12, 13, 20)).toEqual({
      elapsedMs: 12000,
      totalMs: 20000,
      progress: 0.6,
    })
    expect(playbackClock(12, 12, 24, 20).totalMs).toBe(24000)
  })
})

describe('live timeline', () => {
  it.each([NaN, 0, Infinity])(
    'uses the live offset before buffer or receipts with duration %s',
    (duration) => {
      const timeline = playbackTimeline(30, duration, 40, 80, { offset: 30 })
      expect(playbackClock(30, duration, 40, 80, { offset: 30 })).toEqual({
        elapsedMs: 30000,
        totalMs: 60000,
        progress: 0.5,
      })
      expect(playbackSeekTarget(timeline, { fraction: 0.25 })).toBe(15)
      expect(playbackSeekTarget(timeline, { fraction: -1 })).toBe(0)
      expect(playbackSeekTarget(timeline, { fraction: 1.2 })).toBe(60)
      expect(playbackSeekTarget(timeline, { positionMs: 75000 })).toBe(60)
      expect(playbackSeekTarget(timeline, { fraction: NaN })).toBeNull()
      expect(playbackSeekTarget(timeline, { positionMs: Infinity })).toBeNull()
    },
  )

  it('falls back to buffered media, receipts and elapsed time only for live seeks', () => {
    expect(playbackTimeline(10, NaN, 20, 40, { offset: null }).seekEnd).toBe(20)
    expect(playbackTimeline(10, 0, -1, 40, { offset: -1 }).seekEnd).toBe(40)
    expect(playbackTimeline(10, Infinity, 2, 0, { offset: NaN }).seekEnd).toBe(10)
    expect(playbackTimeline(10, NaN, 20, 40).seekEnd).toBe(0)
    expect(
      playbackSeekTarget(playbackTimeline(0, 0, -1, 0, { offset: null }), { fraction: 1 }),
    ).toBeNull()
  })
})

describe('live recording handoff', () => {
  it('retains the last valid position through missing metadata and consumes it once', () => {
    const handoff = createLiveHandoff('video')
    expect(handoff.takeForVod(30)).toBeNull()
    handoff.remember(20)
    handoff.remember(5)
    handoff.remember(NaN)
    handoff.remember(-1)
    expect(handoff.takeForVod(Infinity)).toBeNull()
    expect(handoff.takeForVod(0)).toBeNull()
    expect(handoff.wasRestored()).toBe(false)
    expect(handoff.takeForVod(30)).toBe(5)
    expect(handoff.wasRestored()).toBe(true)
    expect(handoff.takeForVod(30)).toBeNull()
  })

  it.each([
    [60, 59.75],
    [0.2, 0],
  ])('leaves room before the end of a %ss recording', (duration, expected) => {
    const handoff = createLiveHandoff('video')
    handoff.remember(65)
    expect(handoff.takeForVod(duration)).toBe(expected)
  })
})
