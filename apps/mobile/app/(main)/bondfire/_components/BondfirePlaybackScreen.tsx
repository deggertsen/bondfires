import { Text } from '@bondfires/ui'
import { ChevronLeft, ChevronRight, FileText, Settings } from '@bondfires/ui/icons'
import { useObservable, useValue } from '@legendapp/state/react'
import { LinearGradient } from 'expo-linear-gradient'
import { Stack, useRouter } from 'expo-router'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { ListViewToken, StatusBarStyle } from 'react-native'
import { FlatList, Pressable, StatusBar } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { XStack, YStack } from 'tamagui'
import type { Id } from '../../../../../../convex/_generated/dataModel'
import { InviteSheet } from '../../../../components/InviteSheet'
import { NotepadOverlay } from '../../../../components/NotepadOverlay'
import { SettingsPopover } from '../../../../components/SettingsPopover'
import { VIDEO_OVERLAY_COLORS as OVERLAY_COLORS } from '../../../../components/videoOverlayColors'
import { viewerMayRecordResponse } from '../../../../lib/respondGate'
import { routes } from '../../../../lib/routes'
import type {
  BondfireDetailData,
  BondfireVideoItem,
  ScrollToIndexFailedInfo,
} from '../_lib/bondfireDetailHelpers'
import { SCREEN_WIDTH } from '../_lib/bondfireDetailHelpers'
import {
  type LiveHandoff,
  PLAYBACK_HEADER_BOTTOM_PADDING,
  PLAYBACK_HEADER_HEIGHT,
  PLAYBACK_HEADER_TOP_PADDING,
  presenceTop,
} from '../_lib/liveWatch'
import type { ThreadCatchUp } from '../_lib/threadCatchUp'
import type { PlaybackBarState } from '../_lib/videoPlayerState'
import { PlaybackScrubBar } from './PlaybackScrubBar'
import { ThreadBrowser } from './ThreadBrowser'
import { VideoPlayer, type VideoPlayerHandle } from './VideoPlayer'

function waitForNextFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}

function getNowPlayingTitle(bondfireData: BondfireDetailData, video: BondfireVideoItem) {
  const threadTitle = bondfireData.title || bondfireData.aiTitle
  if (!video.isMainVideo && video.summary) return video.summary
  return threadTitle || video.summary || `${video.creatorName}'s Bondfire`
}

export function BondfirePlaybackScreen({
  statusBarStyle,
  bondfireId,
  bondfireData,
  canInvite,
  respondContext,
  videoItems,
  liveHandoff,
  currentVideoIndex,
  isFocused,
  isAppActive,
  isScrubbing,
  flatListRef,
  onBackPress,
  onVideoComplete,
  onVideoStart,
  onProgress,
  onScrubbingChange,
  onVideoIndexChange,
  initialVideoIndex,
  catchUp,
  catchUpAutoOpenPending,
  onCatchUpAutoOpened,
  linkedVideoKey,
  hasOlderResponses,
  loadingOlderResponses,
  onLoadOlderResponses,
  onScrollToIndexFailed,
}: {
  statusBarStyle: StatusBarStyle
  bondfireId: Id<'bondfires'>
  bondfireData: BondfireDetailData
  canInvite: boolean
  /** Undefined while camp context is loading. Camp fires must not open Respond first. */
  respondContext?:
    | { campId?: string | null; membershipStatus?: string | null; loaded: boolean }
    | undefined
  videoItems: BondfireVideoItem[]
  liveHandoff: LiveHandoff
  currentVideoIndex: number
  isFocused: boolean
  isAppActive: boolean
  isScrubbing: boolean
  flatListRef: RefObject<FlatList<BondfireVideoItem> | null>
  onBackPress: () => void
  onVideoComplete: (positionMs?: number, durationMs?: number) => void
  onVideoStart: () => void
  onProgress: (progress: number, positionMs: number, durationMs?: number) => void
  onScrubbingChange: (scrubbing: boolean) => void
  onVideoIndexChange: (index: number) => void
  initialVideoIndex: number
  catchUp: ThreadCatchUp | null
  catchUpAutoOpenPending: boolean
  onCatchUpAutoOpened: () => void
  linkedVideoKey?: string
  hasOlderResponses: boolean
  loadingOlderResponses: boolean
  onLoadOlderResponses: () => void
  onScrollToIndexFailed: (info: ScrollToIndexFailedInfo) => void
}) {
  const router = useRouter()
  const insets = useSafeAreaInsets()
  const overlayTop = presenceTop(insets.top)
  const overlayState$ = useObservable({
    showSettings: false,
    showNotepad: false,
    isInviteSheetOpen: false,
    suppressPlayback: false,
  })
  const showSettings = useValue(overlayState$.showSettings)
  const showNotepad = useValue(overlayState$.showNotepad)
  const isInviteSheetOpen = useValue(overlayState$.isInviteSheetOpen)
  const suppressPlayback = useValue(overlayState$.suppressPlayback)
  const [effectiveRate, setEffectiveRate] = useState<{ videoId: string; rate: number } | null>(null)
  const onEffectiveRateChange = useCallback((videoId: string, rate: number) => {
    setEffectiveRate((previous) =>
      previous?.videoId === videoId && previous.rate === rate ? previous : { videoId, rate },
    )
  }, [])
  const activeVideoPlayerRef = useRef<VideoPlayerHandle>(null)
  // One scrub bar for the whole pager; the active page publishes into it.
  const playbackBar$ = useObservable<PlaybackBarState>({
    visible: false,
    canSeek: false,
    scrubbing: false,
    progress: 0,
    elapsedMs: 0,
    durationMs: 0,
    heatmap: null,
  })
  const getActivePlayer = useCallback(() => activeVideoPlayerRef.current, [])
  const respondNavigationPendingRef = useRef(false)
  const totalVideos = videoItems.length
  const canRespond = viewerMayRecordResponse({
    campStatus: bondfireData.campStatus,
    campId: respondContext?.campId,
    membershipStatus: respondContext?.membershipStatus,
    contextLoaded: respondContext?.loaded === true,
  })
  const processingResponseCount = bondfireData.processingResponses?.length ?? 0
  const viewabilityConfig = useRef({
    itemVisiblePercentThreshold: 50,
  }).current
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ListViewToken[] }) => {
      if (viewableItems.length > 0 && viewableItems[0].index != null) {
        onVideoIndexChange(viewableItems[0].index)
      }
    },
    [onVideoIndexChange],
  )
  const handleRespond = useCallback(async () => {
    if (bondfireData.campStatus === 'archived' || respondNavigationPendingRef.current) return
    respondNavigationPendingRef.current = true

    await activeVideoPlayerRef.current?.releaseSourceForRecorder()
    overlayState$.suppressPlayback.set(true)

    // Let React commit the source-less render as a fallback before the camera
    // route mounts. The imperative release above is the deterministic path;
    // this also covers the brief window where the active item has no ref.
    await waitForNextFrame()
    router.push(routes.createRespondTo(bondfireId))
  }, [bondfireData.campStatus, bondfireId, overlayState$, router])

  useEffect(() => {
    if (isFocused) {
      overlayState$.suppressPlayback.set(false)
      respondNavigationPendingRef.current = false
    }
  }, [isFocused, overlayState$])

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <StatusBar barStyle={statusBarStyle} />

      <YStack flex={1} backgroundColor={'background'}>
        <XStack
          position="absolute"
          top={0}
          left={0}
          right={0}
          zIndex={1100}
          paddingTop={insets.top + PLAYBACK_HEADER_TOP_PADDING}
          paddingHorizontal={16}
          paddingBottom={PLAYBACK_HEADER_BOTTOM_PADDING}
        >
          <LinearGradient
            colors={OVERLAY_COLORS.gradientTop}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: 100,
            }}
          />
          <XStack flex={1} justifyContent="space-between" alignItems="center">
            <Pressable onPress={onBackPress}>
              <XStack
                paddingHorizontal={12}
                height={PLAYBACK_HEADER_HEIGHT}
                borderRadius={20}
                backgroundColor={OVERLAY_COLORS.pillBackground}
                alignItems="center"
                gap={6}
              >
                <ChevronLeft size={22} color={OVERLAY_COLORS.textPrimary} />
                <Text fontSize={13} fontWeight="700" color={OVERLAY_COLORS.textPrimary}>
                  Campground
                </Text>
              </XStack>
            </Pressable>

            <XStack gap={8}>
              <Pressable
                onPress={() => overlayState$.showSettings.set(!overlayState$.showSettings.get())}
              >
                <YStack
                  width={40}
                  height={PLAYBACK_HEADER_HEIGHT}
                  borderRadius={20}
                  backgroundColor={showSettings ? 'primary' : OVERLAY_COLORS.pillBackground}
                  alignItems="center"
                  justifyContent="center"
                >
                  <Settings size={22} color={OVERLAY_COLORS.textPrimary} />
                </YStack>
              </Pressable>
              <Pressable
                onPress={() => overlayState$.showNotepad.set(!overlayState$.showNotepad.get())}
              >
                <YStack
                  width={40}
                  height={PLAYBACK_HEADER_HEIGHT}
                  borderRadius={20}
                  backgroundColor={showNotepad ? 'primary' : OVERLAY_COLORS.pillBackground}
                  alignItems="center"
                  justifyContent="center"
                >
                  <FileText size={22} color={OVERLAY_COLORS.textPrimary} />
                </YStack>
              </Pressable>
            </XStack>
          </XStack>
        </XStack>

        <FlatList
          key={`videos-${bondfireId}`}
          ref={flatListRef}
          data={videoItems}
          keyExtractor={(item) => item.key}
          renderItem={({ item, index }) => (
            <VideoPlayer
              ref={index === currentVideoIndex ? activeVideoPlayerRef : undefined}
              bondfireId={item.bondfireId}
              bondfireVideoId={item.bondfireVideoId}
              videoUrl={item.url}
              captionsUrl={item.captionsUrl}
              videoOwnerId={item.videoOwnerId}
              isActive={index === currentVideoIndex}
              isScreenFocused={isFocused && !suppressPlayback}
              isAppActive={isAppActive}
              onComplete={onVideoComplete}
              onStart={onVideoStart}
              onProgress={onProgress}
              onScrubbingChange={onScrubbingChange}
              creatorName={item.creatorName}
              campName={bondfireData.campName}
              bondfireTitle={getNowPlayingTitle(bondfireData, item)}
              isMainVideo={item.isMainVideo}
              responseIndex={item.responseIndex}
              isLive={item.isLive}
              liveHandoff={item.key === liveHandoff.videoId ? liveHandoff : undefined}
              isSegmented={item.isSegmented}
              segmentRecordingId={item.segmentRecordingId}
              recordingStopped={item.recordingStopped}
              onEffectiveRateChange={onEffectiveRateChange}
              onRespond={canRespond ? handleRespond : undefined}
              nextCreatorName={videoItems[index + 1]?.creatorName}
              playbackBar$={index === currentVideoIndex ? playbackBar$ : undefined}
            />
          )}
          horizontal
          pagingEnabled
          // The scrub bar sits outside the pager, so drags never reach it;
          // this is a backstop for any touch that slips through mid-scrub.
          scrollEnabled={!isScrubbing}
          showsHorizontalScrollIndicator={false}
          snapToInterval={SCREEN_WIDTH}
          snapToAlignment="start"
          decelerationRate="fast"
          // Every mounted item creates a native video player (even with a
          // null source). The RN default windowSize of 21 keeps players alive
          // for ~10 pages each side, which piles up native allocations on
          // long threads and raises iOS OOM-kill risk — cap to the current
          // page plus one neighbor per side.
          windowSize={3}
          initialNumToRender={1}
          maxToRenderPerBatch={2}
          onViewableItemsChanged={onViewableItemsChanged}
          viewabilityConfig={viewabilityConfig}
          initialScrollIndex={initialVideoIndex}
          getItemLayout={(_, index) => ({
            length: SCREEN_WIDTH,
            offset: SCREEN_WIDTH * index,
            index,
          })}
          onScrollToIndexFailed={onScrollToIndexFailed}
        />

        {currentVideoIndex < totalVideos - 1 && (
          <YStack
            position="absolute"
            right={8}
            top="50%"
            marginTop={-20}
            opacity={0.6}
            pointerEvents="none"
          >
            <ChevronRight size={32} color={OVERLAY_COLORS.textPrimary} />
          </YStack>
        )}

        <PlaybackScrubBar bar$={playbackBar$} getPlayer={getActivePlayer} />

        <ThreadBrowser
          key={`browser-${bondfireId}`}
          title={
            // || not ??: an empty-string user title must fall through, matching
            // the Boolean(title) gate the backend uses for aiTitle generation.
            bondfireData.title ||
            bondfireData.aiTitle ||
            `${bondfireData.creatorName ?? 'Anonymous'}'s Bondfire`
          }
          videoItems={videoItems}
          currentVideoIndex={currentVideoIndex}
          catchUp={catchUp}
          catchUpAutoOpenPending={catchUpAutoOpenPending}
          onCatchUpAutoOpened={onCatchUpAutoOpened}
          linkedVideoKey={linkedVideoKey}
          hasOlderResponses={hasOlderResponses}
          loadingOlderResponses={loadingOlderResponses}
          onLoadOlderResponses={onLoadOlderResponses}
          participants={bondfireData.participants}
          processingCount={processingResponseCount}
          canRespond={canRespond}
          canShare={canInvite}
          onSelectVideo={(index) => {
            flatListRef.current?.scrollToIndex({ index, animated: true })
          }}
          onRespond={handleRespond}
          onShare={() => overlayState$.isInviteSheetOpen.set(true)}
        />

        {showSettings && (
          <SettingsPopover
            topOffset={overlayTop}
            effectivePlaybackSpeed={
              effectiveRate?.videoId === videoItems[currentVideoIndex]?.key
                ? effectiveRate.rate
                : undefined
            }
            onPlaybackSpeedChange={(rate) =>
              activeVideoPlayerRef.current?.choosePlaybackSpeed(rate)
            }
            onClose={() => overlayState$.showSettings.set(false)}
          />
        )}
        {showNotepad && (
          <NotepadOverlay
            topOffset={overlayTop}
            onClose={() => overlayState$.showNotepad.set(false)}
          />
        )}

        <InviteSheet
          mode={bondfireData.personalCampId ? 'personal-bondfire' : 'bondfire'}
          id={bondfireId}
          open={isInviteSheetOpen}
          onClose={() => overlayState$.isInviteSheetOpen.set(false)}
        />
      </YStack>
    </>
  )
}
