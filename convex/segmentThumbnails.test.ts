/// <reference types="vite/client" />
import { convexTest } from 'convex-test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, internal } from './_generated/api'
import { CURRENT_COMMUNITY_GUIDELINES_VERSION, CURRENT_TERMS_VERSION } from './contentSafety'
import schema from './schema'

const modules = import.meta.glob('./**/*.ts')

const profile = {
  gender: 'other' as const,
  birthDate: '1990-01-01',
  forcedTier: 'pro' as const,
  acceptedTermsVersion: CURRENT_TERMS_VERSION,
  acceptedCommunityGuidelinesVersion: CURRENT_COMMUNITY_GUIDELINES_VERSION,
}

async function setup() {
  const t = convexTest(schema, modules)
  const data = await t.run(async (ctx) => {
    const owner = await ctx.db.insert('users', profile)
    const viewer = await ctx.db.insert('users', profile)
    const outsider = await ctx.db.insert('users', profile)
    const campId = await ctx.db.insert('camps', {
      slug: 'thumbnail-test',
      name: 'Thumbnails',
      purpose: 'Test',
      access: 'invite',
      status: 'active',
      ageBand: 'adult',
      ownerId: owner,
      rules: { access: {}, participation: {}, advisory: {} },
      createdAt: 1,
      updatedAt: 1,
    })
    for (const userId of [owner, viewer]) {
      await ctx.db.insert('campMembers', {
        userId,
        campId,
        role: userId === owner ? 'owner' : 'member',
        status: 'active',
        muted: true,
        createdAt: 1,
        updatedAt: 1,
      })
    }
    const sparkRecordingId = await ctx.db.insert('segmentRecordings', {
      userId: owner,
      localId: '00000000-0000-4000-8000-000000000001',
      status: 'ready',
      segmentCount: 2,
      duration: 8,
      maxDuration: 60,
      createdAt: 1,
      updatedAt: 2,
    })
    const sparkId = await ctx.db.insert('bondfires', {
      userId: owner,
      campId,
      videoStatus: 'ready',
      videoCount: 1,
      segmentRecordingId: sparkRecordingId,
      createdAt: 1,
      updatedAt: 2,
    })
    const responseRecordingId = await ctx.db.insert('segmentRecordings', {
      userId: viewer,
      localId: '00000000-0000-4000-8000-000000000002',
      status: 'ready',
      segmentCount: 1,
      duration: 4,
      maxDuration: 60,
      createdAt: 3,
      updatedAt: 3,
    })
    const responseVideoId = await ctx.db.insert('bondfireVideos', {
      bondfireId: sparkId,
      userId: viewer,
      sequenceNumber: 1,
      videoStatus: 'ready',
      createdAt: 3,
      segmentRecordingId: responseRecordingId,
    })
    // Mirror begin(): the link points both ways before any linked access.
    await ctx.db.patch(sparkRecordingId, { bondfireId: sparkId })
    await ctx.db.patch(responseRecordingId, { responseId: responseVideoId })
    return {
      owner,
      viewer,
      outsider,
      sparkRecordingId,
      sparkId,
      responseRecordingId,
      responseVideoId,
    }
  })
  return { t, ...data }
}

beforeEach(() => {
  vi.stubEnv('CONVEX_CLOUD_URL', 'https://lovely-malamute-525.convex.cloud')
  vi.stubEnv('INTERNAL_SEGMENT_MEDIA', '1')
})

describe('stored segment thumbnails', () => {
  it('records a frame marker once and rejects conflicting or malformed marks', async () => {
    const { t, sparkId, sparkRecordingId } = await setup()
    const before = await t.query(internal.segmentMedia.thumbnailSource, { recordId: sparkId })
    expect(before?.thumbnailChecksum).toBeNull()
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: sparkRecordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    // Same frame again: idempotent.
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: sparkRecordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    const after = await t.query(internal.segmentMedia.thumbnailSource, { recordId: sparkId })
    expect(after?.thumbnailChecksum).toBe('a'.repeat(64))
    // A different frame is immutable.
    await expect(
      t.mutation(internal.segmentMedia.markThumbnail, {
        recordingId: sparkRecordingId,
        checksum: 'b'.repeat(64),
        size: 40_000,
      }),
    ).rejects.toThrow('Conflicting thumbnail')
    await expect(
      t.mutation(internal.segmentMedia.markThumbnail, {
        recordingId: sparkRecordingId,
        checksum: 'not-a-hash',
        size: 40_000,
      }),
    ).rejects.toThrow('Invalid thumbnail')
    await expect(
      t.mutation(internal.segmentMedia.markThumbnail, {
        recordingId: sparkRecordingId,
        checksum: 'c'.repeat(64),
        size: 600_000,
      }),
    ).rejects.toThrow('Invalid thumbnail')
  })

  it('accepts a marker while the upload is still in flight and stops cancelled recordings', async () => {
    const t = convexTest(schema, modules)
    const recordingId = await t.run(async (ctx) =>
      ctx.db.insert('segmentRecordings', {
        userId: await ctx.db.insert('users', profile),
        localId: '00000000-0000-4000-8000-000000000003',
        status: 'uploading',
        segmentCount: 1,
        duration: 4,
        maxDuration: 60,
        createdAt: 1,
        updatedAt: 2,
      }),
    )
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    await t.run(async (ctx) => {
      await ctx.db.patch(recordingId, { status: 'cancelled' })
    })
    await expect(
      t.mutation(internal.segmentMedia.markThumbnail, {
        recordingId,
        checksum: 'b'.repeat(64),
        size: 40_000,
      }),
    ).rejects.toThrow('Forbidden')
  })

  it('reads frames behind the same membership checks as video playback', async () => {
    const { t, sparkRecordingId, owner, viewer, outsider } = await setup()
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: sparkRecordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    for (const userId of [owner, viewer]) {
      expect(
        await t.query(internal.segmentMedia.readThumbnail, {
          recordingId: sparkRecordingId,
          userId,
        }),
      ).toEqual({ exists: true, checksum: 'a'.repeat(64) })
    }
    await expect(
      t.query(internal.segmentMedia.readThumbnail, {
        recordingId: sparkRecordingId,
        userId: outsider,
      }),
    ).rejects.toThrow('Bondfire not found')
    // Removing the membership revokes the frame with the video.
    await t.run(async (ctx) => {
      const membership = await ctx.db
        .query('campMembers')
        .filter((q) => q.eq(q.field('userId'), viewer))
        .first()
      if (!membership) throw new Error('missing membership')
      await ctx.db.delete(membership._id)
    })
    await expect(
      t.query(internal.segmentMedia.readThumbnail, {
        recordingId: sparkRecordingId,
        userId: viewer,
      }),
    ).rejects.toThrow('Bondfire not found')
  })

  it('resolves signed frame URLs per video and never reuses another video', async () => {
    vi.stubEnv('MEDIA_TOKEN_SECRET', 'x'.repeat(32))
    vi.stubEnv('MEDIA_WORKER_URL', 'https://media.test')
    const { t, sparkId, sparkRecordingId, responseVideoId, responseRecordingId, owner, viewer } =
      await setup()
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: sparkRecordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    // The spark's own frame resolves for members of the camp.
    const sparkThumbnails = await t
      .withIdentity({ subject: owner })
      .action(api.videos.getThumbnailUrl, { bondfireId: sparkId })
    expect(sparkThumbnails.thumbnailUrl).toContain(`/v1/${sparkRecordingId}/thumbnail.jpg?token=`)
    // The latest response has no frame: empty, not the spark's frame, for any viewer.
    for (const subject of [owner, viewer]) {
      const empty = await t.withIdentity({ subject }).action(api.videos.getThumbnailUrl, {
        bondfireId: sparkId,
        bondfireVideoId: responseVideoId,
      })
      expect(empty.thumbnailUrl).toBe('')
      expect(empty.expiresIn).toBe(0)
    }
    // Marking the response's own recording resolves its own frame.
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: responseRecordingId,
      checksum: 'b'.repeat(64),
      size: 40_000,
    })
    const responseThumbnails = await t
      .withIdentity({ subject: viewer })
      .action(api.videos.getThumbnailUrl, {
        bondfireId: sparkId,
        bondfireVideoId: responseVideoId,
      })
    expect(responseThumbnails.thumbnailUrl).toContain(
      `/v1/${responseRecordingId}/thumbnail.jpg?token=`,
    )
    // Batches stay isolated: an unknown request does not poison the batch.
    const results = await t
      .withIdentity({ subject: owner })
      .action(api.videos.getThumbnailUrlsBatch, {
        items: [{}, { bondfireId: sparkId }],
      })
    expect(results.map((item) => Boolean(item.thumbnailUrl))).toEqual([false, true])
  })

  it('finds backfill candidates among ready recordings without a marker', async () => {
    const { t, sparkRecordingId, responseRecordingId } = await setup()
    const page = await t.query(internal.segmentMedia.backfillPage, { cursor: null })
    expect(page.recordingIds.sort()).toEqual([responseRecordingId, sparkRecordingId].sort())
    expect(page.cursor).toBeNull()
    await t.mutation(internal.segmentMedia.markThumbnail, {
      recordingId: sparkRecordingId,
      checksum: 'a'.repeat(64),
      size: 40_000,
    })
    const next = await t.query(internal.segmentMedia.backfillPage, { cursor: null })
    expect(next.recordingIds).toEqual([responseRecordingId])
  })
})
