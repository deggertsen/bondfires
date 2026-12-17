import Constants from 'expo-constants'
import * as Device from 'expo-device'
import * as Notifications from 'expo-notifications'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, type AppStateStatus, Platform } from 'react-native'
import { telemetry } from '../services/telemetry'

const ANDROID_DEFAULT_CHANNEL_ID = 'bondfires-default'
const ANDROID_NOTIFICATION_LIGHT_COLOR = '#FF6B35'

/**
 * Android notification channels — 1:1 with in-app notification preference
 * categories. Each channel lets the user control sound, importance, and
 * visibility per category from Android system settings.
 *
 * Importance levels (set at creation; user can override in system settings):
 * - high:    heads-up notification + sound
 * - default: shows in shade + sound
 * - low:     shows in shade, no sound
 *
 * Once a channel is created, its importance can't be changed programmatically.
 * Only the user can change it via system settings. To "reset" a channel
 * (e.g. after the user disabled it in OS settings then re-enabled in-app),
 * we delete and recreate it.
 */
interface AndroidChannelDef {
  channelId: string
  name: string
  description: string
  importance: Notifications.AndroidImportance
}

type NotificationCategoryKey =
  | 'recordingActivity'
  | 'responses'
  | 'hearth'
  | 'invitesAndMembership'
  | 'reminders'

type NotificationPreferenceUpdates = Partial<Record<NotificationCategoryKey, boolean>> & {
  digestWindowHour?: number
}

interface NotificationPreferences {
  recordingActivity: boolean
  responses: boolean
  reminders: boolean
  invitesAndMembership: boolean
  hearth: boolean
  digestWindowHour: number
}

const ANDROID_CATEGORY_CHANNELS: AndroidChannelDef[] = [
  {
    channelId: 'bondfires-recording',
    name: 'Camp activity',
    description: 'New Bondfires and live streams in your camps',
    importance: Notifications.AndroidImportance.DEFAULT,
  },
  {
    channelId: 'bondfires-responses',
    name: 'Responses',
    description: "Responses to Bondfires you've participated in",
    importance: Notifications.AndroidImportance.HIGH,
  },
  {
    channelId: 'bondfires-hearth',
    name: 'Hearths',
    description: 'Your private Bondfires and who joins them',
    importance: Notifications.AndroidImportance.HIGH,
  },
  {
    channelId: 'bondfires-membership',
    name: 'Invites & membership',
    description: 'Shared Bondfires, access requests, approvals',
    importance: Notifications.AndroidImportance.DEFAULT,
  },
  {
    channelId: 'bondfires-reminders',
    name: 'Reminders',
    description: 'Daily digest of videos waiting for you',
    importance: Notifications.AndroidImportance.LOW,
  },
]

const CATEGORY_KEY_TO_CHANNEL: Record<NotificationCategoryKey, string> = {
  recordingActivity: 'bondfires-recording',
  responses: 'bondfires-responses',
  hearth: 'bondfires-hearth',
  invitesAndMembership: 'bondfires-membership',
  reminders: 'bondfires-reminders',
}

async function ensureAndroidNotificationChannel() {
  if (Platform.OS !== 'android') return

  // Legacy default channel — kept as fallback for pushes without a category
  // (e.g. test sends) and for old-client compatibility during rollout.
  await Notifications.setNotificationChannelAsync(ANDROID_DEFAULT_CHANNEL_ID, {
    name: 'Bondfires',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: ANDROID_NOTIFICATION_LIGHT_COLOR,
  })

  // Category channels — 1:1 with in-app preference categories
  for (const channel of ANDROID_CATEGORY_CHANNELS) {
    await Notifications.setNotificationChannelAsync(channel.channelId, {
      name: channel.name,
      description: channel.description,
      importance: channel.importance,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: ANDROID_NOTIFICATION_LIGHT_COLOR,
    })
  }
}

/** Delete and recreate a channel to reset its enabled state and defaults.
 * Used when the user re-enables a category in-app after disabling it in
 * Android system settings. */
async function resetAndroidChannel(channelId: string) {
  if (Platform.OS !== 'android') return

  const def = ANDROID_CATEGORY_CHANNELS.find((c) => c.channelId === channelId)
  if (!def) return

  try {
    await Notifications.deleteNotificationChannelAsync(channelId)
    await Notifications.setNotificationChannelAsync(def.channelId, {
      name: def.name,
      description: def.description,
      importance: def.importance,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: ANDROID_NOTIFICATION_LIGHT_COLOR,
    })
    telemetry.breadcrumb('push:channel:reset', { channelId })
  } catch (e) {
    telemetry.warn('push:channel:reset', 'Failed to reset Android channel', {
      channelId,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

// Configure how notifications are handled when app is in foreground
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
})

interface TokenRegistrationParams {
  token: string
  tokenType: string
  platform: string
  deviceId: string
  // IANA timezone (e.g. 'America/Denver') for local-time digest delivery
  timezone?: string
}

function getDeviceTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? undefined
  } catch {
    return undefined
  }
}

interface TokenUnregistrationParams {
  token: string
}

export interface UsePushNotificationsOptions {
  // Whether backend token registration is allowed. This should be false before auth resolves.
  isAuthenticated?: boolean
  // Convex mutation to register device token. Returns the token ID on
  // success, or null when the server auth session hasn't resolved yet.
  registerTokenMutation?: (params: TokenRegistrationParams) => Promise<unknown>
  // Convex mutation to unregister device token
  unregisterTokenMutation?: (params: TokenUnregistrationParams) => Promise<void>
  // Convex mutation to update notification preferences (for Android channel sync)
  updatePreferencesMutation?: (params: NotificationPreferenceUpdates) => Promise<void>
  // Convex query to get current notification preferences (for Android channel sync)
  getPreferencesQuery?: () => NotificationPreferences | null | undefined
  // Called when a notification is received while app is in foreground
  onNotificationReceived?: (notification: Notifications.Notification) => void
  // Called when user taps on a notification
  onNotificationResponse?: (response: Notifications.NotificationResponse) => void
  // Called when OS push permission has been revoked since last active
  onPermissionRevoked?: () => void
  // Called when OS push permission is detected as granted again (foreground
  // re-check or mount-time check). Lets the owner sync app state, e.g. after
  // a revocation that turned notifications off in-app.
  onPermissionRestored?: () => void
}

export interface UsePushNotificationsResult {
  expoPushToken: string | null
  isRegistered: boolean
  error: string | null
  /**
   * Fires the OS permission dialog if needed, then registers the token.
   * iOS only ever shows this dialog once — call it solely from explicit
   * user intent (the push pre-prompt or the settings toggle), never
   * automatically at sign-in or app start.
   */
  requestPermissions: () => Promise<boolean>
  /**
   * Registers the device token only when OS permission is already
   * granted. Never prompts — safe to call at sign-in / app start.
   */
  registerIfGranted: () => Promise<boolean>
  unregister: () => Promise<void>
  /**
   * Syncs in-app notification preferences with Android channel enabled states.
   * Call on app foreground. Reads each category channel's importance — if the
   * user disabled it in Android settings (importance === NONE), updates the
   * in-app preference to false. Returns the set of categories that changed.
   * Android only; no-op on iOS.
   */
  syncAndroidChannelPrefs: () => Promise<NotificationPreferenceUpdates>
  /**
   * Resets an Android notification channel for a category that was disabled at
   * the OS level. Deletes and recreates the channel so it's enabled again with
   * our default importance. Call this when the in-app toggle goes off → on AND
   * the corresponding Android channel is OS-disabled. Android only; no-op on iOS.
   */
  resetChannelForCategory: (categoryKey: string) => Promise<void>
}

export function usePushNotifications(
  options: UsePushNotificationsOptions = {},
): UsePushNotificationsResult {
  const {
    isAuthenticated = true,
    registerTokenMutation,
    unregisterTokenMutation,
    updatePreferencesMutation,
    getPreferencesQuery,
    onNotificationReceived,
    onNotificationResponse,
    onPermissionRevoked,
    onPermissionRestored,
  } = options

  const [expoPushToken, setExpoPushToken] = useState<string | null>(null)
  const [isRegistered, setIsRegistered] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const notificationListener = useRef<Notifications.EventSubscription | null>(null)
  const responseListener = useRef<Notifications.EventSubscription | null>(null)
  const appStateRef = useRef(AppState.currentState)
  const isAuthenticatedRef = useRef(isAuthenticated)
  isAuthenticatedRef.current = isAuthenticated
  const expoPushTokenRef = useRef(expoPushToken)
  expoPushTokenRef.current = expoPushToken
  const onNotificationReceivedRef = useRef(onNotificationReceived)
  onNotificationReceivedRef.current = onNotificationReceived
  const onNotificationResponseRef = useRef(onNotificationResponse)
  onNotificationResponseRef.current = onNotificationResponse
  const onPermissionRevokedRef = useRef(onPermissionRevoked)
  onPermissionRevokedRef.current = onPermissionRevoked
  const onPermissionRestoredRef = useRef(onPermissionRestored)
  onPermissionRestoredRef.current = onPermissionRestored
  const lastHandledNotificationResponseIdRef = useRef<string | null>(null)

  const dispatchNotificationResponse = useCallback(
    (response: Notifications.NotificationResponse) => {
      const callback = onNotificationResponseRef.current
      if (!callback) return

      const responseId = response.notification.request.identifier
      if (lastHandledNotificationResponseIdRef.current === responseId) return
      lastHandledNotificationResponseIdRef.current = responseId

      try {
        callback(response)
      } finally {
        // Native state retains the last response until it is explicitly
        // cleared. Clearing it prevents a handled tap from being replayed on
        // the next ordinary app launch.
        try {
          Notifications.clearLastNotificationResponse()
        } catch (e) {
          telemetry.warn('push:response:clear', 'Failed to clear notification response', {
            error: String(e),
          })
        }
      }
    },
    [],
  )

  // Debounce: prevent rapid re-registration from multiple lifecycle paths
  // (mount, foreground, sign-in observer, notificationsEnabled observer).
  // All of these can fire in quick succession during sign-in, causing
  // redundant mutation calls. The minimum interval between attempts ensures
  // only one registration per ~30s window actually hits the backend.
  const lastRegisterAttemptRef = useRef(0)
  const lastRegisteredTokenRef = useRef<string | null>(null)
  const MIN_REGISTER_INTERVAL_MS = 30_000

  const setStoredExpoPushToken = useCallback((token: string | null) => {
    expoPushTokenRef.current = token
    setExpoPushToken(token)
  }, [])

  // Register token with backend
  const registerWithBackend = useCallback(
    async (token: string, tokenType: 'apns' | 'fcm') => {
      if (!registerTokenMutation) {
        telemetry.breadcrumb('push:register:skip', {
          reason: 'no_mutation_fn',
        })
        return
      }

      // Backend registration requires an authenticated Convex session. If the
      // app is pre-login, the _layout auth observer will retry after sign-in.
      if (!isAuthenticatedRef.current) {
        telemetry.breadcrumb('push:register:skip', {
          reason: 'not_authenticated',
        })
        return
      }

      // Debounce: skip if we already registered this exact token recently.
      // Multiple lifecycle paths (mount, foreground, sign-in, pref observer)
      // can all fire within seconds of each other during sign-in.
      const now = Date.now()
      if (
        lastRegisteredTokenRef.current === token &&
        now - lastRegisterAttemptRef.current < MIN_REGISTER_INTERVAL_MS
      ) {
        telemetry.breadcrumb('push:register:debounced', {
          tokenPrefix: token.slice(0, 16),
          msSinceLast: now - lastRegisterAttemptRef.current,
        })
        return
      }
      lastRegisterAttemptRef.current = now
      lastRegisteredTokenRef.current = token

      try {
        telemetry.breadcrumb('push:register:attempt', {
          tokenPrefix: token.slice(0, 16),
          tokenType,
          platform: Platform.OS,
          deviceId: Constants.deviceId ?? 'unknown',
        })
        const result = await registerTokenMutation({
          token,
          tokenType,
          platform: Platform.OS,
          deviceId: Constants.deviceId ?? 'unknown',
          timezone: getDeviceTimezone(),
        })
        // Server returns null when the auth session hasn't resolved yet.
        // This is expected during the sign-in auth race — treat as a no-op
        // and let the next lifecycle event retry.
        if (result === null) {
          telemetry.breadcrumb('push:register:skip', {
            reason: 'server_auth_not_resolved',
          })
          return
        }
        setIsRegistered(true)
        setError(null)
        telemetry.breadcrumb('push:register:success', {
          tokenPrefix: token.slice(0, 16),
          tokenType,
        })
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        // Auth can still race with session establishment. Treat those failures
        // as retryable instead of surfacing them at all.
        if (message.includes('Not authenticated') || message.includes('Unauthorized')) {
          telemetry.breadcrumb('push:register:skip', {
            reason: 'auth_race',
            error: message,
          })
          return
        }
        // Backend token registration is background infrastructure that auto-
        // retries (sign-in, app foreground, app-state change). Its failures are
        // never user-actionable — most commonly a transient network blip or the
        // sign-out/sign-in auth gap whose error message slips past the filter
        // above. Log as a warn (telemetry.error fires a user toast; warn does
        // not) so we keep the breadcrumb without spamming a stream of toasts.
        telemetry.warn('push:register', 'Failed to register token with backend', {
          error: message,
          tokenPrefix: token.slice(0, 16),
          tokenType,
        })
      }
    },
    [registerTokenMutation],
  )

  // Native device push token (APNs on iOS, FCM on Android).
  const getNativePushToken = useCallback(async (): Promise<{
    token: string
    tokenType: 'apns' | 'fcm'
  } | null> => {
    try {
      telemetry.breadcrumb('push:token:attempt', { mode: 'native' })
      const tokenData = await Notifications.getDevicePushTokenAsync()
      const rawType = String(tokenData.type).toLowerCase()
      const tokenType: 'apns' | 'fcm' =
        rawType === 'ios' || rawType === 'apns'
          ? 'apns'
          : rawType === 'android' || rawType === 'fcm'
            ? 'fcm'
            : Platform.OS === 'ios'
              ? 'apns'
              : 'fcm'
      const token = typeof tokenData.data === 'string' ? tokenData.data : String(tokenData.data)
      telemetry.breadcrumb('push:token:success', {
        tokenPrefix: token.slice(0, 16),
        tokenType,
      })
      return { token, tokenType }
    } catch (e) {
      // Handle Firebase auth errors gracefully (common in dev builds)
      const errorMessage = e instanceof Error ? e.message : String(e)
      if (errorMessage.includes('FIS_AUTH_ERROR')) {
        telemetry.warn(
          'push:firebase',
          'Push notifications unavailable: Firebase auth error in dev build',
        )
        return null
      }
      // Emulators and devices without Google Play Services can't get push tokens
      if (errorMessage.includes('MISSING_INSTANCEID_SERVICE')) {
        telemetry.breadcrumb('push:token:skip', {
          reason: 'missing_instanceid_service',
        })
        return null
      }
      telemetry.error('push:token', 'Unexpected error getting native push token', {
        error: errorMessage,
      })
      throw e
    }
  }, [])

  // Request notification permissions
  const requestPermissions = useCallback(async (): Promise<boolean> => {
    if (!isAuthenticatedRef.current) {
      telemetry.breadcrumb('push:permissions:skip', { reason: 'not_authenticated' })
      return false
    }

    if (!Device.isDevice) {
      telemetry.breadcrumb('push:permissions:skip', { reason: 'not_physical_device' })
      setError('Push notifications only work on physical devices')
      return false
    }

    try {
      const { status: existingStatus } = await Notifications.getPermissionsAsync()
      let finalStatus = existingStatus
      telemetry.breadcrumb('push:permissions:check', { existingStatus })

      if (existingStatus !== 'granted') {
        const { status } = await Notifications.requestPermissionsAsync()
        finalStatus = status
        telemetry.breadcrumb('push:permissions:request', { requestedStatus: status })
      }

      if (finalStatus !== 'granted') {
        telemetry.breadcrumb('push:permissions:denied', { finalStatus })
        setError('Push notification permissions denied')
        return false
      }

      telemetry.breadcrumb('push:permissions:granted')
      await ensureAndroidNotificationChannel()

      // Get native push token (APNs / FCM)
      const native = await getNativePushToken()
      if (native) {
        setStoredExpoPushToken(native.token)
        await registerWithBackend(native.token, native.tokenType)
      } else {
        telemetry.breadcrumb('push:permissions:skip', { reason: 'no_token_after_grant' })
        setError('Failed to get push notification token')
        return false
      }

      setError(null)
      return true
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e)
      // Emulators and non-Google Play Services devices — not actionable
      if (errorMessage.includes('MISSING_INSTANCEID_SERVICE')) {
        telemetry.breadcrumb('push:permissions:skip', {
          reason: 'missing_instanceid_service',
          error: errorMessage,
        })
        return false
      }
      telemetry.error('push:permissions', 'Error requesting push notification permissions', {
        error: String(e),
      })
      setError('Failed to set up push notifications')
      return false
    }
  }, [getNativePushToken, registerWithBackend, setStoredExpoPushToken])

  // Register the token only if OS permission is already granted — never prompts.
  const registerIfGranted = useCallback(async (): Promise<boolean> => {
    if (!isAuthenticatedRef.current) {
      telemetry.breadcrumb('push:registerIfGranted:skip', { reason: 'not_authenticated' })
      return false
    }
    if (!Device.isDevice) {
      telemetry.breadcrumb('push:registerIfGranted:skip', { reason: 'not_physical_device' })
      return false
    }

    try {
      const { status } = await Notifications.getPermissionsAsync()
      if (status !== 'granted') {
        telemetry.breadcrumb('push:registerIfGranted:skip', {
          reason: 'permission_not_granted',
          status,
        })
        return false
      }

      await ensureAndroidNotificationChannel()

      const native = await getNativePushToken()
      if (!native) {
        telemetry.breadcrumb('push:registerIfGranted:skip', { reason: 'no_token' })
        return false
      }

      setStoredExpoPushToken(native.token)
      await registerWithBackend(native.token, native.tokenType)
      telemetry.breadcrumb('push:registerIfGranted:success', {
        tokenPrefix: native.token.slice(0, 16),
        tokenType: native.tokenType,
      })
      return true
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e)
      telemetry.warn('push:registerIfGranted', 'Unexpected error during silent registration', {
        error: errorMessage,
      })
      return false
    }
  }, [getNativePushToken, registerWithBackend, setStoredExpoPushToken])

  // Unregister from push notifications
  const unregister = useCallback(async () => {
    try {
      const token = expoPushTokenRef.current
      if (token && unregisterTokenMutation) {
        await unregisterTokenMutation({ token })
      }
      setStoredExpoPushToken(null)
      setIsRegistered(false)
    } catch (e) {
      telemetry.error('push:unregister', 'Error unregistering push notifications', {
        error: String(e),
      })
    }
  }, [setStoredExpoPushToken, unregisterTokenMutation])

  const handlePermissionRevoked = useCallback(async () => {
    const token = expoPushTokenRef.current
    setStoredExpoPushToken(null)
    setIsRegistered(false)

    if (token && unregisterTokenMutation) {
      try {
        await unregisterTokenMutation({ token })
      } catch (e) {
        telemetry.warn('push:unregister', 'Failed to unregister revoked push token', {
          error: String(e),
        })
      }
    }

    onPermissionRevokedRef.current?.()
  }, [setStoredExpoPushToken, unregisterTokenMutation])

  // Use one response pipeline for both cold starts and taps received while the
  // app is running. Subscribe before reading native state so a response that
  // arrives during setup is observed by at least one path; identifier-based
  // deduplication prevents both paths from dispatching it twice.
  useEffect(() => {
    notificationListener.current = Notifications.addNotificationReceivedListener((notification) => {
      onNotificationReceivedRef.current?.(notification)
    })

    responseListener.current = Notifications.addNotificationResponseReceivedListener((response) => {
      dispatchNotificationResponse(response)
    })

    try {
      const initialResponse = Notifications.getLastNotificationResponse()
      if (initialResponse) dispatchNotificationResponse(initialResponse)
    } catch (e) {
      telemetry.warn('push:response:initial', 'Failed to read initial notification response', {
        error: String(e),
      })
    }

    return () => {
      notificationListener.current?.remove()
      responseListener.current?.remove()
    }
  }, [dispatchNotificationResponse])

  // Handle app state changes (refresh token on foreground, sync OS permission).
  useEffect(() => {
    const handleAppStateChange = async (nextAppState: AppStateStatus) => {
      const cameToForeground =
        appStateRef.current?.match(/inactive|background/) && nextAppState === 'active'
      appStateRef.current = nextAppState

      if (cameToForeground) {
        if (!isAuthenticatedRef.current) {
          telemetry.breadcrumb('push:foreground:skip', { reason: 'not_authenticated' })
          return
        }

        // App came to foreground - verify token is still valid
        try {
          const { status } = await Notifications.getPermissionsAsync()
          if (status !== 'granted') {
            // OS permission was revoked (e.g. via system settings) since last
            // foreground. Clear the local token so we don't keep sending to a
            // dead endpoint.
            telemetry.breadcrumb('push:foreground:permission_revoked', { status })
            await handlePermissionRevoked()
            return
          }

          // Granted again — let the owner heal any revocation-driven app state
          // (self-guarded in the callback when no revocation is on record).
          onPermissionRestoredRef.current?.()

          await ensureAndroidNotificationChannel()

          const native = await getNativePushToken()
          if (native && native.token !== expoPushTokenRef.current) {
            telemetry.breadcrumb('push:foreground:token_changed', {
              oldPrefix: expoPushTokenRef.current?.slice(0, 16),
              newPrefix: native.token.slice(0, 16),
              tokenType: native.tokenType,
            })
            setStoredExpoPushToken(native.token)
            await registerWithBackend(native.token, native.tokenType)
          } else if (!native) {
            telemetry.breadcrumb('push:foreground:skip', { reason: 'no_token' })
          }
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e)
          telemetry.warn('push:foreground', 'Error during foreground token refresh', {
            error: errorMessage,
          })
        }
      }
    }

    const appStateSubscription = AppState.addEventListener('change', handleAppStateChange)

    return () => {
      appStateSubscription.remove()
    }
  }, [getNativePushToken, handlePermissionRevoked, registerWithBackend, setStoredExpoPushToken])

  // Ensure the Android notification channel exists on every mount.
  // Channel creation is idempotent — safe to call even if it already exists.
  // This is critical: the backend always sends pushes with channelId
  // 'bondfires-default'. If the channel doesn't exist on the device, Android
  // silently drops the notification with no error or log. The channel was
  // previously only created inside requestPermissions(), which meant users
  // who registered via registerIfGranted() (sign-in, app-state change) or
  // the mount-time check below never got the channel and silently lost all
  // push notifications.
  useEffect(() => {
    ensureAndroidNotificationChannel().catch(() => {
      // setNotificationChannelAsync is best-effort; failures are non-fatal
      // and typically only occur in emulators.
    })
  }, [])

  // Check initial permission status on mount, but never prompt pre-login.
  useEffect(() => {
    const checkInitialStatus = async () => {
      if (!Device.isDevice) {
        telemetry.breadcrumb('push:mount:skip', { reason: 'not_physical_device' })
        return
      }
      if (!isAuthenticatedRef.current) {
        telemetry.breadcrumb('push:mount:skip', { reason: 'not_authenticated' })
        return
      }

      const { status } = await Notifications.getPermissionsAsync()
      telemetry.breadcrumb('push:mount:check', { permissionStatus: status })
      if (status === 'granted') {
        // Heal revocation-driven app state on cold start too (self-guarded).
        onPermissionRestoredRef.current?.()

        // Already have permission, get token
        try {
          await ensureAndroidNotificationChannel()

          const native = await getNativePushToken()
          if (native) {
            setStoredExpoPushToken(native.token)
            await registerWithBackend(native.token, native.tokenType)
          } else {
            telemetry.breadcrumb('push:mount:skip', { reason: 'no_token' })
          }
        } catch (e) {
          const errorMessage = e instanceof Error ? e.message : String(e)
          telemetry.warn('push:mount', 'Error during mount-time registration', {
            error: errorMessage,
          })
        }
      } else {
        telemetry.breadcrumb('push:mount:skip', { reason: 'permission_not_granted', status })
      }
    }

    checkInitialStatus()
  }, [getNativePushToken, registerWithBackend, setStoredExpoPushToken])

  // Sync Android channel state → in-app preferences. Reads each channel's
  // importance — if the user disabled it in Android settings (importance ===
  // NONE), updates the in-app preference to false. Returns categories that changed.
  const syncAndroidChannelPrefs = useCallback(async (): Promise<NotificationPreferenceUpdates> => {
    if (Platform.OS !== 'android') return {}

    const prefs = getPreferencesQuery?.()
    if (!prefs) {
      telemetry.breadcrumb('push:channel:sync:skip', { reason: 'no_prefs_query' })
      return {}
    }

    const updates: NotificationPreferenceUpdates = {}

    for (const [categoryKey, channelId] of Object.entries(CATEGORY_KEY_TO_CHANNEL)) {
      try {
        const channel = await Notifications.getNotificationChannelAsync(channelId)
        if (!channel) {
          // Channel doesn't exist yet — nothing to sync
          continue
        }

        const osDisabled = channel.importance === Notifications.AndroidImportance.NONE
        const inAppEnabled = prefs[categoryKey as keyof typeof prefs]

        if (osDisabled && inAppEnabled) {
          // User disabled this channel in Android settings — sync in-app pref to off
          telemetry.breadcrumb('push:channel:sync:disabled', {
            channelId,
            categoryKey,
            importance: channel.importance,
          })
          updates[categoryKey as NotificationCategoryKey] = false
        }
      } catch (e) {
        telemetry.warn('push:channel:sync', 'Error checking channel state', {
          channelId,
          error: e instanceof Error ? e.message : String(e),
        })
      }
    }

    if (Object.keys(updates).length > 0 && updatePreferencesMutation) {
      try {
        await updatePreferencesMutation(updates)
        telemetry.breadcrumb('push:channel:sync:applied', { updates })
      } catch (e) {
        telemetry.warn('push:channel:sync', 'Failed to update preferences from channel sync', {
          error: e instanceof Error ? e.message : String(e),
        })
      }
    }

    return updates
  }, [getPreferencesQuery, updatePreferencesMutation])

  // Reset (delete + recreate) an Android channel for a category that was
  // disabled at the OS level. Used when the in-app toggle goes off → on.
  const resetChannelForCategory = useCallback(async (categoryKey: string): Promise<void> => {
    if (Platform.OS !== 'android') return

    const channelId = CATEGORY_KEY_TO_CHANNEL[categoryKey as NotificationCategoryKey]
    if (!channelId) {
      telemetry.breadcrumb('push:channel:reset:skip', { reason: 'unknown_category', categoryKey })
      return
    }

    try {
      const channel = await Notifications.getNotificationChannelAsync(channelId)
      if (!channel) {
        // Channel doesn't exist — create it via ensureAndroidNotificationChannel
        await ensureAndroidNotificationChannel()
        return
      }

      if (channel.importance === Notifications.AndroidImportance.NONE) {
        // Channel is OS-disabled — delete and recreate to reset to enabled
        await resetAndroidChannel(channelId)
      } else {
        telemetry.breadcrumb('push:channel:reset:skip', {
          reason: 'channel_not_disabled',
          channelId,
          importance: channel.importance,
        })
      }
    } catch (e) {
      telemetry.warn('push:channel:reset', 'Error resetting channel', {
        channelId,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }, [])

  return {
    expoPushToken,
    isRegistered,
    error,
    requestPermissions,
    registerIfGranted,
    unregister,
    syncAndroidChannelPrefs,
    resetChannelForCategory,
  }
}
