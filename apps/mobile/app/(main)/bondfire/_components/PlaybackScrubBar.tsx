import { Text } from '@bondfires/ui'
import type { Observable } from '@legendapp/state'
import { useValue } from '@legendapp/state/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  type GestureResponderEvent,
  PanResponder,
  type PanResponderGestureState,
  Pressable,
  View,
} from 'react-native'
import Animated, {
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withTiming,
} from 'react-native-reanimated'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { XStack, YStack } from 'tamagui'
import { VIDEO_OVERLAY_COLORS as OVERLAY_COLORS } from '../../../../components/videoOverlayColors'
import { formatTime, SCREEN_WIDTH } from '../_lib/bondfireDetailHelpers'
import type { HeatmapPeak, ReactionHeatmap } from '../_lib/reactionHeatmap'
import type { PlaybackBarState, ScrubSnapshot } from '../_lib/videoPlayerState'
import type { VideoPlayerHandle } from './VideoPlayer'
import { HEATMAP_STRIP_HEIGHT } from './VideoPlayerOverlays'

/** Visuals stay inset; the touch strip spans the full width. */
const BAR_INSET = 20
/** Tall enough that a thumb aimed at the 4pt track cannot miss into the pager. */
const SCRUB_TOUCH_HEIGHT = 72
/** Strip bottom edge. With the track center below, the bar sits where the per-page bar did. */
const SCRUB_TOUCH_BOTTOM = 88
/** The track center, measured up from the strip's bottom edge. */
const TRACK_CENTER = 44
const TRACK_HEIGHT = 4
const TRACK_HEIGHT_SCRUBBING = 8
const THUMB_SIZE = 12
const THUMB_SIZE_SCRUBBING = 18
const TIME_BUBBLE_WIDTH = 104

const HEATMAP_MARKER_ROW_HEIGHT = 24
const HEATMAP_BARS_HEIGHT = 16
const HEATMAP_MARKER_WIDTH = 56

function clampFraction(value: number) {
  return Math.max(0, Math.min(1, value))
}

function HeatmapMarker({
  progress$,
  peak,
  left,
  onSeekMs,
}: {
  progress$: Observable<number>
  peak: HeatmapPeak
  left: number
  onSeekMs: (positionMs: number) => void
}) {
  const reduceMotion = useReducedMotion()
  // Re-renders only when the playhead crosses this marker, not on every tick.
  const passed = useValue(() => progress$.get() >= peak.position)
  const scale = useSharedValue(1)

  useEffect(() => {
    if (!passed || reduceMotion) return
    scale.value = withSequence(
      withTiming(1.45, { duration: 120 }),
      withTiming(1, { duration: 220 }),
    )
  }, [passed, reduceMotion, scale])

  const popStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }))

  return (
    <Pressable
      onPress={() => onSeekMs(peak.seekMs)}
      hitSlop={{ top: 12, bottom: 4, left: 4, right: 4 }}
      accessibilityRole="button"
      accessibilityLabel={`${peak.count} ${peak.emoji} reactions here. Jump to ${formatTime(peak.firstTimestampMs)}`}
      style={{
        position: 'absolute',
        top: 0,
        left,
        width: HEATMAP_MARKER_WIDTH,
        height: HEATMAP_MARKER_ROW_HEIGHT,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Animated.View style={popStyle}>
        <XStack
          height={22}
          paddingHorizontal={6}
          borderRadius={11}
          backgroundColor={OVERLAY_COLORS.pillBackground}
          borderWidth={1}
          borderColor={'secondary'}
          alignItems="center"
          gap={3}
        >
          <Text fontSize={12}>{peak.emoji}</Text>
          <Text fontSize={10} fontWeight="800" color={OVERLAY_COLORS.textPrimary}>
            {peak.count}
          </Text>
        </XStack>
      </Animated.View>
    </Pressable>
  )
}

/**
 * Where this video's reactions cluster: a density strip with the top emoji
 * pinned over each peak. Rendered above the scrub strip so a marker tap seeks
 * instead of starting a drag; everything but the markers lets touches through.
 */
function ReactionHeatmapStrip({
  progress$,
  heatmap,
  onSeekMs,
}: {
  progress$: Observable<number>
  heatmap: ReactionHeatmap
  onSeekMs: (positionMs: number) => void
}) {
  const [width, setWidth] = useState(0)

  return (
    <YStack
      height={HEATMAP_STRIP_HEIGHT}
      justifyContent="flex-end"
      pointerEvents="box-none"
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      <View style={{ height: HEATMAP_MARKER_ROW_HEIGHT }} pointerEvents="box-none">
        {width > 0
          ? heatmap.peaks.map((peak) => (
              <HeatmapMarker
                key={`${peak.position}-${peak.emoji}`}
                progress$={progress$}
                peak={peak}
                left={Math.min(
                  Math.max(0, peak.position * width - HEATMAP_MARKER_WIDTH / 2),
                  Math.max(0, width - HEATMAP_MARKER_WIDTH),
                )}
                onSeekMs={onSeekMs}
              />
            ))
          : null}
      </View>
      <XStack
        height={HEATMAP_BARS_HEIGHT}
        marginTop={4}
        alignItems="flex-end"
        gap={2}
        pointerEvents="none"
      >
        {heatmap.bins.map((bin, index) => (
          <YStack
            // biome-ignore lint/suspicious/noArrayIndexKey: bins are fixed positions along the bar
            key={index}
            flex={1}
            height={2 + bin * (HEATMAP_BARS_HEIGHT - 2)}
            borderRadius={1}
            backgroundColor={'secondary'}
            opacity={0.25 + bin * 0.75}
          />
        ))}
      </XStack>
    </YStack>
  )
}

function ScrubTrack({ bar$ }: { bar$: Observable<PlaybackBarState> }) {
  const progress = useValue(bar$.progress)
  const scrubbing = useValue(bar$.scrubbing)
  const progressPercent = `${clampFraction(progress) * 100}%`
  const trackHeight = scrubbing ? TRACK_HEIGHT_SCRUBBING : TRACK_HEIGHT
  const thumbSize = scrubbing ? THUMB_SIZE_SCRUBBING : THUMB_SIZE

  return (
    <YStack
      position="absolute"
      left={BAR_INSET}
      right={BAR_INSET}
      top={SCRUB_TOUCH_HEIGHT - TRACK_CENTER - trackHeight / 2}
      height={trackHeight}
      backgroundColor={OVERLAY_COLORS.progressTrack}
      borderRadius={trackHeight / 2}
      pointerEvents="none"
    >
      <YStack
        height={trackHeight}
        backgroundColor={'primary'}
        borderRadius={trackHeight / 2}
        width={progressPercent}
      />
      <YStack
        position="absolute"
        top={(trackHeight - thumbSize) / 2}
        left={progressPercent}
        marginLeft={-thumbSize / 2}
        width={thumbSize}
        height={thumbSize}
        borderRadius={thumbSize / 2}
        backgroundColor={'primary'}
      />
    </YStack>
  )
}

function ScrubTimes({ bar$ }: { bar$: Observable<PlaybackBarState> }) {
  const elapsedMs = useValue(bar$.elapsedMs)
  const durationMs = useValue(bar$.durationMs)

  return (
    <XStack
      position="absolute"
      left={BAR_INSET}
      right={BAR_INSET}
      bottom={12}
      justifyContent="space-between"
      pointerEvents="none"
    >
      <Text fontSize={12} color={OVERLAY_COLORS.textSecondary}>
        {formatTime(elapsedMs)}
      </Text>
      <Text fontSize={12} color={OVERLAY_COLORS.textSecondary}>
        {formatTime(Math.max(durationMs, elapsedMs))}
      </Text>
    </XStack>
  )
}

/** While dragging: the time under the thumb, big enough to read past a finger. */
function ScrubTimeBubble({ bar$, bottom }: { bar$: Observable<PlaybackBarState>; bottom: number }) {
  const scrubbing = useValue(bar$.scrubbing)
  const progress = useValue(bar$.progress)
  const elapsedMs = useValue(bar$.elapsedMs)
  if (!scrubbing) return null

  const trackWidth = SCREEN_WIDTH - BAR_INSET * 2
  const thumbX = BAR_INSET + clampFraction(progress) * trackWidth
  const left = Math.max(
    8,
    Math.min(SCREEN_WIDTH - TIME_BUBBLE_WIDTH - 8, thumbX - TIME_BUBBLE_WIDTH / 2),
  )

  return (
    <YStack
      position="absolute"
      left={left}
      bottom={bottom}
      width={TIME_BUBBLE_WIDTH}
      paddingVertical={8}
      borderRadius={20}
      backgroundColor={OVERLAY_COLORS.pillBackground}
      alignItems="center"
      zIndex={11}
      pointerEvents="none"
    >
      <Text fontSize={22} fontWeight="800" color={OVERLAY_COLORS.textPrimary}>
        {formatTime(elapsedMs)}
      </Text>
    </YStack>
  )
}

/**
 * The bondfire scrub bar, rendered once by the playback screen as a sibling
 * of the horizontal pager (not inside a page). iOS's native paging scroll view
 * does not reliably yield a horizontal drag to a JS responder on a child, so a
 * bar inside a page often swiped to the neighboring video instead of seeking.
 * Out here the pager never sees touches that land on the strip.
 *
 * Drags go to the active page's player through its handle, resolved per call.
 */
export function PlaybackScrubBar({
  bar$,
  getPlayer,
}: {
  bar$: Observable<PlaybackBarState>
  getPlayer: () => VideoPlayerHandle | null
}) {
  const insets = useSafeAreaInsets()
  const visible = useValue(bar$.visible)
  const canSeek = useValue(bar$.canSeek)
  const heatmap = useValue(bar$.heatmap)
  // Read here and mount the bubble conditionally: its progress/elapsed
  // subscriptions then exist only while a drag is live.
  const scrubbing = useValue(bar$.scrubbing)
  const getPlayerRef = useRef(getPlayer)
  getPlayerRef.current = getPlayer
  const stripWidthRef = useRef(SCREEN_WIDTH)
  const scrubPlayerRef = useRef<VideoPlayerHandle | null>(null)

  const panResponder = useMemo(() => {
    const fractionAt = (pageX: number) => {
      const trackWidth = stripWidthRef.current - BAR_INSET * 2
      return trackWidth > 0 ? clampFraction((pageX - BAR_INSET) / trackWidth) : 0
    }
    const show = (snapshot: ScrubSnapshot | null) => {
      if (snapshot) bar$.assign(snapshot)
    }
    // The handle object is rebuilt when its deps change, so follow the active
    // page's handle while it is still this scrub's; a page change ends it.
    const resolvePlayer = () => {
      const active = getPlayerRef.current()
      if (active?.isScrubbing()) {
        scrubPlayerRef.current = active
      } else if (scrubPlayerRef.current) {
        scrubPlayerRef.current.endScrub(null)
        scrubPlayerRef.current = null
        bar$.scrubbing.set(false)
      }
      return scrubPlayerRef.current
    }
    const finish = (evt: GestureResponderEvent, gestureState: PanResponderGestureState) => {
      const player = resolvePlayer()
      scrubPlayerRef.current = null
      bar$.scrubbing.set(false)
      if (!player) return
      const releasePageX = gestureState.moveX > 0 ? gestureState.moveX : evt.nativeEvent.pageX
      // A touch terminated without moving has no release pageX; a NaN fraction
      // would seek the player to NaN, so end without a final seek instead.
      const releaseFraction = Number.isFinite(releasePageX) ? fractionAt(releasePageX) : null
      show(player.endScrub(releaseFraction))
    }
    const canScrub = () => getPlayerRef.current()?.canScrub() ?? false

    return PanResponder.create({
      onStartShouldSetPanResponder: canScrub,
      onMoveShouldSetPanResponder: canScrub,
      onPanResponderTerminationRequest: () => false,

      onPanResponderGrant: (evt) => {
        const player = getPlayerRef.current()
        const snapshot = player?.beginScrub(fractionAt(evt.nativeEvent.pageX)) ?? null
        if (!player || !snapshot) return
        scrubPlayerRef.current = player
        bar$.assign({ ...snapshot, scrubbing: true })
      },

      onPanResponderMove: (_evt, gestureState) => {
        show(resolvePlayer()?.scrubTo(fractionAt(gestureState.moveX)) ?? null)
      },

      onPanResponderRelease: finish,
      onPanResponderTerminate: finish,
    })
  }, [bar$])

  if (!visible) return null

  const stripBottom = SCRUB_TOUCH_BOTTOM + insets.bottom

  return (
    <>
      <View
        {...panResponder.panHandlers}
        // Without a duration a drag cannot seek; let taps reach the page.
        pointerEvents={canSeek ? 'auto' : 'none'}
        onLayout={(event) => {
          stripWidthRef.current = event.nativeEvent.layout.width
        }}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: stripBottom,
          height: SCRUB_TOUCH_HEIGHT,
          zIndex: 10,
        }}
      >
        <ScrubTrack bar$={bar$} />
        <ScrubTimes bar$={bar$} />
      </View>

      {heatmap ? (
        <YStack
          position="absolute"
          left={BAR_INSET}
          right={BAR_INSET}
          bottom={stripBottom + TRACK_CENTER + 12}
          zIndex={11}
          pointerEvents="box-none"
        >
          <ReactionHeatmapStrip
            progress$={bar$.progress}
            heatmap={heatmap}
            onSeekMs={(positionMs) => getPlayerRef.current()?.seekToPlaybackMs(positionMs)}
          />
        </YStack>
      ) : null}

      {scrubbing ? (
        <ScrubTimeBubble
          bar$={bar$}
          bottom={stripBottom + TRACK_CENTER + (heatmap ? HEATMAP_STRIP_HEIGHT + 16 : 20)}
        />
      ) : null}
    </>
  )
}
