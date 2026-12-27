import { observable } from '@legendapp/state'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBondfireThumbnails } from '../../lib/useBondfireThumbnails'

const request = vi.hoisted(() => vi.fn())
vi.mock('convex/react', () => ({ useAction: () => request }))
vi.mock('@legendapp/state/react', () => ({
  useObservable: (value: Record<string, unknown>) => observable(value),
}))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
}))

describe('thumbnail batch lifecycle', () => {
  beforeEach(() => request.mockReset())
  const fire = { _id: 'fire', muxPlaybackId: 'vod' }

  it('retries after transient failure instead of permanently caching the fallback', async () => {
    request
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce([{ thumbnailUrl: 'recovered' }])
    const onBatchError = vi.fn()
    const hook = useBondfireThumbnails({ enabled: true, onBatchError })
    await hook.ensureThumbnailUrls([fire])
    expect(hook.thumbnailUrls$.peek()).toEqual({})
    expect(onBatchError).toHaveBeenCalledOnce()
    await hook.ensureThumbnailUrls([fire])
    expect(hook.thumbnailUrls$.peek()).toEqual({ 'bondfire:fire': 'recovered' })
    expect(request).toHaveBeenCalledTimes(2)
  })

  it('settles repeated empty results as final after short retries', async () => {
    vi.useFakeTimers()
    request.mockResolvedValue([{ thumbnailUrl: null }])
    const hook = useBondfireThumbnails({ enabled: true })
    await hook.ensureThumbnailUrls([fire])
    // An empty result stays unrendered while its retry window cools.
    expect(hook.thumbnailUrls$.peek()).toEqual({})
    // Each cooling window schedules exactly one more attempt; a handful of
    // misses then settles as final so later passes stop re-requesting.
    await vi.runAllTimersAsync()
    expect(request).toHaveBeenCalledTimes(4)
    expect(hook.thumbnailUrls$.peek()).toEqual({ 'bondfire:fire': null })
    await hook.ensureThumbnailUrls([fire])
    expect(request).toHaveBeenCalledTimes(4)
    vi.useRealTimers()
  })

  it('does not let an old generation repopulate the cache or unlock newer requests', async () => {
    let oldDone: (result: unknown) => void = () => {},
      newDone: (result: unknown) => void = () => {}
    request
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            oldDone = resolve
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            newDone = resolve
          }),
      )
    const hook = useBondfireThumbnails({ enabled: true })
    const old = hook.ensureThumbnailUrls([fire])
    hook.resetThumbnailUrls()
    const fresh = hook.ensureThumbnailUrls([fire])
    oldDone([{ thumbnailUrl: 'stale' }])
    await old
    expect(hook.thumbnailUrls$.peek()).toEqual({})
    await hook.ensureThumbnailUrls([fire])
    expect(request).toHaveBeenCalledTimes(2)
    newDone([{ thumbnailUrl: 'fresh' }])
    await fresh
    expect(hook.thumbnailUrls$.peek()).toEqual({ 'bondfire:fire': 'fresh' })
  })
})
