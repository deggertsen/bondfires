import {
  appActions,
  appStore$,
  safelyUseCurrentPlayer,
  telemetry,
  tierMeetsRequirement,
  usePresence,
  useSubscription,
} from '@bondfires/app'
import { Spinner, Text } from '@bondfires/ui'
import { type Observable, observe } from '@legendapp/state'
import { useObservable, useValue } from '@legendapp/state/react'
import { useMutation, useQuery } from 'convex/react'
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake'
import { LinearGradient } from 'expo-linear-gradient'
import {
  type VideoPlayer as ExpoVideoPlayer,
  useVideoPlayer,
  type VideoSource,
  VideoView,
} from 'expo-video'
import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AppState, type AppStateStatus, Pressable } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { YStack } from 'tamagui'
import { api } from '../../../../../../convex/_generated/api'
import type { Id } from '../../../../../../convex/_generated/dataModel'
import { playbackSize } from '../../../../../../packages/app/src/utils/playbackQualityPolicy'
import { FloatingReactionsLayer } from '../../../../components/FloatingReactionsLayer'
import type { ActiveReaction } from '../../../../components/ViewerPresenceStack'
import { VIDEO_OVERLAY_COLORS as OVERLAY_COLORS } from '../../../../components/videoOverlayColors'
import { useOptionalQuery } from '../../../../lib/media/useOptionalQuery'
import {
  REACTION_PLAYBACK_WINDOW_MS,
  REACTION_THROTTLE_MS,
  SCREEN_WIDTH,
  SCRUB_SEEK_THROTTLE_MS,
} from '../_lib/bondfireDetailHelpers'
import {
  applyWatchPlaybackRate,
  createLiveEdgePlayback,
  createWatchPlaybackRate,
  LIVE_EDGE_BUFFER_HOLD_MS,
} from '../_lib/liveEdgePlayback'
import {
  type LiveHandoff,
  liveWatchLabel,
  playbackClock,
  playbackSeekTarget,
  playbackTimeline,
} from '../_lib/liveWatch'
import { createPictureInPicturePlayback } from '../_lib/pictureInPicturePlayback'
import { buildReactionHeatmap } from '../_lib/reactionHeatmap'
import { usePlaybackQuality } from '../_lib/usePlaybackQuality'
import { type CaptionCue, fetchCaptionCues, findCaptionText } from '../_lib/videoCaptions'
import {
  clearActiveReactions,
  type PendingScrubSeek,
  type PlaybackBarState,
  pictureInPictureStopAction,
  resetReactionState,
  resolvePlayPauseAction,
  type ScrubSnapshot,
  shouldLoadVideoSource,
  shouldOwnPlaybackSession,
  shouldShowRespondNudge,
  suppressOwnerReplay,
  syncReactionPlaybackAfterSeek,
} from '../_lib/videoPlayerState'
import {
  createStallWatchdog,
  playbackRetryTransition,
  reloadVideoAtPosition,
} from '../_lib/videoStallRecovery'
import {
  CaptionOverlay,
  getFloatingReactionsAnchor,
  HEATMAP_STRIP_HEIGHT,
  LoadingOverlay,
  PausedReportButton,
  PlaybackErrorOverlay,
  PlayPauseIndicator,
  RESPOND_NUDGE_HEIGHT,
  ReactionPresenceLayer,
  ReportOverlayGate,
  RespondCTAOverlay,
  RespondNudgeCard,
  RightSideControls,
} from './VideoPlayerOverlays'

const PROGRESS_STATE_UPDATE_INTERVAL_MS = 250
const PROGRESS_TIME_UPDATE_INTERVAL_SECONDS = PROGRESS_STATE_UPDATE_INTERVAL_MS / 1000

function getFirstReactionAfter<T extends { timestampMs: number }>(
  reactions: readonly T[],
  timestampMs: number,
) {
  let low = 0
  let high = reactions.length

  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (reactions[mid].timestampMs <= timestampMs) {
      low = mid + 1
    } else {
      high = mid
    }
  }

  return low
}

export interface VideoPlayerHandle {
  choosePlaybackSpeed: (rate: number) => void
  releaseSourceForRecorder: () => Promise<void>
  /** The player has a seekable timeline. */
  canScrub: () => boolean
  isScrubbing: () => boolean
  /** Fractions are 0–1 along the displayed timeline. Null when nothing was seeked. */
  beginScrub: (fraction: number) => ScrubSnapshot | null
  scrubTo: (fraction: number) => ScrubSnapshot | null
  /** Pass null to end without a final seek (the drag left this page). */
  endScrub: (fraction: number | null) => ScrubSnapshot | null
  seekToPlaybackMs: (positionMs: number) => void
}

export interface VideoPlayerProps {
  ref?: Ref<VideoPlayerHandle>
  bondfireId?: Id<'bondfires'>
  bondfireVideoId?: Id<'bondfireVideos'>
  videoUrl: string | null
  captionsUrl?: string
  videoOwnerId: Id<'users'>
  isActive: boolean
  isScreenFocused: boolean
  isAppActive: boolean
  onComplete: (positionMs?: number, durationMs?: number) => void
  onStart: () => void
  onProgress: (progress: number, positionMs: number, durationMs?: number) => void
  onScrubbingChange?: (scrubbing: boolean) => void
  creatorName: string
  campName?: string
  bondfireTitle?: string
  isMainVideo: boolean
  responseIndex?: number
  liveHandoff?: LiveHandoff
  isLive?: boolean
  isSegmented?: boolean
  segmentRecordingId?: Id<'segmentRecordings'>
  recordingStopped?: boolean
  onEffectiveRateChange?: (videoId: string, rate: number) => void
  /** Present when the viewer can respond; shows Respond on pause, at the end, and near the end. */
  onRespond?: () => void
  /** Who plays after this video, for the near-end Respond card. */
  nextCreatorName?: string
  /** The screen-level scrub bar; passed only to the active page, which publishes into it. */
  playbackBar$?: Observable<PlaybackBarState>
}

export function VideoPlayer({
  ref,
  bondfireId,
  bondfireVideoId,
  videoUrl,
  captionsUrl,
  videoOwnerId,
  isActive,
  isScreenFocused,
  isAppActive,
  onComplete,
  onStart,
  onProgress,
  onScrubbingChange,
  creatorName,
  campName,
  bondfireTitle,
  isMainVideo,
  liveHandoff,
  isLive = false,
  isSegmented = false,
  segmentRecordingId,
  recordingStopped = false,
  onEffectiveRateChange,
  onRespond,
  nextCreatorName,
  playbackBar$,
}: VideoPlayerProps) {
  const videoId = bondfireId || bondfireVideoId || ''
  const autoplayVideos = useValue(appStore$.preferences.autoplayVideos)
  const isMuted = useValue(appStore$.preferences.videoMuted)
  const playbackQuality = useValue(appStore$.preferences.playbackQuality) ?? 720
  const playbackSpeed = useValue(appStore$.preferences.playbackSpeed)
  // Replacements keep this watch's latch; a new video starts with the saved preference.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only video identity creates a new watch.
  const watchRate = useMemo(() => createWatchPlaybackRate(playbackSpeed), [videoId])
  watchRate.syncPreference(playbackSpeed)
  const liveLabel = liveWatchLabel(isLive, recordingStopped)
  const serverDuration = useQuery(
    api.segmentMedia.playbackDuration,
    isActive && isScreenFocused && isLive && segmentRecordingId
      ? { recordingId: segmentRecordingId }
      : 'skip',
  )
  const serverDurationRef = useRef(0)
  serverDurationRef.current = serverDuration ?? 0
  const currentUserId = useValue(appStore$.userId)
  const shouldSuppressPlayback = suppressOwnerReplay(
    isLive,
    isSegmented,
    currentUserId === videoOwnerId,
  )
  const videoReactionKey = isMainVideo
    ? `bondfire:${bondfireId ?? ''}`
    : `response:${bondfireVideoId ?? ''}`

  const { viewers } = usePresence({
    videoType: isMainVideo ? 'bondfire' : 'response',
    videoId: isMainVideo
      ? (bondfireId as string | undefined)
      : (bondfireVideoId as string | undefined),
    isActive,
    isScreenFocused,
    isAppActive,
    currentUserId: currentUserId ?? undefined,
  })

  const { currentTier } = useSubscription()
  const isPaid = tierMeetsRequirement(currentTier, 'plus')
  const shouldHandleReactions = isActive && isScreenFocused && isAppActive
  // The focused player owns the system playback session even while the app is
  // backgrounded. Foreground-only UI and presence keep their isAppActive gate.
  const ownsPlaybackSession = shouldOwnPlaybackSession({
    isActive,
    isScreenFocused,
    shouldSuppressPlayback,
  })

  const currentUser = useQuery(api.users.current, shouldHandleReactions ? {} : 'skip')
  // Reactions are optional decoration. A failed subscription must never
  // replace the video screen with the route's error boundary.
  const { data: recentEmojis, error: recentError } = useOptionalQuery(
    api.videoReactions.getRecentEmojis,
    isPaid && shouldHandleReactions ? {} : 'skip',
  )
  const { data: reactionsData, error: reactionsError } = useOptionalQuery(
    api.videoReactions.getReactions,
    shouldHandleReactions && (isMainVideo ? bondfireId : bondfireVideoId)
      ? isMainVideo
        ? { bondfireId }
        : { bondfireVideoId }
      : 'skip',
  )
  useEffect(() => {
    if (recentError || reactionsError) {
      telemetry.error('video:reactions:query', 'Unable to load video reactions', {
        videoReactionKey,
        recentError: recentError?.message,
        reactionsError: reactionsError?.message,
      })
    }
  }, [recentError, reactionsError, videoReactionKey])
  const reactionsDataRef = useRef<typeof reactionsData>(reactionsData)

  useEffect(() => {
    reactionsDataRef.current = reactionsData
  }, [reactionsData])

  const addReactionMutation = useMutation(api.videoReactions.addReaction)
  const currentUrl = shouldLoadVideoSource({
    videoUrl,
    isActive,
    isScreenFocused,
    shouldSuppressPlayback,
  })
    ? videoUrl
    : null

  const currentSource = useMemo<VideoSource>(() => {
    if (!currentUrl) return null

    const artist = creatorName.trim() || 'Unknown'
    return {
      uri: currentUrl,
      metadata: {
        artist,
        album: campName?.trim() || 'Bondfires',
        title: bondfireTitle?.trim() || `${artist}'s Bondfire`,
      },
    }
  }, [bondfireTitle, campName, creatorName, currentUrl])

  const insets = useSafeAreaInsets()
  const state$ = useObservable({
    showReport: false,
    progress: 0,
    duration: 0,
    elapsedMs: 0,
    captionText: '',
    isLoading: true,
    hasError: false,
    isPlaying: false,
    userInitiatedPlay: false,
    hasEnded: false,
    emojiGridOpen: false,
    activeReactions: [] as ActiveReaction[],
    triggeredReactionIds: {} as Record<string, true>,
    lastReactionTime: 0,
    lastReactionPlaybackMs: null as number | null,
  })

  const triggeredReactionIdsRef = useRef<Record<string, true>>({})
  const lastReactionPlaybackMsRef = useRef<number | null>(null)
  const lastProgressStateUpdateAtRef = useRef(0)

  const isPlaying = useValue(state$.isPlaying)
  const durationMs = useValue(state$.duration)
  // Built from the visibility-filtered rows playback already replays, so the
  // markers never point at a reaction the viewer cannot see.
  const reactionHeatmap = useMemo(
    () => (isLive ? null : buildReactionHeatmap(reactionsData, durationMs)),
    [durationMs, isLive, reactionsData],
  )
  const heatmapOffset = reactionHeatmap ? HEATMAP_STRIP_HEIGHT : 0
  // Derived here, not in the card, so captions can lift above it.
  const showRespondNudge = useValue(
    () =>
      !!onRespond &&
      shouldShowRespondNudge({
        isPlaying: state$.isPlaying.get(),
        hasEnded: state$.hasEnded.get(),
        duration: state$.duration.get(),
        elapsedMs: state$.elapsedMs.get(),
        isLive,
      }),
  )
  const videoViewRef = useRef<VideoView>(null)
  const isInPictureInPictureRef = useRef(false)

  const resetLocalReactionState = useCallback(() => {
    triggeredReactionIdsRef.current = {}
    lastReactionPlaybackMsRef.current = null
    resetReactionState(state$)
  }, [state$])

  useEffect(() => {
    if (videoReactionKey) {
      resetLocalReactionState()
    }
  }, [resetLocalReactionState, videoReactionKey])

  const isScrubbingRef = useRef(false)
  const onScrubbingChangeRef = useRef(onScrubbingChange)
  onScrubbingChangeRef.current = onScrubbingChange
  const pendingScrubSeekRef = useRef<PendingScrubSeek>({
    fraction: null,
    timeout: null,
    lastSeekAt: 0,
  })

  const player = useVideoPlayer(currentSource, (player) => {
    player.maxResolution = playbackSize(playbackQuality)
    player.loop = false
    player.muted = isMuted
    applyWatchPlaybackRate(player, watchRate.getRate())
    player.preservesPitch = true
    player.timeUpdateEventInterval = PROGRESS_TIME_UPDATE_INTERVAL_SECONDS
    // Scope background playback to the one player eligible for automatic PiP.
    // Inactive FlatList neighbors also create native players with null sources.
    player.staysActiveInBackground = ownsPlaybackSession
  })

  usePlaybackQuality(player, ownsPlaybackSession, isScrubbingRef, pendingScrubSeekRef)

  // useVideoPlayer releases and replaces its native shared object whenever
  // currentSource changes, not only on unmount. Async work must therefore
  // validate the exact player instance it captured before touching native
  // properties or methods.
  const activePlayerRef = useRef<ExpoVideoPlayer | null>(player)
  activePlayerRef.current = player

  useLayoutEffect(() => {
    // Completion belongs to this native player, including metadata-only replacements.
    state$.hasEnded.set(false)
    return () => {
      if (activePlayerRef.current === player) {
        activePlayerRef.current = null
      }
    }
  }, [player, state$])

  const withCurrentPlayer = useCallback(
    <T,>(operation: (currentPlayer: ExpoVideoPlayer) => T) =>
      safelyUseCurrentPlayer(activePlayerRef.current, player, operation),
    [player],
  )

  // Fatal-error recovery: bounded automatic reloads before surfacing the
  // retry overlay. Reset whenever the source changes — a new URL is a new
  // playback attempt with a fresh budget.
  const errorRetryRef = useRef({
    retry: { attempts: 0, blocked: false },
    timer: null as ReturnType<typeof setTimeout> | null,
  })
  // Source key of the last attempted stall-recovery reload. Prevents
  // duplicate recovery reloads within one load attempt; a user retry or a
  // new source resets the recovery budget.
  const stallRecoverySourceKeyRef = useRef<string | null>(null)
  const stallRecoveryGenerationRef = useRef(0)
  const [playIntentVersion, setPlayIntentVersion] = useState(0)
  const hasRecordedPlaybackStartRef = useRef(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: currentUrl is the reset trigger, not read inside
  useEffect(() => {
    errorRetryRef.current.retry = playbackRetryTransition(
      errorRetryRef.current.retry,
      'reset',
    ).state
    stallRecoverySourceKeyRef.current = null
    stallRecoveryGenerationRef.current += 1
    hasRecordedPlaybackStartRef.current = false
    userPausedRef.current = false
    state$.hasError.set(false)
    return () => {
      stallRecoveryGenerationRef.current += 1
      if (errorRetryRef.current.timer) {
        clearTimeout(errorRetryRef.current.timer)
        errorRetryRef.current.timer = null
      }
    }
  }, [currentUrl, state$])

  // biome-ignore lint/correctness/useExhaustiveDependencies: videoId is the playback-session reset trigger.
  useEffect(() => {
    hasRecordedPlaybackStartRef.current = false
  }, [videoId])

  useEffect(() => {
    if (!ownsPlaybackSession) {
      hasRecordedPlaybackStartRef.current = false
    }
  }, [ownsPlaybackSession])

  // replaceAsync only swaps the source — expo-video does not resume playback
  // on its own, and none of the autoplay effect's dependencies change on a
  // retry, so a recovered player would sit paused behind a vanished overlay.
  // Mirror the autoplay effect's predicate after the source lands.
  //
  // The gates are read through a per-render ref, NOT closure props: the
  // helper runs after an async replaceAsync resolves, by which time the user
  // may have swiped away — a stale closure would start audio on a page that
  // should be paused. Backgrounding is allowed: PiP keeps this session alive.
  const playbackGateRef = useRef({ isActive, isScreenFocused, shouldSuppressPlayback })
  playbackGateRef.current = { isActive, isScreenFocused, shouldSuppressPlayback }
  // Deliberate user pause — auto-recovery must never play over it.
  const userPausedRef = useRef(false)
  const [isHoldingLiveEdge, setIsHoldingLiveEdge] = useState(false)

  const liveEdgePlayback = useMemo(() => {
    const canResume = () => {
      const gate = playbackGateRef.current
      return (
        gate.isActive &&
        gate.isScreenFocused &&
        !gate.shouldSuppressPlayback &&
        !userPausedRef.current &&
        !isScrubbingRef.current &&
        !state$.hasError.peek() &&
        !state$.hasEnded.peek() &&
        !!withCurrentPlayer(() => true) &&
        (appStore$.preferences.autoplayVideos.peek() || state$.userInitiatedPlay.peek())
      )
    }
    return createLiveEdgePlayback({
      isLive,
      preferredRate: playbackSpeed,
      watchRate,
      onHoldingChange: setIsHoldingLiveEdge,
      canResume,
      canPace: () =>
        canResume() &&
        hasRecordedPlaybackStartRef.current &&
        AppState.currentState === 'active' &&
        withCurrentPlayer((currentPlayer) => currentPlayer.status !== 'error') === true,
      setRate: (rate) => {
        if (playbackGateRef.current.isActive) onEffectiveRateChange?.(videoId, rate)
        withCurrentPlayer((currentPlayer) => {
          applyWatchPlaybackRate(currentPlayer, rate)
        })
      },
      pause: () => {
        withCurrentPlayer((currentPlayer) => currentPlayer.pause())
        state$.isPlaying.set(false)
      },
      resume: () => {
        withCurrentPlayer((currentPlayer) => currentPlayer.play())
      },
      onAction: (action) => {
        telemetry.info(
          action === 'switch-to-realtime'
            ? 'video:live_edge_fallback'
            : 'video:live_edge_buffer_hold',
          action === 'switch-to-realtime'
            ? 'Dropped live playback to 1x at the upload edge'
            : 'Holding live playback to let the stream buffer',
          { videoId, preferredRate: playbackSpeed, holdMs: LIVE_EDGE_BUFFER_HOLD_MS },
        )
      },
    })
  }, [isLive, playbackSpeed, state$, videoId, withCurrentPlayer, watchRate, onEffectiveRateChange])
  const liveEdgePlaybackRef = useRef(liveEdgePlayback)
  liveEdgePlaybackRef.current = liveEdgePlayback
  const applyPlaybackRate = liveEdgePlayback.applyRate

  useLayoutEffect(() => () => liveEdgePlayback.cancel(), [liveEdgePlayback])

  useEffect(() => {
    if (!isLive || !ownsPlaybackSession || !isAppActive) return
    const timer = setInterval(() => {
      if (liveEdgePlayback.checkForStall()) state$.isLoading.set(true)
    }, 500)
    return () => clearInterval(timer)
  }, [isLive, ownsPlaybackSession, isAppActive, liveEdgePlayback, state$])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (appState) => {
      // Restore playback before JS timers can be suspended, preserving PiP and
      // background audio. Current pause/ownership gates still take precedence.
      if (appState !== 'active') liveEdgePlayback.cancel(true)
    })
    return () => subscription.remove()
  }, [liveEdgePlayback])

  const pictureInPicturePlayback = useMemo(
    () =>
      createPictureInPicturePlayback({
        getPlayback: () =>
          withCurrentPlayer((currentPlayer) => ({
            isPlaying:
              (currentPlayer.playing || liveEdgePlayback.isHolding()) && !userPausedRef.current,
            canResume:
              ownsPlaybackSession &&
              !isScrubbingRef.current &&
              !state$.hasEnded.peek() &&
              !state$.hasError.peek() &&
              (autoplayVideos || state$.userInitiatedPlay.peek()),
          })),
        pause: (appState) => {
          const pauseStartedAt = Date.now()
          // Block autoplay and async recovery before touching the native player.
          liveEdgePlayback.cancel()
          userPausedRef.current = true
          withCurrentPlayer((currentPlayer) => currentPlayer.pause())
          state$.isPlaying.set(false)
          telemetry.info('video:pip_paused', 'Video paused after picture-in-picture dismissal', {
            videoId,
            isLive,
            appState,
            elapsedMs: Date.now() - pauseStartedAt,
          })
        },
        resume: (elapsedMs) => {
          withCurrentPlayer((currentPlayer) => {
            currentPlayer.play()
            userPausedRef.current = false
            state$.isPlaying.set(true)
            // The AppState watchdog listener may have run while we were paused.
            setPlayIntentVersion((version) => version + 1)
            telemetry.info(
              'video:pip_resumed',
              'Video resumed after returning from picture-in-picture',
              {
                videoId,
                isLive,
                appState: 'active',
                elapsedMs,
              },
            )
          })
        },
      }),
    [
      autoplayVideos,
      isLive,
      liveEdgePlayback,
      ownsPlaybackSession,
      state$,
      videoId,
      withCurrentPlayer,
    ],
  )

  useLayoutEffect(() => {
    return pictureInPicturePlayback.cancel
  }, [pictureInPicturePlayback])

  const canResumePlaybackAfterRecovery = useCallback(() => {
    const gate = playbackGateRef.current
    return (
      gate.isActive &&
      gate.isScreenFocused &&
      !gate.shouldSuppressPlayback &&
      !userPausedRef.current &&
      !isScrubbingRef.current &&
      !state$.hasError.peek() &&
      (appStore$.preferences.autoplayVideos.peek() || state$.userInitiatedPlay.peek())
    )
  }, [state$])

  const retryPlayback = useCallback(() => {
    if (!currentSource) return
    liveEdgePlayback.cancel()
    pictureInPicturePlayback.cancel()
    setPlayIntentVersion((version) => version + 1)
    telemetry.info('video:playback_retry', 'User retried video after playback failure', {
      videoId,
      isLive,
    })
    errorRetryRef.current.retry = playbackRetryTransition(
      errorRetryRef.current.retry,
      'reset',
    ).state
    stallRecoverySourceKeyRef.current = null
    stallRecoveryGenerationRef.current += 1
    state$.hasError.set(false)
    state$.isLoading.set(true)
    // Tapping "Try Again" is explicit play intent.
    state$.userInitiatedPlay.set(true)
    userPausedRef.current = false
    liveEdgePlayback.resetProgress()
    const currentPlayer = withCurrentPlayer((currentPlayer) => currentPlayer)
    if (!currentPlayer) return
    if (isLive && currentPlayer.status !== 'error') {
      // Wait in place at the upload head. A fatal native error, however,
      // requires reloading the source before play() can recover it.
      applyPlaybackRate()
      if (canResumePlaybackAfterRecovery()) currentPlayer.play()
      return
    }
    const generation = stallRecoveryGenerationRef.current
    void reloadVideoAtPosition({
      player: currentPlayer,
      source: currentSource,
      isCurrent: () =>
        stallRecoveryGenerationRef.current === generation && !!withCurrentPlayer(() => true),
      shouldResume: canResumePlaybackAfterRecovery,
    }).catch(() => {
      // Failure surfaces through the statusChange 'error' path, or this
      // player was released while replacement was in flight.
    })
  }, [
    currentSource,
    liveEdgePlayback,
    pictureInPicturePlayback,
    state$,
    videoId,
    isLive,
    canResumePlaybackAfterRecovery,
    applyPlaybackRate,
    withCurrentPlayer,
  ])

  // One mid-playback reload per source/user retry. Fatal-error retries retain
  // their separate budget. Never reload an initial load, live stream or pause.
  const scheduleStallRecovery = useCallback(() => {
    if (isLive || !currentUrl || !currentSource || stallRecoverySourceKeyRef.current === currentUrl)
      return
    if (!hasRecordedPlaybackStartRef.current || errorRetryRef.current.timer) return
    const gate = playbackGateRef.current
    if (!gate.isActive || !gate.isScreenFocused || AppState.currentState !== 'active') return
    if (shouldSuppressPlayback || userPausedRef.current || isScrubbingRef.current) return
    if (!(appStore$.preferences.autoplayVideos.peek() || state$.userInitiatedPlay.peek())) return
    const currentPlayer = withCurrentPlayer((player) => player)
    if (!currentPlayer) return

    stallRecoverySourceKeyRef.current = currentUrl
    const generation = ++stallRecoveryGenerationRef.current
    telemetry.warn('video:stall_recovery', 'Auto-reloading video after buffering stall', {
      videoId,
      isLive,
      positionMs: Math.round(currentPlayer.currentTime * 1000),
    })
    void reloadVideoAtPosition({
      player: currentPlayer,
      source: currentSource,
      isCurrent: () =>
        stallRecoveryGenerationRef.current === generation && !!withCurrentPlayer(() => true),
      shouldResume: () => {
        const latest = playbackGateRef.current
        return (
          latest.isActive &&
          latest.isScreenFocused &&
          !shouldSuppressPlayback &&
          !userPausedRef.current &&
          !state$.hasError.peek() &&
          (appStore$.preferences.autoplayVideos.peek() || state$.userInitiatedPlay.peek())
        )
      },
    }).catch(() => {
      // Native status errors use the existing retry path. If replacement hangs
      // or rejects silently, the foreground give-up timer remains the backstop.
    })
  }, [
    currentSource,
    currentUrl,
    isLive,
    shouldSuppressPlayback,
    state$,
    videoId,
    withCurrentPlayer,
  ])

  // Caption cues, fetched lazily when captions are on and this video has a
  // caption track. Cue matching happens in the timeUpdate listener below.
  const captionsEnabled = useValue(appStore$.preferences.captionsEnabled)
  const captionCuesRef = useRef<CaptionCue[] | null>(null)

  const syncCaptionText = useCallback(
    (positionMs: number) => {
      const cues = captionCuesRef.current
      const captionText = cues?.length ? findCaptionText(cues, positionMs) : ''
      if (state$.captionText.peek() !== captionText) {
        state$.captionText.set(captionText)
      }
    },
    [state$],
  )

  useEffect(() => {
    captionCuesRef.current = null
    state$.captionText.set('')
    if (!captionsEnabled || !captionsUrl || !ownsPlaybackSession) return

    let cancelled = false
    fetchCaptionCues(captionsUrl)
      .then((cues) => {
        if (cancelled) return
        captionCuesRef.current = cues
        // A paused player will not emit another timeUpdate just because the
        // caption file finished loading or captions were toggled on.
        const currentTime = withCurrentPlayer((currentPlayer) => currentPlayer.currentTime)
        if (currentTime !== undefined) {
          syncCaptionText(currentTime * 1000)
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return
        telemetry.warn(
          'video:captions:fetch_failed',
          error instanceof Error ? error.message : String(error),
          { videoId },
        )
      })
    return () => {
      cancelled = true
    }
  }, [
    captionsEnabled,
    captionsUrl,
    ownsPlaybackSession,
    state$,
    syncCaptionText,
    videoId,
    withCurrentPlayer,
  ])

  useEffect(() => {
    // Keep the system media session attached to the real native player. Only
    // the visible item opts in, so neighboring feed cells cannot take over.
    // staysActiveInBackground is required for automatic PiP: expo-video may
    // process the background transition before the native PiP transition.
    withCurrentPlayer((currentPlayer) => {
      currentPlayer.showNowPlayingNotification = ownsPlaybackSession
      currentPlayer.staysActiveInBackground = ownsPlaybackSession
    })
    return () => {
      withCurrentPlayer((currentPlayer) => {
        currentPlayer.showNowPlayingNotification = false
        currentPlayer.staysActiveInBackground = false
      })
    }
  }, [ownsPlaybackSession, withCurrentPlayer])

  const updatePlaybackProgress = useCallback(
    ({
      currentTime,
      duration,
      force = false,
    }: {
      currentTime: number
      duration: number
      force?: boolean
    }) => {
      const clock = withCurrentPlayer((currentPlayer) =>
        playbackClock(
          currentTime,
          duration,
          currentPlayer.bufferedPosition,
          serverDurationRef.current,
          isLive ? { offset: currentPlayer.currentOffsetFromLive } : undefined,
        ),
      )
      if (!clock) return
      // Only playback ticks count as watching. A live head is not a duration,
      // and ready/receipt updates (including a restore) are not playback.
      const trackWatch = !isLive && !force && Number.isFinite(duration) && duration > 0
      const currentProgress = clock.progress
      const positionMs = clock.elapsedMs
      const durationMs = clock.totalMs
      const now = Date.now()

      if (
        force ||
        currentProgress >= 1 ||
        now - lastProgressStateUpdateAtRef.current >= PROGRESS_STATE_UPDATE_INTERVAL_MS
      ) {
        lastProgressStateUpdateAtRef.current = now
        state$.duration.set(durationMs)
        state$.elapsedMs.set(positionMs)
        state$.progress.set(currentProgress)
        if (trackWatch) onProgress(currentProgress, positionMs, durationMs)
      }

      if (trackWatch && currentTime >= duration - 0.1) {
        onComplete(positionMs, durationMs)
      }
    },
    [onComplete, onProgress, state$, isLive, withCurrentPlayer],
  )

  const syncLocalReactionPlaybackAfterSeek = useCallback(
    (positionMs: number) => {
      syncReactionPlaybackAfterSeek({
        positionMs,
        reactionsData: reactionsDataRef.current,
        state$,
      })
      lastReactionPlaybackMsRef.current = Math.max(0, positionMs)
      triggeredReactionIdsRef.current = state$.triggeredReactionIds.get()
    },
    [state$],
  )

  const processTimedPlaybackUpdate = useCallback(
    (currentTime: number, duration: number) => {
      updatePlaybackProgress({ currentTime, duration })

      const playerPlaying = player?.playing ?? false
      if (state$.isPlaying.get() !== playerPlaying) {
        state$.isPlaying.set(playerPlaying)
      }

      const currentReactionsData = reactionsDataRef.current
      if (!currentReactionsData) return

      const currentMs = currentTime * 1000
      const previousMs = lastReactionPlaybackMsRef.current

      if (previousMs !== null && currentMs + REACTION_PLAYBACK_WINDOW_MS < previousMs) {
        syncLocalReactionPlaybackAfterSeek(currentMs)
        return
      }

      const windowStart = previousMs ?? Math.max(-1, currentMs - REACTION_PLAYBACK_WINDOW_MS)
      const crossedReactions: ActiveReaction[] = []
      let activeReactions: ActiveReaction[] | null = null
      let triggeredReactionIds = triggeredReactionIdsRef.current
      let shouldCommitTriggeredReactionIds = false
      const firstReactionIndex = getFirstReactionAfter(currentReactionsData, windowStart)

      for (let i = firstReactionIndex; i < currentReactionsData.length; i += 1) {
        const reaction = currentReactionsData[i]
        if (reaction.timestampMs > currentMs) break

        if (!triggeredReactionIds[reaction._id]) {
          if (!shouldCommitTriggeredReactionIds) {
            triggeredReactionIds = { ...triggeredReactionIds }
            shouldCommitTriggeredReactionIds = true
          }
          triggeredReactionIds[reaction._id] = true
          activeReactions ??= state$.activeReactions.get()
          const alreadyActive = activeReactions.some(
            (activeReaction) =>
              String(activeReaction.userId) === String(reaction.userId) &&
              activeReaction.emoji === reaction.emoji &&
              activeReaction.timestampMs === reaction.timestampMs,
          )
          if (alreadyActive) continue

          crossedReactions.push({
            id: reaction._id,
            userId: reaction.userId,
            userName: reaction.userDisplayName ?? '',
            userPhotoUrl: reaction.userPhotoUrl,
            emoji: reaction.emoji,
            timestampMs: reaction.timestampMs,
            createdAt: reaction.createdAt,
          })
        }
      }

      if (shouldCommitTriggeredReactionIds) {
        triggeredReactionIdsRef.current = triggeredReactionIds
        state$.triggeredReactionIds.set(triggeredReactionIds)
      }

      if (crossedReactions.length > 0) {
        state$.activeReactions.set([
          ...state$.activeReactions.get(),
          ...crossedReactions.sort((a, b) => a.createdAt - b.createdAt),
        ])
      }

      lastReactionPlaybackMsRef.current = currentMs
    },
    [player, state$, syncLocalReactionPlaybackAfterSeek, updatePlaybackProgress],
  )

  const recordPlaybackStart = useCallback(() => {
    if (hasRecordedPlaybackStartRef.current) return
    hasRecordedPlaybackStartRef.current = true
    onStart()
  }, [onStart])

  useEffect(() => {
    if (player && isActive && isScreenFocused) {
      applyPlaybackRate()
      player.timeUpdateEventInterval = PROGRESS_TIME_UPDATE_INTERVAL_SECONDS
    }
  }, [player, isActive, isScreenFocused, applyPlaybackRate])

  useEffect(() => {
    if (player) {
      player.muted = isMuted
    }
  }, [player, isMuted])

  useEffect(() => {
    if (!player) return

    const shouldPlay = isActive && isScreenFocused && !shouldSuppressPlayback

    if (shouldPlay) {
      applyPlaybackRate()
      if (
        !liveEdgePlayback.isHolding() &&
        !userPausedRef.current &&
        (autoplayVideos || state$.userInitiatedPlay.get())
      ) {
        player.play()
      }
    } else {
      liveEdgePlayback.cancel()
      if (isInPictureInPictureRef.current) {
        isInPictureInPictureRef.current = false
        videoViewRef.current?.stopPictureInPicture().catch(() => {})
      }
      player.pause()
      state$.isPlaying.set(false)
      if (!isActive) {
        state$.userInitiatedPlay.set(false)
      }
    }
  }, [
    player,
    isActive,
    isScreenFocused,
    autoplayVideos,
    applyPlaybackRate,
    liveEdgePlayback,
    state$,
    shouldSuppressPlayback,
  ])

  useEffect(() => {
    if (!player) return

    const restoreLivePosition = () => {
      if (
        isLive ||
        !liveHandoff ||
        !currentSource ||
        !ownsPlaybackSession ||
        isScrubbingRef.current
      )
        return false
      return withCurrentPlayer((current) => {
        if (current.status !== 'readyToPlay') return false
        const position = liveHandoff.takeForVod(current.duration)
        if (position === null) return false
        current.currentTime = position
        syncLocalReactionPlaybackAfterSeek(position * 1000)
        syncCaptionText(position * 1000)
        updatePlaybackProgress({ currentTime: position, duration: current.duration, force: true })
        return true
      })
    }

    const statusSubscription = player.addListener('statusChange', (status) => {
      if (!withCurrentPlayer(() => true)) return

      liveEdgePlayback.onStatus(status.status)

      if (status.status === 'readyToPlay') {
        errorRetryRef.current.retry = playbackRetryTransition(
          errorRetryRef.current.retry,
          'ready',
        ).state
        if (errorRetryRef.current.retry.blocked || state$.hasError.peek()) {
          player.pause()
          return
        }
        state$.isLoading.set(liveEdgePlayback.isWaitingForProgress())
        // The player self-recovered — a still-pending auto-retry would force
        // a pointless reload that interrupts playback mid-watch.
        if (errorRetryRef.current.timer) {
          clearTimeout(errorRetryRef.current.timer)
          errorRetryRef.current.timer = null
        }
      } else if (status.status === 'loading') {
        if (!state$.hasError.peek()) state$.isLoading.set(true)
      } else if (status.status === 'error') {
        // Weak-cellular HLS loads fail transiently all the time; previously
        // this status was ignored and the user stared at an infinite spinner.
        state$.isLoading.set(false)
        const errorMessage = status.error?.message ?? 'unknown'
        telemetry.warn('video:playback_error', 'Video player reported a playback error', {
          videoId,
          isLive,
          error: errorMessage,
          retryCount: errorRetryRef.current.retry.attempts,
          positionMs: Math.round((player.currentTime ?? 0) * 1000),
        })
        const decision = playbackRetryTransition(errorRetryRef.current.retry, 'error')
        errorRetryRef.current.retry = decision.state
        if (currentSource && decision.delayMs !== null) {
          const delayMs = decision.delayMs
          // A rapid second error must not orphan the previous timer — the
          // single-slot ref is the only handle cleanup paths can clear.
          if (errorRetryRef.current.timer) {
            clearTimeout(errorRetryRef.current.timer)
          }
          errorRetryRef.current.timer = setTimeout(() => {
            errorRetryRef.current.timer = null
            const currentPlayer = withCurrentPlayer((currentPlayer) => currentPlayer)
            if (!currentPlayer || state$.hasError.peek()) return
            const generation = ++stallRecoveryGenerationRef.current
            state$.isLoading.set(true)
            void reloadVideoAtPosition({
              player: currentPlayer,
              source: currentSource,
              isCurrent: () =>
                stallRecoveryGenerationRef.current === generation &&
                !!withCurrentPlayer(() => true),
              shouldResume: canResumePlaybackAfterRecovery,
            }).catch(() => {})
          }, delayMs)
        } else {
          if (errorRetryRef.current.timer) clearTimeout(errorRetryRef.current.timer)
          errorRetryRef.current.timer = null
          player.pause()
          state$.hasError.set(true)
        }
      }

      if (status.status === 'readyToPlay') {
        if (restoreLivePosition()) return
        if (ownsPlaybackSession && !isScrubbingRef.current && Number.isFinite(player.currentTime)) {
          updatePlaybackProgress({
            currentTime: player.currentTime,
            duration: player.duration,
            force: true,
          })
        }
      }
    })

    const endSubscription = player.addListener('playToEnd', () => {
      if (!ownsPlaybackSession || !withCurrentPlayer(() => true)) return
      if (isLive) {
        liveEdgePlayback.onStatus('loading')
        if (!state$.hasError.peek()) state$.isLoading.set(true)
        return
      }

      liveEdgePlayback.cancel()
      state$.hasEnded.set(true)
      state$.progress.set(1)
      state$.isPlaying.set(false)
      triggeredReactionIdsRef.current = {}
      lastReactionPlaybackMsRef.current = null
      state$.triggeredReactionIds.set(triggeredReactionIdsRef.current)
      state$.lastReactionPlaybackMs.set(lastReactionPlaybackMsRef.current)
      clearActiveReactions(state$)
      hasRecordedPlaybackStartRef.current = false
      onComplete(player.currentTime * 1000, player.duration ? player.duration * 1000 : undefined)
      if (isInPictureInPictureRef.current) {
        isInPictureInPictureRef.current = false
        videoViewRef.current?.stopPictureInPicture().catch(() => {})
      }
    })

    const playingSubscription = player.addListener('playingChange', ({ isPlaying }) => {
      if (!withCurrentPlayer(() => true)) return
      // Also handle playback resumed through native controls.
      if (isPlaying) {
        state$.hasEnded.set(false)
      }
      state$.isPlaying.set(ownsPlaybackSession ? isPlaying : false)
      if (ownsPlaybackSession && isPlaying) {
        recordPlaybackStart()
      }
    })

    const timeUpdateSubscription = player.addListener('timeUpdate', ({ currentTime }) => {
      if (
        !ownsPlaybackSession ||
        isScrubbingRef.current ||
        !withCurrentPlayer(() => true) ||
        player.status !== 'readyToPlay'
      ) {
        return
      }

      // Metadata can lag readyToPlay. Ignore the pre-seek tick if it
      // supplied the first usable VOD duration.
      if (restoreLivePosition()) return
      if (isLive) liveHandoff?.remember(currentTime)
      const madeProgress = liveEdgePlayback.onTimeUpdate(currentTime)
      if (madeProgress && !state$.hasError.peek()) state$.isLoading.set(false)
      recordPlaybackStart()
      processTimedPlaybackUpdate(currentTime, player.duration)

      syncCaptionText(currentTime * 1000)
    })

    // The native source may have become ready before listener attachment.
    restoreLivePosition()
    return () => {
      statusSubscription.remove()
      endSubscription.remove()
      playingSubscription.remove()
      timeUpdateSubscription.remove()
    }
  }, [
    player,
    onComplete,
    recordPlaybackStart,
    state$,
    ownsPlaybackSession,
    processTimedPlaybackUpdate,
    liveHandoff,
    syncLocalReactionPlaybackAfterSeek,
    syncCaptionText,
    updatePlaybackProgress,
    currentSource,
    liveEdgePlayback,
    videoId,
    isLive,
    withCurrentPlayer,
    canResumePlaybackAfterRecovery,
  ])

  // A receipt can advance the total while native playback is stalled.
  useEffect(() => {
    if (!ownsPlaybackSession || serverDuration === undefined || isScrubbingRef.current) return
    withCurrentPlayer((currentPlayer) =>
      updatePlaybackProgress({
        currentTime: currentPlayer.currentTime,
        duration: currentPlayer.duration,
        force: true,
      }),
    )
  }, [serverDuration, ownsPlaybackSession, withCurrentPlayer, updatePlaybackProgress])

  const keepAwakeTag = `video-playback-${videoId}`
  const shouldKeepAwake =
    isScreenFocused && isAppActive && isActive && (isPlaying || isHoldingLiveEdge)
  useEffect(() => {
    if (shouldKeepAwake) {
      activateKeepAwakeAsync(keepAwakeTag)
    } else {
      deactivateKeepAwake(keepAwakeTag)
    }

    return () => {
      deactivateKeepAwake(keepAwakeTag)
    }
  }, [shouldKeepAwake, keepAwakeTag])

  // Buffering-stall watchdog. Warn once after 15s of continuous loading so
  // stalls show up in telemetry, and give up into the retry overlay instead
  // of spinning forever. Live streams get a longer give-up: a creator-side
  // network switch legitimately gaps the stream for up to the full 60s Mux
  // reconnect window (viewers hold the last frame — no slate, by design),
  // and showing "couldn't play" mid-gap would break a recoverable watch.
  const stallGiveUpMs = isLive ? 75_000 : 45_000
  const isLoadingValue = useValue(state$.isLoading)
  // biome-ignore lint/correctness/useExhaustiveDependencies: loading and explicit play-intent changes restart the clock; timer callbacks read current refs.
  useEffect(() => {
    const watchdog = createStallWatchdog({
      isLive,
      canRun: () =>
        isActive &&
        isScreenFocused &&
        isAppActive &&
        AppState.currentState === 'active' &&
        !!currentUrl &&
        state$.isLoading.peek() &&
        !state$.hasError.peek() &&
        !userPausedRef.current &&
        !shouldSuppressPlayback &&
        (autoplayVideos || state$.userInitiatedPlay.peek()),
      onWarn: () => {
        const currentTime = withCurrentPlayer((player) => player.currentTime)
        if (currentTime === undefined) return
        telemetry.warn('video:playback_stall', 'Video stuck buffering', {
          videoId,
          isLive,
          stalledForMs: 15_000,
          positionMs: Math.round(currentTime * 1000),
        })
      },
      onRecover: scheduleStallRecovery,
      onGiveUp: () => {
        const currentTime = withCurrentPlayer((player) => player.currentTime)
        if (currentTime === undefined) return
        liveEdgePlaybackRef.current.cancel()
        stallRecoveryGenerationRef.current += 1
        errorRetryRef.current.retry.blocked = true
        if (errorRetryRef.current.timer) clearTimeout(errorRetryRef.current.timer)
        errorRetryRef.current.timer = null
        withCurrentPlayer((player) => player.pause())
        telemetry.warn('video:playback_stall_timeout', 'Video buffering timed out', {
          videoId,
          isLive,
          stalledForMs: stallGiveUpMs,
          positionMs: Math.round(currentTime * 1000),
        })
        state$.isLoading.set(false)
        state$.hasError.set(true)
      },
    })
    watchdog.restart()
    const subscription = AppState.addEventListener('change', watchdog.restart)
    return () => {
      subscription.remove()
      watchdog.stop()
    }
  }, [
    isActive,
    isScreenFocused,
    isAppActive,
    currentUrl,
    isLoadingValue,
    playIntentVersion,
    autoplayVideos,
    shouldSuppressPlayback,
    withCurrentPlayer,
    state$,
    videoId,
    isLive,
    scheduleStallRecovery,
    stallGiveUpMs,
  ])

  // Crash-survivable breadcrumb: if the app dies (OOM, native AVPlayer crash)
  // while a video is actively playing, the next launch reports
  // crash:last_breadcrumb with this context. Recording has had the same
  // protection since the camera-freeze fix; playback crashes were invisible.
  useEffect(() => {
    if (isActive && isScreenFocused && isPlaying) {
      telemetry.setCrashBreadcrumb('video:watching', { videoId, isLive })
      return () => {
        telemetry.clearCrashBreadcrumb()
      }
    }
    return undefined
  }, [isActive, isScreenFocused, isPlaying, videoId, isLive])

  useEffect(() => {
    const subscription = AppState.addEventListener(
      'change',
      pictureInPicturePlayback.onAppStateChange,
    )
    return () => {
      subscription.remove()
      pictureInPicturePlayback.cancel()
    }
  }, [pictureInPicturePlayback])

  const handlePictureInPictureStart = useCallback(() => {
    pictureInPicturePlayback.cancel()
    isInPictureInPictureRef.current = true
    telemetry.info('video:pip_start', 'Video entered picture-in-picture', { videoId, isLive })
  }, [pictureInPicturePlayback, isLive, videoId])

  const handlePictureInPictureStop = useCallback(() => {
    // RN 0.88 types currentState as string | null | undefined.
    const appState = (AppState.currentState ?? 'unknown') as AppStateStatus
    isInPictureInPictureRef.current = false
    telemetry.info('video:pip_stop', 'Video exited picture-in-picture', {
      videoId,
      isLive,
      appState,
      action: pictureInPictureStopAction(appState),
    })
    pictureInPicturePlayback.stop(appState)
  }, [pictureInPicturePlayback, isLive, videoId])

  const togglePlayPause = useCallback(() => {
    // A pacing hold is still play intent. Capture it before cancelling its timer
    // so a tap pauses instead of undoing the hold and unexpectedly playing.
    const wasHolding = liveEdgePlayback.isHolding()
    liveEdgePlayback.cancel()
    const action = withCurrentPlayer((currentPlayer) => {
      const resolved = resolvePlayPauseAction({
        isPlaying: currentPlayer.playing,
        isHolding: wasHolding,
        hasEnded: state$.hasEnded.get(),
        currentTime: currentPlayer.currentTime ?? 0,
        duration: currentPlayer.duration ?? 0,
      })
      if (resolved === 'pause') {
        currentPlayer.pause()
      } else if (resolved === 'replay') {
        currentPlayer.replay()
      } else {
        currentPlayer.play()
      }
      return resolved
    })
    if (!action) return
    // A successful pause, resume or replay invalidates the previous completion.
    // Do not wait for an asynchronous native playingChange event to clear it.
    state$.hasEnded.set(false)
    pictureInPicturePlayback.cancel()
    setPlayIntentVersion((version) => version + 1)

    if (action === 'replay') {
      triggeredReactionIdsRef.current = {}
      lastReactionPlaybackMsRef.current = null
      state$.triggeredReactionIds.set(triggeredReactionIdsRef.current)
      state$.lastReactionPlaybackMs.set(lastReactionPlaybackMsRef.current)
      clearActiveReactions(state$)
      state$.isPlaying.set(true)
      state$.userInitiatedPlay.set(true)
      userPausedRef.current = false
    } else if (action === 'pause') {
      state$.isPlaying.set(false)
      // Deliberate pause — error auto-recovery must not resume over it.
      userPausedRef.current = true
    } else {
      state$.userInitiatedPlay.set(true)
      userPausedRef.current = false
      state$.isPlaying.set(true)
    }
  }, [liveEdgePlayback, pictureInPicturePlayback, state$, withCurrentPlayer])

  const toggleMute = useCallback(() => {
    if (withCurrentPlayer(() => true)) {
      appActions.setVideoMuted(!isMuted)
    }
  }, [isMuted, withCurrentPlayer])

  const handleEmojiSelect = useCallback(
    (emoji: string) => {
      const now = Date.now()
      if (now - state$.lastReactionTime.get() < REACTION_THROTTLE_MS) return false
      state$.lastReactionTime.set(now)

      const optimisticId = `optimistic-${now}-${Math.random()}`
      const currentTime = withCurrentPlayer((currentPlayer) => currentPlayer.currentTime) ?? 0
      const currentMs = Math.floor(currentTime * 1000)
      const reaction: ActiveReaction = {
        id: optimisticId,
        userId: currentUserId ?? '',
        userName: currentUser?.displayName ?? currentUser?.name ?? '',
        userPhotoUrl: currentUser?.photoUrl,
        emoji,
        timestampMs: currentMs,
        createdAt: now,
      }
      state$.activeReactions.set([...state$.activeReactions.get(), reaction])

      if (bondfireId || bondfireVideoId) {
        addReactionMutation({
          bondfireId: isMainVideo ? bondfireId : undefined,
          bondfireVideoId: !isMainVideo ? bondfireVideoId : undefined,
          emoji,
          timestampMs: currentMs,
        })
          .then((savedReaction) => {
            if (savedReaction?._id) {
              triggeredReactionIdsRef.current = {
                ...triggeredReactionIdsRef.current,
                [savedReaction._id]: true,
              }
              state$.triggeredReactionIds.set(triggeredReactionIdsRef.current)
            }
          })
          .catch(() => {
            // Silent failure - no error toast, reaction just doesn't persist
          })
      }

      return true
    },
    [
      withCurrentPlayer,
      currentUserId,
      currentUser,
      bondfireId,
      bondfireVideoId,
      isMainVideo,
      addReactionMutation,
      state$,
    ],
  )

  const handleReactionExpired = useCallback(
    (id: string) => {
      state$.activeReactions.set(state$.activeReactions.get().filter((r) => r.id !== id))
    },
    [state$],
  )

  const readSeekTimeline = useCallback(() => {
    if (!currentUrl) return null
    return withCurrentPlayer((current) => {
      if (current.status !== 'readyToPlay' || !Number.isFinite(current.currentTime)) return null
      const timeline = playbackTimeline(
        current.currentTime,
        current.duration,
        current.bufferedPosition,
        serverDurationRef.current,
        isLive ? { offset: current.currentOffsetFromLive } : undefined,
      )
      return timeline.seekEnd > 0 ? timeline : null
    })
  }, [currentUrl, isLive, withCurrentPlayer])

  // Freeze the displayed head during a drag. A rewind can temporarily shrink
  // the native buffer, but the same finger position must map to the same time.
  const scrubTimelineRef = useRef<ReturnType<typeof playbackTimeline> | null>(null)
  const seek = useCallback(
    (target: { fraction: number } | { positionMs: number }, shouldSeek = true) => {
      const timeline = scrubTimelineRef.current ?? readSeekTimeline()
      if (!timeline) return
      const seekTime = playbackSeekTarget(timeline, target)
      if (seekTime === null) return

      pictureInPicturePlayback.cancel()
      let wasPlaying = false
      if (shouldSeek) {
        const didSeek = withCurrentPlayer((current) => {
          if (
            !currentUrl ||
            current.status !== 'readyToPlay' ||
            !Number.isFinite(current.currentTime)
          )
            return false
          wasPlaying = current.playing
          current.currentTime = seekTime
          if (isLive) liveHandoff?.remember(seekTime)
          return true
        })
        if (!didSeek) return
        syncLocalReactionPlaybackAfterSeek(seekTime * 1000)
        syncCaptionText(seekTime * 1000)
      }
      state$.duration.set(timeline.total * 1000)
      state$.elapsedMs.set(seekTime * 1000)
      state$.progress.set(seekTime / timeline.total)
      state$.hasEnded.set(false)
      if ('fraction' in target) state$.userInitiatedPlay.set(true)
      else if (!wasPlaying) togglePlayPause()
    },
    [
      currentUrl,
      isLive,
      liveHandoff,
      pictureInPicturePlayback,
      readSeekTimeline,
      state$,
      syncCaptionText,
      syncLocalReactionPlaybackAfterSeek,
      togglePlayPause,
      withCurrentPlayer,
    ],
  )

  const seekToPlaybackMs = useCallback((positionMs: number) => seek({ positionMs }), [seek])
  const seekToProgressFractionRef = useRef(seek)
  seekToProgressFractionRef.current = seek

  const getScrubSnapshot = useCallback(
    (): ScrubSnapshot => ({
      progress: state$.progress.peek(),
      elapsedMs: state$.elapsedMs.peek(),
      durationMs: state$.duration.peek(),
    }),
    [state$],
  )

  const clearPendingScrubSeek = useCallback(() => {
    const pending = pendingScrubSeekRef.current
    if (pending.timeout) {
      clearTimeout(pending.timeout)
      pending.timeout = null
    }
    pending.fraction = null
  }, [])

  const applyScrubSeek = useCallback((fraction: number) => {
    pendingScrubSeekRef.current.lastSeekAt = Date.now()
    pendingScrubSeekRef.current.fraction = null
    seekToProgressFractionRef.current({ fraction }, true)
  }, [])

  const scheduleScrubSeek = useCallback(
    (fraction: number) => {
      seekToProgressFractionRef.current({ fraction }, false)

      const pending = pendingScrubSeekRef.current
      pending.fraction = fraction

      const elapsed = Date.now() - pending.lastSeekAt
      const delay = SCRUB_SEEK_THROTTLE_MS - elapsed

      if (delay <= 0) {
        if (pending.timeout) {
          clearTimeout(pending.timeout)
          pending.timeout = null
        }
        applyScrubSeek(fraction)
        return
      }

      if (!pending.timeout) {
        pending.timeout = setTimeout(() => {
          pending.timeout = null
          const pendingFraction = pending.fraction
          if (pendingFraction !== null) {
            applyScrubSeek(pendingFraction)
          }
        }, delay)
      }
    },
    [applyScrubSeek],
  )

  const beginScrub = useCallback(
    (fraction: number) => {
      const timeline = readSeekTimeline()
      if (!timeline || !Number.isFinite(fraction)) return null
      scrubTimelineRef.current = timeline
      liveEdgePlaybackRef.current.cancel(true)
      isScrubbingRef.current = true
      onScrubbingChangeRef.current?.(true)
      clearPendingScrubSeek()
      applyScrubSeek(fraction)
      return getScrubSnapshot()
    },
    [applyScrubSeek, clearPendingScrubSeek, getScrubSnapshot, readSeekTimeline],
  )

  const scrubTo = useCallback(
    (fraction: number) => {
      if (!isScrubbingRef.current) return null
      scheduleScrubSeek(fraction)
      return getScrubSnapshot()
    },
    [getScrubSnapshot, scheduleScrubSeek],
  )

  const endScrub = useCallback(
    (fraction: number | null) => {
      if (!isScrubbingRef.current) return null
      clearPendingScrubSeek()
      isScrubbingRef.current = false
      onScrubbingChangeRef.current?.(false)

      if (fraction !== null) {
        applyScrubSeek(fraction)
      }
      scrubTimelineRef.current = null
      liveEdgePlaybackRef.current.resetProgress()
      return getScrubSnapshot()
    },
    [applyScrubSeek, clearPendingScrubSeek, getScrubSnapshot],
  )

  // A drag can outlive its page or native player. Cancel the queued seek
  // before it can run against a replacement source.
  useLayoutEffect(() => {
    if (!isActive || !player) return
    return () => {
      endScrub(null)
    }
  }, [endScrub, isActive, player])

  // Publish this page's clock and heatmap to the screen-level scrub bar while
  // it is the active page. Mirrors state$, so playback, scrubs, heatmap seeks
  // and completion all reach the bar without touching onProgress.
  useEffect(() => {
    if (!playbackBar$) return
    playbackBar$.assign({
      visible: !shouldSuppressPlayback,
      heatmap: reactionHeatmap,
    })
  }, [playbackBar$, reactionHeatmap, shouldSuppressPlayback])

  useEffect(() => {
    if (!playbackBar$) return
    // Native status isn't React state. Ready can arrive with an unchanged
    // total, and the first usable live head can arrive after ready.
    const publishSeekability = () => {
      playbackBar$.canSeek.set(!!readSeekTimeline())
    }
    publishSeekability()
    const subscription = player.addListener('statusChange', publishSeekability)
    const dispose = state$.duration.onChange(publishSeekability)
    return () => {
      subscription.remove()
      dispose()
      playbackBar$.scrubbing.set(false)
    }
  }, [playbackBar$, player, readSeekTimeline, state$])

  useEffect(() => {
    if (!playbackBar$) return
    const dispose = observe(() => {
      const progress = state$.progress.get()
      const elapsedMs = state$.elapsedMs.get()
      const durationMs = state$.duration.get()
      playbackBar$.assign({ progress, elapsedMs, durationMs })
    })
    return () => {
      dispose()
      playbackBar$.assign({ visible: false, canSeek: false, scrubbing: false, heatmap: null })
    }
  }, [playbackBar$, state$])

  useImperativeHandle(
    ref,
    () => ({
      choosePlaybackSpeed: (rate) => {
        watchRate.choose(rate)
        liveEdgePlayback.cancel(true)
        liveEdgePlayback.applyRate()
      },
      releaseSourceForRecorder: async () => {
        liveEdgePlayback.cancel()
        stallRecoveryGenerationRef.current += 1
        if (errorRetryRef.current.timer) {
          clearTimeout(errorRetryRef.current.timer)
          errorRetryRef.current.timer = null
        }
        pictureInPicturePlayback.cancel()
        userPausedRef.current = true
        const replacePromise = withCurrentPlayer((currentPlayer) => {
          currentPlayer.pause()
          return currentPlayer.replaceAsync(null)
        })
        if (!replacePromise) return
        state$.isPlaying.set(false)

        try {
          // Unlike a state update followed immediately by navigation, this
          // promise resolves only after Android has cleared ExoPlayer's media
          // items on the main queue. That gives the recorder the decoder and
          // media resources before its camera session mounts.
          await replacePromise
        } catch (error: unknown) {
          // A rejected replace is expected if this instance was released while
          // the native operation was in flight. Only report failures for the
          // player that is still current.
          if (withCurrentPlayer(() => true)) {
            telemetry.warn(
              'video:recorder_source_release_failed',
              error instanceof Error ? error.message : String(error),
              { videoId, isLive },
            )
          }
        }
      },
      canScrub: () => !!readSeekTimeline(),
      isScrubbing: () => isScrubbingRef.current,
      beginScrub,
      scrubTo,
      endScrub,
      seekToPlaybackMs,
    }),
    [
      beginScrub,
      endScrub,
      isLive,
      liveEdgePlayback,
      pictureInPicturePlayback,
      readSeekTimeline,
      scrubTo,
      seekToPlaybackMs,
      state$,
      videoId,
      withCurrentPlayer,
      watchRate,
    ],
  )

  if (shouldSuppressPlayback) {
    return (
      <YStack
        flex={1}
        width={SCREEN_WIDTH}
        backgroundColor={'background'}
        alignItems="center"
        justifyContent="center"
        gap={14}
      >
        <YStack
          backgroundColor={'error'}
          paddingHorizontal={16}
          paddingVertical={8}
          borderRadius={16}
        >
          <Text color={'color'} fontWeight="900" fontSize={13}>
            PROCESSING
          </Text>
        </YStack>
        <Text color={'color'} fontSize={22} fontWeight="900">
          Your video is processing
        </Text>
        <Text color={'placeholderColor'} fontSize={14}>
          Your video will appear here when it is ready.
        </Text>
      </YStack>
    )
  }

  return (
    <YStack flex={1} width={SCREEN_WIDTH} backgroundColor={'background'}>
      {currentUrl && player ? (
        <VideoView
          ref={videoViewRef}
          player={player}
          style={{ flex: 1 }}
          contentFit="cover"
          nativeControls={false}
          fullscreenOptions={{ enable: false }}
          allowsPictureInPicture
          startsPictureInPictureAutomatically={isPlaying || isHoldingLiveEdge}
          onPictureInPictureStart={handlePictureInPictureStart}
          onPictureInPictureStop={handlePictureInPictureStop}
        />
      ) : (
        <YStack flex={1} alignItems="center" justifyContent="center">
          <Spinner size="large" color={'primary'} />
        </YStack>
      )}

      <Pressable
        onPress={togglePlayPause}
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          zIndex: 1,
        }}
      />

      <LoadingOverlay
        state$={state$}
        isHoldingLiveEdge={isHoldingLiveEdge}
        currentUrl={currentUrl}
        isProcessing={liveLabel === 'PROCESSING'}
      />

      <PlaybackErrorOverlay
        state$={state$}
        onRetry={retryPlayback}
        isProcessing={liveLabel === 'PROCESSING'}
      />

      <ReactionPresenceLayer
        state$={state$}
        liveViewers={viewers}
        onReactionExpired={handleReactionExpired}
      />

      <FloatingReactionsLayer
        activeReactions$={state$.activeReactions}
        {...getFloatingReactionsAnchor({
          bottomInset: insets.bottom,
          bottomOffset: heatmapOffset,
        })}
      />

      <PlayPauseIndicator state$={state$} isHoldingLiveEdge={isHoldingLiveEdge} />

      <LinearGradient
        colors={OVERLAY_COLORS.gradientBottom}
        style={{
          position: 'absolute',
          bottom: 0,
          left: 0,
          right: 0,
          height: 180,
          zIndex: 2,
        }}
        pointerEvents="none"
      />

      {isLive ? (
        <YStack
          position="absolute"
          bottom={160 + insets.bottom}
          left={0}
          right={0}
          alignItems="center"
          zIndex={3}
          pointerEvents="none"
        >
          <YStack
            backgroundColor={'error'}
            paddingHorizontal={14}
            paddingVertical={7}
            borderRadius={16}
          >
            <Text color={'color'} fontSize={12} fontWeight="900">
              {liveLabel}
            </Text>
          </YStack>
        </YStack>
      ) : null}

      <CaptionOverlay
        state$={state$}
        bottomOffset={
          (isLive ? 48 : 0) + heatmapOffset + (showRespondNudge ? RESPOND_NUDGE_HEIGHT + 8 : 0)
        }
      />

      <PausedReportButton
        state$={state$}
        isHoldingLiveEdge={isHoldingLiveEdge}
        bottomOffset={heatmapOffset}
      />

      <RightSideControls
        state$={state$}
        isPaid={isPaid}
        recentEmojis={recentEmojis ?? []}
        isMuted={isMuted}
        onEmojiSelect={handleEmojiSelect}
        onToggleMute={toggleMute}
        bottomOffset={heatmapOffset}
      />

      <ReportOverlayGate
        state$={state$}
        bondfireId={bondfireId}
        bondfireVideoId={bondfireVideoId}
        videoOwnerId={videoOwnerId}
      />

      {onRespond && isActive ? (
        <RespondCTAOverlay
          state$={state$}
          isHoldingLiveEdge={isHoldingLiveEdge}
          advancesOnEnd={!!nextCreatorName}
          onRespond={onRespond}
        />
      ) : null}

      {onRespond && showRespondNudge ? (
        <RespondNudgeCard
          nextCreatorName={nextCreatorName}
          onRespond={onRespond}
          bottomOffset={heatmapOffset}
        />
      ) : null}
    </YStack>
  )
}
