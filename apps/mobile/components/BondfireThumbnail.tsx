import { BondfireRow, type BondfireRowProps, UserAvatar } from '@bondfires/ui'
import { Flame } from '@bondfires/ui/icons'
import { useValue } from '@legendapp/state/react'
import { Image } from 'expo-image'
import { useState } from 'react'
import type { BondfireThumbnailFields } from '../lib/bondfireThumbnails'
import {
  getBondfireThumbnailPlayback,
  getBondfireThumbnailSpeaker,
} from '../lib/bondfireThumbnails'
import type { BondfireThumbnailUrls$ } from '../lib/useBondfireThumbnails'
import type { ReactionRowVisibility$ } from '../lib/useReactionRowVisibility'

type ThumbnailBondfire = BondfireThumbnailFields & { _id: string }

type BondfireThumbnailSubscriptionProps = {
  bondfire: ThumbnailBondfire
  thumbnailUrls$: BondfireThumbnailUrls$
}

type ReactionVisibilityProps = {
  /** List viewability, so a prefetched row flies in once it is scrolled to. */
  reactionVisibility$?: ReactionRowVisibility$
}

function useBondfireThumbnailUrl({ bondfire, thumbnailUrls$ }: BondfireThumbnailSubscriptionProps) {
  const playback = getBondfireThumbnailPlayback(bondfire)
  return useValue(() => (playback ? (thumbnailUrls$[playback.cacheKey].get() ?? null) : null))
}

/**
 * Slots smaller than an initials avatar stay on the flame artwork; the mini
 * rail tiles do not resolve a person at that size.
 */
const SPEAKER_AVATAR_MIN_FALLBACK_SIZE = 20

export function BondfireThumbnailRow({
  bondfire,
  thumbnailUrls$,
  reactionVisibility$,
  ...rowProps
}: Omit<BondfireRowProps, 'thumbnailUrl'> &
  BondfireThumbnailSubscriptionProps &
  ReactionVisibilityProps) {
  const hasPendingFlyIn = !!rowProps.onRequestReactionFlyIn
  // Only rows with a pending fly-in subscribe, and only to their own entry, so
  // scrolling re-renders nothing else.
  const reactionChipVisible = useValue(() =>
    reactionVisibility$ && hasPendingFlyIn
      ? reactionVisibility$[bondfire._id].get() === true
      : undefined,
  )
  return (
    <BondfireRow
      {...rowProps}
      reactionChipVisible={reactionChipVisible}
      thumbnailUrl={null}
      thumbnailContent={
        <BondfireThumbnailContent
          bondfire={bondfire}
          thumbnailUrls$={thumbnailUrls$}
          fallbackSize={30}
        />
      }
    />
  )
}

export function BondfireThumbnailContent({
  bondfire,
  thumbnailUrls$,
  fallbackSize = 18,
}: BondfireThumbnailSubscriptionProps & { fallbackSize?: number }) {
  const thumbnailUrl = useBondfireThumbnailUrl({ bondfire, thumbnailUrls$ })
  // A signed URL that fails to download falls back instead of a blank tile;
  // tracking the failed URL resets automatically when the URL changes.
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  if (thumbnailUrl && failedUrl !== thumbnailUrl) {
    return (
      <Image
        source={{ uri: thumbnailUrl }}
        style={{ width: '100%', height: '100%' }}
        contentFit="cover"
        cachePolicy="memory-disk"
        onError={() => setFailedUrl(thumbnailUrl)}
      />
    )
  }
  // No frame for the newest video. Show the speaker's photo or initials —
  // never another video's frame, which can show the wrong person.
  if (fallbackSize >= SPEAKER_AVATAR_MIN_FALLBACK_SIZE) {
    const speaker = getBondfireThumbnailSpeaker(bondfire)
    return (
      <UserAvatar
        name={speaker.name}
        photoUrl={speaker.photoUrl}
        size={Math.round(fallbackSize * 2.4)}
      />
    )
  }
  return <Flame size={fallbackSize} color="primary" />
}
