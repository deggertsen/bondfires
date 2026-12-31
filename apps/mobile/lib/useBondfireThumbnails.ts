import { batch, type Observable } from '@legendapp/state'
import { useObservable } from '@legendapp/state/react'
import { useAction } from 'convex/react'
import { useCallback, useRef } from 'react'
import { api } from '../../../convex/_generated/api'
import {
  type BondfireThumbnailFields,
  getPendingBondfireThumbnails,
  type PendingBondfireThumbnail,
} from './bondfireThumbnails'

type ThumbnailBondfire = BondfireThumbnailFields & { _id: string }

export type BondfireThumbnailUrls$ = Observable<Record<string, string | null>>

type UseBondfireThumbnailsOptions = {
  enabled: boolean
  onBatchError?: (error: unknown, pending: PendingBondfireThumbnail[]) => void
}

/**
 * Loads a visible window of thumbnail URLs in one Convex action and publishes
 * results to a key-addressable observable. Consumers subscribe to their own
 * cache key, so thumbnail hydration never rerenders the parent list. A
 * generation guard prevents stale requests from repopulating the cache after
 * a refresh or camp change.
 */
export function useBondfireThumbnails({ enabled, onBatchError }: UseBondfireThumbnailsOptions) {
  const getThumbnailUrlsBatch = useAction(api.videos.getThumbnailUrlsBatch)
  const thumbnailUrls$ = useObservable<Record<string, string | null>>({})
  const loadingKeysRef = useRef<Set<string>>(new Set())
  const generationRef = useRef(0)
  // A row can be visible before its frame is recorded. Empty results stay
  // unrendered and come back after a short TTL instead of freezing forever
  // on the fallback artwork; a handful of misses then settles as final.
  const retryAtRef = useRef(new Map<string, { at: number; attempts: number }>())
  const lastBondfiresRef = useRef<ThumbnailBondfire[]>([])
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onBatchErrorRef = useRef(onBatchError)
  onBatchErrorRef.current = onBatchError

  const ensureThumbnailUrls = useCallback(
    async (bondfires: ThumbnailBondfire[]) => {
      if (!enabled || bondfires.length === 0) return
      lastBondfiresRef.current = bondfires
      const now = Date.now()
      const cooling = (key: string) => {
        const entry = retryAtRef.current.get(key)
        return entry !== undefined && entry.at > now
      }

      const pending = getPendingBondfireThumbnails(
        bondfires,
        thumbnailUrls$.peek(),
        loadingKeysRef.current,
      ).filter((item) => !cooling(item.cacheKey))
      if (pending.length === 0) return

      const loadingKeys = loadingKeysRef.current
      for (const item of pending) loadingKeys.add(item.cacheKey)
      const generation = generationRef.current

      try {
        const results = await getThumbnailUrlsBatch({
          items: pending.map((item) => item.request),
        })
        if (generation !== generationRef.current) return

        batch(() => {
          pending.forEach((item, index) => {
            const thumbnailUrl = results[index]?.thumbnailUrl
            if (thumbnailUrl) {
              retryAtRef.current.delete(item.cacheKey)
              thumbnailUrls$[item.cacheKey].set(thumbnailUrl)
            } else {
              const entry = retryAtRef.current.get(item.cacheKey)
              const attempts = (entry?.attempts ?? 0) + 1
              if (attempts >= 4) {
                retryAtRef.current.delete(item.cacheKey)
                thumbnailUrls$[item.cacheKey].set(null)
              } else {
                retryAtRef.current.set(item.cacheKey, { at: now + 60_000, attempts })
              }
            }
          })
        })
      } catch (error) {
        if (generation !== generationRef.current) return

        // Leave these cache keys unset. Caching null here froze tiles as
        // flames until the next full reset whenever one batch hiccuped
        // (flaky network, action cold start). An absent key lets a later
        // ensure pass — new data, refocus, viewability — retry them.
        onBatchErrorRef.current?.(error, pending)
      } finally {
        for (const item of pending) loadingKeys.delete(item.cacheKey)
      }
      const coolingCount = retryAtRef.current.size
      if (coolingCount > 0 && retryTimerRef.current === null) {
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null
          // Keeping expired entries lets the retry pass overwrite them with a
          // fresh window; success or the attempt cap is what clears them.
          if (retryAtRef.current.size > 0) void ensureThumbnailUrls(lastBondfiresRef.current)
        }, 61_000)
      }
    },
    [enabled, getThumbnailUrlsBatch, thumbnailUrls$],
  )

  const resetThumbnailUrls = useCallback(() => {
    generationRef.current += 1
    if (retryTimerRef.current !== null) clearTimeout(retryTimerRef.current)
    retryTimerRef.current = null
    retryAtRef.current.clear()
    loadingKeysRef.current = new Set()
    thumbnailUrls$.set({})
  }, [thumbnailUrls$])

  return { ensureThumbnailUrls, resetThumbnailUrls, thumbnailUrls$ }
}
