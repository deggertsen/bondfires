import { describe, expect, it } from 'vitest'
import { MAX_SEGMENTS } from '../../packages/media/src/protocol'
import { isValidFinalCount, recordingMaxDurationSeconds } from './recordingLimits'

describe('isValidFinalCount', () => {
  const recording = { segmentCount: 75, duration: 300.408, maxDuration: 300, finalCount: 153 }

  it('accepts a first finish and identical retries even well below the cap', () => {
    const short = { ...recording, duration: 200 }
    expect(isValidFinalCount({ ...short, finalCount: undefined }, 153)).toBe(true)
    expect(isValidFinalCount(short, 153)).toBe(true)
    expect(isValidFinalCount(short, 75)).toBe(false)
  })

  it('allows lowering only within one second of the cap, never past receipts', () => {
    expect(isValidFinalCount(recording, 75)).toBe(true)
    expect(isValidFinalCount({ ...recording, duration: 299 }, 76)).toBe(true)
    expect(isValidFinalCount({ ...recording, duration: 298.999 }, 75)).toBe(false)
    expect(isValidFinalCount(recording, 74)).toBe(false)
    expect(isValidFinalCount(recording, 154)).toBe(false)
  })

  it.each([0, 1.5, MAX_SEGMENTS + 1])('rejects invalid initial count %s', (count) => {
    expect(isValidFinalCount({ segmentCount: 0, duration: 0, maxDuration: 300 }, count)).toBe(false)
  })
})

describe('recordingMaxDurationSeconds', () => {
  it('uses the product cap when the camp or its rules are missing', () => {
    expect(recordingMaxDurationSeconds(null, 10_800_000)).toBe(3600)
    expect(recordingMaxDurationSeconds({}, 10_800_000)).toBe(3600)
    expect(recordingMaxDurationSeconds({ rules: {} }, 10_800_000)).toBe(3600)
    expect(recordingMaxDurationSeconds({ rules: { participation: {} } }, 10_800_000)).toBe(3600)
  })

  it('keeps the tightest of the camp rule, tier, and product cap', () => {
    expect(
      recordingMaxDurationSeconds(
        { rules: { participation: { maxDurationMs: 300_000 } } },
        10_800_000,
      ),
    ).toBe(300)
    expect(
      recordingMaxDurationSeconds(
        { rules: { participation: { maxDurationMs: 300_000 } } },
        120_000,
      ),
    ).toBe(120)
  })
})
