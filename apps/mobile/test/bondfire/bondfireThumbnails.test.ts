import { describe, expect, it } from 'vitest'
import type { Id } from '../../../../convex/_generated/dataModel'
import {
  getBondfireThumbnailPlayback,
  getBondfireThumbnailSpeaker,
  getCachedBondfireThumbnail,
  getPendingBondfireThumbnails,
} from '../../lib/bondfireThumbnails'

describe('R2 thumbnail references', () => {
  it('requests a spark by record ID without provider credentials or IDs', () => {
    const fire = { _id: 'bondfire-1', videoStatus: 'ready' }
    expect(getBondfireThumbnailPlayback(fire)).toEqual({ cacheKey: 'bondfire:bondfire-1' })
    expect(getPendingBondfireThumbnails([fire], {}, new Set())[0].request).toEqual({
      bondfireId: 'bondfire-1',
    })
    expect(getBondfireThumbnailPlayback({ ...fire, videoStatus: 'processing' })).toBeNull()
  })
  it('keeps both the response reference and the spark fallback', () => {
    const fire = {
      _id: 'bondfire-1',
      latestResponseBondfireVideoId: 'response-1' as Id<'bondfireVideos'>,
    }
    expect(getPendingBondfireThumbnails([fire], {}, new Set())[0]).toEqual({
      bondfireId: 'bondfire-1',
      cacheKey: 'bondfire-1:response:response-1',
      request: { bondfireId: 'bondfire-1', bondfireVideoId: 'response-1' },
    })
  })
  it('changes cache entries when a new response arrives', () => {
    const urls = { 'fire:response:old': 'old-thumbnail', 'fire:response:new': 'new-thumbnail' }
    for (const id of ['old', 'new'])
      expect(
        getCachedBondfireThumbnail(
          { _id: 'fire', latestResponseBondfireVideoId: id as Id<'bondfireVideos'> },
          urls,
        ),
      ).toBe(`${id}-thumbnail`)
  })
  it('skips cached, loading, unplayable and duplicate references', () => {
    const duplicate = { _id: 'one' }
    expect(
      getPendingBondfireThumbnails(
        [
          duplicate,
          duplicate,
          { _id: 'two' },
          { _id: 'three' },
          { _id: 'four', videoStatus: 'processing' },
        ],
        { 'bondfire:two': null },
        new Set(['bondfire:three']),
      ).map((item) => item.cacheKey),
    ).toEqual(['bondfire:one'])
  })
})

describe('no-frame thumbnail fallback speaker', () => {
  it('names the latest responder after the newest video', () => {
    const fire = {
      _id: 'bondfire-1',
      creatorName: 'Old Spark Creator',
      latestResponseBondfireVideoId: 'response-1' as Id<'bondfireVideos'>,
      latestResponseCreatorName: 'Latest Responder',
      latestResponseCreatorPhotoUrl: 'photo://responder',
    }
    expect(getBondfireThumbnailSpeaker(fire)).toEqual({
      name: 'Latest Responder',
      photoUrl: 'photo://responder',
    })
  })

  it('falls back to the spark creator when there are no responses', () => {
    expect(
      getBondfireThumbnailSpeaker({ _id: 'bondfire-1', creatorName: 'Spark Creator' } as never),
    ).toEqual({
      name: 'Spark Creator',
      photoUrl: undefined,
    })
    expect(getBondfireThumbnailSpeaker({ _id: 'bondfire-1' } as never)).toEqual({
      name: undefined,
      photoUrl: undefined,
    })
  })

  it("never reuses another video's frame and tolerates unknown responders", () => {
    const fire = {
      _id: 'bondfire-1',
      creatorName: 'Spark Creator',
      latestResponseBondfireVideoId: 'response-1' as Id<'bondfireVideos'>,
    }
    expect(getBondfireThumbnailSpeaker(fire)).toEqual({ name: undefined, photoUrl: undefined })
  })
})
