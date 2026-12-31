// Convex React Native polyfill - MUST be imported before any Convex imports
import '../polyfills/convex-react-native'

import { useForceUpdate } from '@bondfires/app'
import { Button, ForceUpdateModal, Text, ToastContainer } from '@bondfires/ui'
import { ConvexAuthProvider } from '@convex-dev/auth/react'
import { ConvexReactClient, useConvexAuth, useMutation, useQuery } from 'convex/react'
import Constants from 'expo-constants'
import { useFonts } from 'expo-font'
import type { NotificationResponse } from 'expo-notifications'
import { Stack, useRouter, useSegments } from 'expo-router'
import * as SplashScreen from 'expo-splash-screen'
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react'
import { type AppStateStatus, NativeModules, Platform, AppState as RNAppState } from 'react-native'
import { GestureHandlerRootView } from 'react-native-gesture-handler'
import { KeyboardProvider } from 'react-native-keyboard-controller'
import { SafeAreaProvider } from 'react-native-safe-area-context'
import { AnimatePresence, TamaguiProvider, Theme, YStack } from 'tamagui'
import { captureUnhandledException } from '../lib/monitoring'
// Import config for TamaguiProvider
import config from '../tamagui.config'
import 'react-native-reanimated'

import {
  type AppThemeName,
  appActions,
  appSessionStore$,
  appStore$,
  appThemeColors,
  mmkvStorage,
  setChannelResetter,
  setPushPermissionRequester,
  telemetry,
  toastActions,
  toastStore$,
  uploadStatusStore$,
  useAppTheme,
  usePushNotifications,
} from '@bondfires/app'
import { useObserve, useValue } from '@legendapp/state/react'
import * as Clipboard from 'expo-clipboard'
import { api } from '../../../convex/_generated/api'
import { createConnectionStateLogger } from '../lib/convexConnectionTelemetry'
import { resolveNotificationRoute } from '../lib/notificationRouting'
import { routes } from '../lib/routes'
import { registrationDestination } from '../lib/socialAuth'
import { useDeviceAgeRecheck } from '../lib/useDeviceAgeRecheck'

export const unstable_settings = {
  // Ensure that reloading keeps proper navigation state. expo-router 58 renamed
  // `initialRouteName` to `anchor`.
  anchor: 'index',
}

// Prevent the splash screen from auto-hiding before asset loading is complete.
SplashScreen.preventAutoHideAsync()

// Initialize Convex client
const convexUrl = process.env.EXPO_PUBLIC_CONVEX_URL
if (!convexUrl) {
  throw new Error(
    'EXPO_PUBLIC_CONVEX_URL is not set. Please create apps/mobile/.env.local with EXPO_PUBLIC_CONVEX_URL=<your-convex-url> (copy CONVEX_URL from repo-root .env.local)',
  )
}

// Validate URL format - Convex deployment URLs should end with .convex.cloud
if (convexUrl.endsWith('.convex.site')) {
  throw new Error(
    `Invalid Convex URL: ${convexUrl}\nConvex deployment URLs should end with .convex.cloud, not .convex.site\n.convex.site is used for HTTP Actions only. Please update your EXPO_PUBLIC_CONVEX_URL environment variable.`,
  )
}

// A trailing slash causes Convex's WebSocket URL builder to produce a double-slash path
// (e.g. wss://host//api/0/sync) which fails silently and keeps all queries in undefined state forever.
if (convexUrl.endsWith('/')) {
  throw new Error(
    `Invalid Convex URL: ${convexUrl}\nThe URL must not have a trailing slash. Remove the trailing "/" from EXPO_PUBLIC_CONVEX_URL.`,
  )
}

// React Native requires unsavedChangesWarning: false to disable browser-specific APIs
// See: https://docs.convex.dev/quickstart/react-native
const convex = new ConvexReactClient(convexUrl, {
  unsavedChangesWarning: false,
})

const INVITE_CODE_REGEX = /^(?:[a-z]+-[a-z]+-[a-z]+|family-[a-f0-9]{32})$/

type InstallReferrerNativeModule = {
  getInstallReferrer?: () => Promise<string>
  getReferrer?: () => Promise<string>
}

function normalizeInviteCodeCandidate(value: string | null | undefined) {
  const code = value?.trim().toLowerCase()
  return code && INVITE_CODE_REGEX.test(code) ? code : null
}

function getInviteCodeFromInstallReferrer(referrer: string) {
  const directCode = normalizeInviteCodeCandidate(new URLSearchParams(referrer).get('invite'))
  if (directCode) {
    return directCode
  }

  try {
    return normalizeInviteCodeCandidate(
      new URLSearchParams(decodeURIComponent(referrer)).get('invite'),
    )
  } catch {
    return null
  }
}

async function readAndroidInstallReferrerInviteCode() {
  const nativeModules: Record<string, InstallReferrerNativeModule | undefined> = NativeModules
  const installReferrerModule =
    nativeModules.ExpoInstallReferrer ??
    nativeModules.InstallReferrer ??
    nativeModules.RNInstallReferrer
  const referrer =
    (await installReferrerModule?.getInstallReferrer?.()) ??
    (await installReferrerModule?.getReferrer?.())
  if (!referrer) {
    return null
  }

  return getInviteCodeFromInstallReferrer(referrer)
}

async function readFirstLaunchInviteCode() {
  if (Platform.OS === 'android') {
    return await readAndroidInstallReferrerInviteCode()
  }

  if (Platform.OS === 'ios') {
    const clipboardValue = await Clipboard.getStringAsync()
    return normalizeInviteCodeCandidate(clipboardValue)
  }

  return null
}

// Keep idle disconnects traceable without repeatedly warning during reconnects.
convex.subscribeToConnectionState(createConnectionStateLogger(telemetry))

// ---------------------------------------------------------------------------
// Telemetry initializer — runs inside Convex context
// ---------------------------------------------------------------------------

function TelemetryInitializer() {
  const mutationCreate = useMutation(api.clientLogs.create)
  const mutationCreateBatch = useMutation(api.clientLogs.createBatch)

  useEffect(() => {
    telemetry.init({
      create: (args: unknown) => mutationCreate(args as Parameters<typeof mutationCreate>[0]),
      createBatch: (args: unknown) =>
        mutationCreateBatch(args as Parameters<typeof mutationCreateBatch>[0]),
    })

    // Wire error-level telemetry events to the toast system
    telemetry.onErrorToast((message, referenceId) => {
      toastActions.addToast('error', message, referenceId)
    })
  }, [mutationCreate, mutationCreateBatch])

  return null
}

// ---------------------------------------------------------------------------
// Sign-in adoption watchdog
// ---------------------------------------------------------------------------

// Handing sign-in tokens to the Convex client is a three-step handshake: the
// auth provider stores the tokens, the WebSocket re-keys with them, and the
// server confirms the session before users.current re-runs authenticated. That
// handoff has been observed to stall silently in the wild — the server has
// already created the session and returned tokens (verified in prod logs,
// 2026-12-31), but the client keeps serving its cached unauthenticated
// users.current and bounces the user back to sign-in in a loop. Only a kill +
// relaunch recovered, because the launch path reads the stored tokens fresh and
// builds a new socket.
//
// This watchdog makes the recovery automatic instead of user-manual: shortly
// after a sign-in flow marks adoption (appActions.markSignInAdopting), if
// server-confirmed auth hasn't landed, bump authEpoch — remounting
// ConvexAuthProvider re-runs the proven restore-from-storage launch path in
// place. One remount per sign-in attempt (remountedFor), telemetry breadcrumbs
// on every outcome.
const SIGN_IN_ADOPTION_HOLD_MS = 3_000

function SignInAdoptionWatchdog() {
  const { isAuthenticated, isLoading } = useConvexAuth()
  const adoptionStartedAt = useValue(appSessionStore$.signInAdoption.startedAt)

  useEffect(() => {
    if (adoptionStartedAt === null) return

    if (isAuthenticated) {
      telemetry.breadcrumb('auth:adoptionResolved', {
        requiredRemount: appSessionStore$.signInAdoption.remountedFor.peek() !== null,
        elapsedMs: Date.now() - adoptionStartedAt,
      })
      appActions.clearSignInAdoption()
      return
    }

    // The auth provider is still initializing (including the restore-from-storage
    // run after our own remount) — not a stall; let it settle.
    if (isLoading) return
    // One remount per sign-in attempt: if the remounted provider still can't
    // confirm, leave the user on the login screen to retry — don't bounce-loop.
    if (appSessionStore$.signInAdoption.remountedFor.peek() !== null) return

    const elapsed = Date.now() - adoptionStartedAt
    if (elapsed < SIGN_IN_ADOPTION_HOLD_MS) {
      const timer = setTimeout(() => {
        // Re-check the CURRENT attempt at fire time; a newer sign-in replaces
        // this bookkeeping and its own effect run handles it.
        const startedAt = appSessionStore$.signInAdoption.startedAt.peek()
        if (startedAt === null || startedAt !== adoptionStartedAt) return
        if (appSessionStore$.signInAdoption.remountedFor.peek() !== null) return
        appActions.remountAuthProvider()
        telemetry.warn(
          'auth:adoptionWatchdog',
          'server-confirmed auth not observed after sign-in; remounting auth provider',
          { elapsedMs: Date.now() - startedAt },
        )
      }, SIGN_IN_ADOPTION_HOLD_MS - elapsed)
      return () => {
        clearTimeout(timer)
      }
    }

    appActions.remountAuthProvider()
    telemetry.warn(
      'auth:adoptionWatchdog',
      'server-confirmed auth not observed after sign-in; remounting auth provider',
      { elapsedMs: elapsed },
    )
  }, [adoptionStartedAt, isAuthenticated, isLoading])

  return null
}

// ---------------------------------------------------------------------------
// Error fallback
// ---------------------------------------------------------------------------

// Props for the error fallback component
interface ErrorFallbackProps {
  error: Error
  retry: () => void
}

function ErrorFallback({ error, retry }: ErrorFallbackProps) {
  return (
    <YStack
      flex={1}
      backgroundColor="background"
      alignItems="center"
      justifyContent="center"
      paddingHorizontal={24}
      gap={16}
    >
      <Text fontSize={28} fontWeight="700" color="color" textAlign="center">
        Something went wrong
      </Text>
      <Text fontSize={14} color="colorPress" textAlign="center">
        {error.message}
      </Text>
      <Button variant="primary" onPress={retry}>
        Retry
      </Button>
    </YStack>
  )
}

// Custom ErrorBoundary that wraps AppContent.
// Catches errors from routes and renders a fallback UI.
class LayoutErrorBoundary extends Component<
  { children: ReactNode },
  { hasError: boolean; error: Error | null }
> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error) {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    captureUnhandledException(error)
    telemetry.error('error:boundary', error.message ?? 'Unknown error boundary error', {
      stack: error.stack,
      componentStack: errorInfo.componentStack,
    })
  }

  handleRetry = () => {
    this.setState({ hasError: false, error: null })
  }

  render() {
    if (this.state.hasError && this.state.error) {
      return (
        <TamaguiProvider config={config} defaultTheme="dark">
          <Theme name="dark">
            <ErrorFallback error={this.state.error} retry={this.handleRetry} />
          </Theme>
        </TamaguiProvider>
      )
    }
    return this.props.children
  }
}

// Override expo-router's default ErrorBoundary.
export function ErrorBoundary(props: { error: Error; retry: () => void }) {
  useEffect(() => {
    captureUnhandledException(props.error)
    telemetry.error('error:route', props.error.message ?? 'Unknown route error', {
      stack: props.error.stack,
    })
  }, [props.error])
  // Tamagui v3's provider reads safe-area insets, so SafeAreaProvider must wrap
  // it. This boundary renders in place of RootLayout, outside its providers.
  return (
    <SafeAreaProvider>
      <TamaguiProvider config={config} defaultTheme="dark">
        <Theme name="dark">
          <ErrorFallback error={props.error} retry={props.retry} />
        </Theme>
      </TamaguiProvider>
    </SafeAreaProvider>
  )
}

// ---------------------------------------------------------------------------
// Theme transition — crossfade overlay (avoids remounting navigators)
// ---------------------------------------------------------------------------

function ThemeTransitionOverlay({ themeName }: { themeName: AppThemeName }) {
  const previousThemeRef = useRef(themeName)
  const [fadingTheme, setFadingTheme] = useState<AppThemeName | null>(null)

  useEffect(() => {
    if (previousThemeRef.current === themeName) return
    setFadingTheme(previousThemeRef.current)
    previousThemeRef.current = themeName
  }, [themeName])

  useEffect(() => {
    if (fadingTheme === null) return
    const frame = requestAnimationFrame(() => {
      setFadingTheme(null)
    })
    return () => cancelAnimationFrame(frame)
  }, [fadingTheme])

  return (
    <AnimatePresence>
      {fadingTheme !== null && (
        <YStack
          key={fadingTheme}
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={0}
          pointerEvents="none"
          zIndex={999999}
          backgroundColor={appThemeColors[fadingTheme].background}
          transition="themeCrossfade"
          opacity={{ default: 1, exit: 0 }}
        />
      )}
    </AnimatePresence>
  )
}

// ---------------------------------------------------------------------------
// App Content
// ---------------------------------------------------------------------------

function AppContent() {
  const { themeName } = useAppTheme()
  const router = useRouter()
  const toasts = useValue(toastStore$.toasts)
  const uploadBannerHeight = useValue(uploadStatusStore$.bannerHeight)
  // Unlike the persisted app store, Convex only reports authenticated after
  // the server has confirmed the current token. Use that as the mutation gate.
  const { isAuthenticated } = useConvexAuth()
  const currentUser = useQuery(api.users.current)
  const segments = useSegments()
  useEffect(() => {
    if (
      currentUser?.registrationPending &&
      !segments.some((segment) => segment === 'complete-profile' || segment === 'auth-callback')
    ) {
      router.replace(routes.completeProfile(registrationDestination()))
    }
  }, [currentUser?.registrationPending, segments, router])
  // An age-blocked account keeps its session but cannot use the app and must
  // not land back in registration. Route it to the static block screen.
  useEffect(() => {
    if (currentUser?.ageBlocked && !segments.some((segment) => segment === 'age-blocked')) {
      router.replace(routes.ageBlocked)
    } else if (
      currentUser &&
      !currentUser.ageBlocked &&
      segments.some((segment) => segment === 'age-blocked')
    ) {
      router.replace(routes.splash())
    }
  }, [currentUser, segments, router])
  const isServerAuthenticated =
    isAuthenticated && !!currentUser && !currentUser.registrationPending && !currentUser.ageBlocked
  // Phone-first age: re-check the device on launch/foreground for signed-in
  // users without a legacy birth date (the server decides who qualifies).
  // Blocked accounts still need this query so a later eligible signal can
  // restore access. The regular app gate above remains closed for them.
  const registrationStatus = useQuery(api.registration.status, isAuthenticated ? {} : 'skip')
  useDeviceAgeRecheck({
    userId: registrationStatus?.deviceAgeRecheck ? registrationStatus.userId : null,
    checkedAt: registrationStatus?.deviceAgeCheckedAt,
  })
  const serverAuthRef = useRef(isServerAuthenticated)
  serverAuthRef.current = isServerAuthenticated
  const hasCompletedInviteCheck = useValue(appStore$.hasCompletedInviteCheck)
  const pendingInviteCode = useValue(appStore$.pendingInviteCode)
  const registerDevice = useMutation(api.notifications.registerDevice)
  const unregisterDevice = useMutation(api.notifications.unregisterDevice)
  const updateNotificationPreferences = useMutation(api.notifications.updatePreferences)
  const notificationPrefs = useQuery(api.notifications.getPreferences)
  const recordActive = useMutation(api.users.recordActive)
  const redeemInviteCode = useMutation(api.inviteClaims.redeemInviteCode)

  // App-open heartbeat — powers the 72h nudge kill switch (convex/digest.ts).
  // Throttled so foreground flapping doesn't spam mutations.
  const lastHeartbeatRef = useRef(0)
  const recordActiveRef = useRef(recordActive)
  recordActiveRef.current = recordActive
  const sendHeartbeat = useCallback(() => {
    if (!serverAuthRef.current) return
    const now = Date.now()
    if (now - lastHeartbeatRef.current < 30 * 60 * 1000) return
    lastHeartbeatRef.current = now
    recordActiveRef.current().catch(() => {
      // Best-effort: allow retry on the next foreground.
      lastHeartbeatRef.current = 0
    })
  }, [])

  useEffect(() => {
    sendHeartbeat()
    const subscription = RNAppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') {
        sendHeartbeat()
        // Sync Android channel state → in-app preferences on foreground.
        // No-op on iOS; checks each channel's importance and updates prefs
        // if the user disabled any in system settings.
        if (serverAuthRef.current) {
          syncAndroidChannelPrefsRef.current().catch(() => {
            // Best-effort sync — non-fatal if it fails
          })
        }
      }
    })
    return () => subscription.remove()
  }, [sendHeartbeat])

  useEffect(() => {
    if (hasCompletedInviteCheck) {
      return
    }

    let cancelled = false
    readFirstLaunchInviteCode()
      .then((inviteCode) => {
        if (cancelled) return
        if (inviteCode) {
          appActions.setPendingInviteCode(inviteCode)
        }
      })
      .catch((error) => {
        telemetry.warn('invite:firstLaunchAttribution', String(error))
      })
      .finally(() => {
        if (!cancelled) {
          appActions.completeInviteCheck()
        }
      })

    return () => {
      cancelled = true
    }
  }, [hasCompletedInviteCheck])

  useEffect(() => {
    if (!isServerAuthenticated || !pendingInviteCode) {
      return
    }

    let cancelled = false
    redeemInviteCode({ code: pendingInviteCode })
      .then((result) => {
        if (cancelled) return
        if (result.type === 'invalid') throw new Error('Invite unavailable')
        router.replace(
          result.type === 'camp'
            ? routes.camp(result.campId)
            : result.type === 'family-connection'
              ? routes.externalFamilyInvite(result.code)
              : routes.bondfire(result.bondfireId),
        )
      })
      .catch((error) => {
        telemetry.warn('invite:pendingRedeem', String(error))
      })
      .finally(() => {
        if (!cancelled && appStore$.pendingInviteCode.peek() === pendingInviteCode) {
          appActions.setPendingInviteCode(null)
        }
      })

    return () => {
      cancelled = true
    }
  }, [isServerAuthenticated, pendingInviteCode, redeemInviteCode, router])

  // Force-update check: compares current version against remote minAppVersion.
  // On Android with flexible priority, downloads in background via Play Core.
  const {
    loading: updateCheckLoading,
    updateRequired,
    downloading,
    updateReady,
    minRequiredVersion,
    updatePriority,
    startUpdate,
  } = useForceUpdate()

  const handleNotificationResponse = useCallback(
    (response: NotificationResponse) => {
      const target = resolveNotificationRoute(response.notification.request.content.data)
      if (target) router.push(target)
    },
    [router],
  )

  // Initialize push notifications with Expo
  const {
    error: pushError,
    requestPermissions,
    registerIfGranted,
    unregister,
    syncAndroidChannelPrefs,
    resetChannelForCategory,
  } = usePushNotifications({
    // Use Convex's server-confirmed auth state, not the persisted routing state.
    isAuthenticated: isServerAuthenticated,
    registerTokenMutation: async (params: {
      token: string
      tokenType: string
      platform: string
      deviceId: string
      timezone?: string
    }) => {
      return await registerDevice({
        token: params.token,
        platform: params.platform as 'ios' | 'android',
        tokenType: params.tokenType as 'apns' | 'fcm' | 'expo',
        deviceId: params.deviceId,
        timezone: params.timezone,
      })
    },
    unregisterTokenMutation: async (params: { token: string }) => {
      await unregisterDevice({ token: params.token })
    },
    updatePreferencesMutation: async (params: {
      recordingActivity?: boolean
      responses?: boolean
      reminders?: boolean
      invitesAndMembership?: boolean
      hearth?: boolean
      digestWindowHour?: number
    }) => {
      await updateNotificationPreferences(params)
    },
    getPreferencesQuery: () => notificationPrefs ?? undefined,
    onNotificationResponse: handleNotificationResponse,
    onNotificationReceived: (_notification) => {
      // Notification received in foreground - could show in-app alert here
    },
    onPermissionRevoked: () => {
      // OS permission was revoked (e.g. turned off in system settings while
      // the app was closed). Un-latch the first-grant primer so the recovery
      // nudge can fire again in Settings mode, and sync the app store so the
      // settings toggle reflects reality instead of showing notifications as
      // "enabled" when nothing can arrive.
      appActions.markOsPermissionRevoked()
    },
    onPermissionRestored: () => {
      // OS permission came back (user re-enabled in system settings). Restore
      // the in-app toggle — only when the off state came from the revocation,
      // not from an explicit in-app opt-out (self-guarded in the action).
      appActions.markOsPermissionRestoredIfRevoked()
    },
  })

  // Observe notifications preference and register/unregister accordingly.
  const registerDeviceRef = useRef(registerDevice)
  registerDeviceRef.current = registerDevice
  const unregisterDeviceRef = useRef(unregisterDevice)
  unregisterDeviceRef.current = unregisterDevice
  const requestPermissionsRef = useRef(requestPermissions)
  requestPermissionsRef.current = requestPermissions
  const registerIfGrantedRef = useRef(registerIfGranted)
  registerIfGrantedRef.current = registerIfGranted
  const unregisterRef = useRef(unregister)
  unregisterRef.current = unregister
  const syncAndroidChannelPrefsRef = useRef(syncAndroidChannelPrefs)
  syncAndroidChannelPrefsRef.current = syncAndroidChannelPrefs
  const resetChannelForCategoryRef = useRef(resetChannelForCategory)
  resetChannelForCategoryRef.current = resetChannelForCategory
  // Expose the OS permission dialog to feature screens (push pre-prompt,
  // settings toggle). The dialog is one-shot on iOS, so it only ever fires
  // from explicit user intent — never automatically here.
  useEffect(() => {
    setPushPermissionRequester(() => requestPermissionsRef.current())
    return () => setPushPermissionRequester(null)
  }, [])

  // Expose the Android channel resetter to feature screens (settings toggle).
  // When the user re-enables a category in-app that was disabled in Android
  // system settings, this resets the channel (delete + recreate).
  useEffect(() => {
    setChannelResetter((category: string) => resetChannelForCategoryRef.current(category))
    return () => setChannelResetter(null)
  }, [])

  useObserve(appStore$.preferences.notificationsEnabled, ({ value: notificationsEnabled }) => {
    if (!serverAuthRef.current) {
      telemetry.breadcrumb('push:layout:notificationsEnabled:skip', {
        reason: 'server_auth_not_ready',
      })
      return
    }
    if (notificationsEnabled) {
      // Silent: registers only when OS permission is already granted.
      // The OS dialog is triggered contextually (PushPrimerSheet) or from
      // the settings toggle, not here.
      telemetry.breadcrumb('push:layout:notificationsEnabled:on', {})
      registerIfGrantedRef.current()
    } else {
      telemetry.breadcrumb('push:layout:notificationsEnabled:off')
      unregisterRef.current()
    }
  })

  // Retry background setup when Convex confirms the server-side session. The
  // mount-time attempts may have run while auth was still loading and no-opped.
  useEffect(() => {
    if (!isServerAuthenticated) return

    const notificationsEnabled = appStore$.preferences.notificationsEnabled.peek()
    telemetry.breadcrumb('push:layout:serverAuthReady', { notificationsEnabled })
    if (notificationsEnabled) {
      registerIfGrantedRef.current()
    }
    sendHeartbeat()
  }, [isServerAuthenticated, sendHeartbeat])

  useEffect(() => {
    if (pushError) {
      const isEmulatorError =
        typeof pushError === 'string' && pushError.includes('physical devices')
      if (!__DEV__ || !isEmulatorError) {
        telemetry.warn('push:error', String(pushError), { isEmulatorError })
      }
    }
  }, [pushError])

  return (
    <TamaguiProvider config={config} defaultTheme={themeName}>
      <Theme name={themeName}>
        <YStack flex={1}>
          <TelemetryInitializer />
          <SignInAdoptionWatchdog />

          {/* Force-update gate — shown when app version is below minimum required.
              Supports flexible (background download) on Android and immediate on iOS. */}
          {updateRequired && minRequiredVersion ? (
            <ForceUpdateModal
              visible
              minRequiredVersion={minRequiredVersion}
              currentVersion={Constants.expoConfig?.version ?? '0.0.0'}
              updatePriority={updatePriority}
              downloading={downloading}
              updateReady={updateReady}
              onStartUpdate={startUpdate}
            />
          ) : updateCheckLoading ? null : null}

          <Stack screenOptions={{ headerShown: false }}>
            <Stack.Screen name="index" />
            <Stack.Screen name="(auth)" options={{ headerShown: false }} />
            <Stack.Screen name="(main)" options={{ headerShown: false }} />
          </Stack>
          <ToastContainer
            toasts={toasts}
            onDismiss={toastActions.dismiss}
            top={uploadBannerHeight > 0 ? uploadBannerHeight + 8 : undefined}
          />
          <ThemeTransitionOverlay themeName={themeName} />
        </YStack>
      </Theme>
    </TamaguiProvider>
  )
}

// ---------------------------------------------------------------------------
// Root Layout
// ---------------------------------------------------------------------------

function RootLayout() {
  // Bumped by SignInAdoptionWatchdog when a sign-in's fresh tokens stall before
  // server confirmation. Remounting the auth provider re-runs the
  // restore-from-storage launch path in place (the proven recovery).
  const authEpoch = useValue(appSessionStore$.authEpoch)

  // Breadcrumb: app:init — fires once on mount
  useEffect(() => {
    telemetry.breadcrumb('app:init')
  }, [])

  const [fontsLoaded, fontError] = useFonts({
    Inter: require('@tamagui/font-inter/otf/Inter-Medium.otf'),
    InterBold: require('@tamagui/font-inter/otf/Inter-Bold.otf'),
  })

  // Breadcrumb: fonts:loaded — fires once on successful load
  useEffect(() => {
    if (fontsLoaded) {
      telemetry.breadcrumb('fonts:loaded', { fontError: !!fontError })
    }
  }, [fontsLoaded, fontError])

  // Breadcrumb: splash:hidden — fires once on splash hide
  useEffect(() => {
    if (fontsLoaded) {
      SplashScreen.hideAsync().then(() => {
        telemetry.breadcrumb('splash:hidden')
      })
    }
  }, [fontsLoaded])

  useEffect(() => {
    if (fontError) throw fontError
  }, [fontError])

  if (!fontsLoaded) {
    return null
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ConvexAuthProvider key={authEpoch} client={convex} storage={mmkvStorage}>
        <SafeAreaProvider>
          <KeyboardProvider>
            <LayoutErrorBoundary>
              <AppContent />
            </LayoutErrorBoundary>
          </KeyboardProvider>
        </SafeAreaProvider>
      </ConvexAuthProvider>
    </GestureHandlerRootView>
  )
}

export default RootLayout
