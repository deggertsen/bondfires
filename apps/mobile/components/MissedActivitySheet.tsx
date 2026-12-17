import {
  appActions,
  appSessionStore$,
  appStore$,
  canConsiderMissedDigest,
  getPushPermissionState,
  MISSED_DIGEST_SUMMARY_TIMEOUT_MS,
  type MissedDigestKind,
  type MissedDigestMode,
  type MissedDigestSummary,
  missedDigestCopy,
  missedDigestGroups,
  missedDigestMode,
  missedDigestSinceMs,
  onReturnToApp,
  requestPushFromNudge,
  requestPushPermission,
  settlePushSettingsReturn,
  telemetry,
} from '@bondfires/app'
import { Button, Text } from '@bondfires/ui'
import { BellOff, Flame, MessageCircle, UserPlus, Video } from '@bondfires/ui/icons'
import { useConvex } from 'convex/react'
import * as Device from 'expo-device'
import { useEffect, useRef, useState } from 'react'
import { Linking, Platform } from 'react-native'
import { Sheet, XStack, YStack } from 'tamagui'
import { api } from '../../../convex/_generated/api'

/** What to tap once the app's page in system Settings opens (same as the primer). */
const SETTINGS_STEPS =
  Platform.OS === 'ios'
    ? 'Tap Notifications, then turn on Allow Notifications.'
    : 'Tap Notifications, then turn them on.'

const GROUP_ICONS: Record<MissedDigestKind, typeof Flame> = {
  response: MessageCircle,
  live: Video,
  new: Flame,
  membership: UserPlus,
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

interface MissedActivitySheetProps {
  /** Set true when the moment is right (no other global surface in the way). */
  trigger: boolean
  /**
   * Called once the sheet has decided: it opened, or it has nothing to show.
   * The feed holds the push primer back until then, so the two never stack.
   */
  onResolved: () => void
}

interface DigestView {
  summary: MissedDigestSummary
  mode: MissedDigestMode
}

/**
 * "What you missed" sheet for pushes that reached none of this user's devices
 * (no registered token, or every provider send failed). Counts come from the
 * server's `missedPushLog`; the sheet is a pointer to the feed, not an inbox.
 *
 * Self-gating: renders nothing unless this is a physical device, the user has
 * not opted out in-app (an OS revocation does not count), and neither this
 * sheet nor the push primer has shown this app session. When it opens it also
 * takes the primer's slot for the session, and when notifications are off it
 * does the primer's job: Open Settings, or the OS dialog when it can still ask.
 *
 * Closing it settles: the next session counts only misses newer than these.
 */
export function MissedActivitySheet({ trigger, onResolved }: MissedActivitySheetProps) {
  const convex = useConvex()
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<DigestView | null>(null)
  // Guards against the sheet's close callback recording a second dismissal
  // after the user already answered with a button.
  const answeredRef = useRef(false)
  const onResolvedRef = useRef(onResolved)
  onResolvedRef.current = onResolved

  useEffect(() => {
    if (!trigger) {
      // A gate or route can change after the sheet has opened. Suppression is
      // not a dismissal: nothing is settled, and the misses come back next session.
      answeredRef.current = true
      setOpen(false)
      return
    }
    const resolve = () => onResolvedRef.current()

    const digest = appActions.getMissedDigestState()
    const eligible = canConsiderMissedDigest({
      isPhysicalDevice: Device.isDevice,
      notificationsEnabled: appStore$.preferences.notificationsEnabled.peek(),
      osRevoked: appStore$.pushPrimer.osRevoked.peek() ?? false,
      digest,
      primerLastShownAt: appStore$.pushPrimer.lastShownAt.peek() ?? null,
      sessionStartedAt: appSessionStore$.startedAt.peek(),
    })
    if (!eligible) {
      resolve()
      return
    }

    // Claim before any await so a remount in the same moment sees it was shown.
    const release = appActions.claimMissedDigest()
    const sinceMs = missedDigestSinceMs(digest.settledThrough, Date.now())

    let settled = false
    Promise.all([
      withTimeout(
        convex.query(api.missedPush.summarize, { sinceMs }),
        MISSED_DIGEST_SUMMARY_TIMEOUT_MS,
      ),
      getPushPermissionState(),
    ])
      .then(([summary, permission]) => {
        if (settled) return
        settled = true
        if (!summary || summary.total === 0 || !permission) {
          release()
          resolve()
          return
        }
        const mode = missedDigestMode(permission)
        // One push sheet per session: the primer stays down after this.
        appActions.claimPushPrimer()
        answeredRef.current = false
        setView({ summary, mode })
        setOpen(true)
        resolve()
        telemetry.breadcrumb('push:digest:shown', {
          total: summary.total,
          mode,
          ...summary.counts,
        })
      })
      .catch((e) => {
        if (settled) return
        settled = true
        release()
        resolve()
        telemetry.warn('push:digest', 'Missed-push summary unavailable', { error: String(e) })
      })

    return () => {
      if (settled) return
      settled = true
      release()
    }
  }, [trigger, convex])

  const settle = () => {
    const newestAt = view?.summary.newestAt
    if (newestAt != null) appActions.settleMissedDigest(newestAt)
  }

  const handleOpenSettings = async () => {
    telemetry.breadcrumb('push:digest:openedSettings')
    const cancel = onReturnToApp(() => {
      void getPushPermissionState().then((permission) => {
        const granted = permission?.granted ?? false
        telemetry.breadcrumb('push:digest:returnFromSettings', { granted })
        settlePushSettingsReturn(granted, {
          recordAccepted: appActions.recordPushPrimerAccepted,
          recordDeclined: appActions.recordPushPrimerDeclined,
        })
      })
    })
    try {
      await Linking.openSettings()
    } catch (e) {
      cancel()
      telemetry.warn('push:digest', 'Opening system settings from digest failed', {
        error: String(e),
      })
    }
  }

  const handleRequest = async () => {
    telemetry.breadcrumb('push:digest:requested')
    try {
      const granted = await requestPushFromNudge(
        requestPushPermission,
        appActions.recordPushPrimerAccepted,
      )
      telemetry.breadcrumb('push:digest:result', { granted })
    } catch (e) {
      telemetry.warn('push:digest', 'Permission request from digest failed', { error: String(e) })
    }
  }

  const handlePrimary = () => {
    answeredRef.current = true
    setOpen(false)
    settle()
    if (view?.mode === 'settings') {
      void handleOpenSettings()
      return
    }
    if (view?.mode === 'request') {
      void handleRequest()
      return
    }
    telemetry.breadcrumb('push:digest:dismissed', { action: 'ack' })
  }

  const handleDismiss = () => {
    if (answeredRef.current) return
    answeredRef.current = true
    setOpen(false)
    settle()
    // In settings/request mode the digest stood in for the primer, so a
    // dismissal is the primer's decline too.
    if (view && view.mode !== 'ack') appActions.recordPushPrimerDeclined()
    telemetry.breadcrumb('push:digest:dismissed', { action: 'notNow', mode: view?.mode })
  }

  if (!view) return null

  const copy = missedDigestCopy(view.summary.total, view.mode)
  const groups = missedDigestGroups(view.summary.counts)

  return (
    <Sheet
      modal
      open={open && trigger}
      onOpenChange={(isOpen: boolean) => {
        if (!isOpen && open && trigger) {
          handleDismiss()
        }
      }}
      snapPointsMode="fit"
      dismissOnSnapToBottom
    >
      <Sheet.Overlay
        backgroundColor="rgba(0,0,0,0.45)"
        transition="quick"
        opacity={{ default: 1, enter: 0, exit: 0 }}
      />
      <Sheet.Container
        padding={24}
        gap={16}
        alignItems="center"
        borderTopLeftRadius={9}
        borderTopRightRadius={9}
        overflow="hidden"
      >
        <Sheet.Background
          backgroundColor={'background'}
          borderTopLeftRadius={9}
          borderTopRightRadius={9}
        />
        <YStack
          width={56}
          height={56}
          borderRadius={28}
          backgroundColor={'primary'}
          alignItems="center"
          justifyContent="center"
        >
          {view.mode === 'settings' ? (
            <BellOff size={28} color="white" />
          ) : (
            <Flame size={28} color="white" />
          )}
        </YStack>

        <YStack gap={8} width="100%" alignItems="center">
          <Text fontSize={20} fontWeight="700" textAlign="center">
            {copy.title}
          </Text>
          <Text fontSize={15} color={'placeholderColor'} textAlign="center" lineHeight="22px">
            {copy.body}
          </Text>
        </YStack>

        <YStack
          width="100%"
          borderWidth={1}
          borderColor={'borderColor'}
          borderRadius={12}
          overflow="hidden"
        >
          {groups.map((group, index) => {
            const Icon = GROUP_ICONS[group.kind]
            return (
              <XStack
                key={group.kind}
                height={52}
                paddingHorizontal={14}
                gap={12}
                alignItems="center"
                borderTopWidth={index === 0 ? 0 : 1}
                borderColor={'borderColor'}
                accessible
                accessibilityLabel={`${group.label}: ${group.count}`}
              >
                <YStack
                  width={32}
                  height={32}
                  borderRadius={16}
                  backgroundColor={'orange3'}
                  alignItems="center"
                  justifyContent="center"
                >
                  <Icon size={17} color="secondary" />
                </YStack>
                <Text flex={1} fontSize={15}>
                  {group.label}
                </Text>
                <Text fontSize={17} fontWeight="700" fontVariant={['tabular-nums']}>
                  {group.count}
                </Text>
              </XStack>
            )
          })}
        </YStack>

        {view.mode === 'settings' && (
          <Text fontSize={14} fontWeight="600" textAlign="center">
            {SETTINGS_STEPS}
          </Text>
        )}

        <YStack gap={10} width="100%" marginTop={8}>
          <Button variant="primary" size="lg" onPress={handlePrimary}>
            <Text color={'color'} fontWeight="700">
              {copy.primary}
            </Text>
          </Button>
          {copy.showNotNow && (
            <Button variant="outline" size="lg" onPress={handleDismiss}>
              <Text color={'color'}>Not now</Text>
            </Button>
          )}
        </YStack>
      </Sheet.Container>
    </Sheet>
  )
}
