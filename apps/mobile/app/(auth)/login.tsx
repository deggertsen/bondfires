import { appActions, isTransientAuthError, telemetry, useAppThemeColors } from '@bondfires/app'
import { Button, Input, Spinner, Text } from '@bondfires/ui'
import { Flame } from '@bondfires/ui/icons'
import { useAuthActions } from '@convex-dev/auth/react'
import { useObservable, useValue } from '@legendapp/state/react'
import { useConvexAuth, useQuery } from 'convex/react'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { useCallback, useEffect, useRef } from 'react'
import { StatusBar } from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { YStack } from 'tamagui'
import { api } from '../../../../convex/_generated/api'
import { SocialSignInButtons } from '../../components/SocialSignInButtons'
import { resolveAuthRedirect, routes } from '../../lib/routes'

export default function LoginScreen() {
  const { statusBarStyle } = useAppThemeColors()
  const router = useRouter()
  const { redirectTo } = useLocalSearchParams<{ redirectTo?: string }>()
  const { signIn } = useAuthActions()
  // Server-confirmed auth: true only after the auth provider adopted the fresh
  // token, the WebSocket re-keyed, AND the server acknowledged the session.
  // The navigation gate below hangs off it.
  const { isAuthenticated: serverAuthenticated } = useConvexAuth()
  const currentUser = useQuery(api.users.current)

  const form$ = useObservable({
    email: '',
    password: '',
    isLoading: false,
    error: null as string | null,
    pendingNavigation: false,
  })

  const email = useValue(form$.email)
  const password = useValue(form$.password)
  const isLoading = useValue(form$.isLoading)
  const error = useValue(form$.error)

  // Use a ref to track pending navigation intent, avoiding useEffect dependency loops.
  // The effect reacts to currentUser resolving exactly once per auth outcome.
  const pendingNavRef = useRef(false)
  // Set once we have actually navigated away; guards the authed-navigation gate
  // below against re-firing.
  const navigatedRef = useRef(false)
  // Fallback timer so a slow/flaky Convex WebSocket can't trap the user on a
  // dead login form once auth IS confirmed but users.current never resolves
  // (see handleLogin — fire-time conditions are checked there, not here).
  const navFallbackRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Refs so timer callbacks read the latest auth state at fire time without
  // re-running effects on every render.
  const serverAuthenticatedRef = useRef(serverAuthenticated)
  serverAuthenticatedRef.current = serverAuthenticated
  const currentUserRef = useRef(currentUser)
  currentUserRef.current = currentUser

  const clearNavFallback = useCallback(() => {
    if (navFallbackRef.current) {
      clearTimeout(navFallbackRef.current)
      navFallbackRef.current = null
    }
  }, [])

  // Clean up the fallback timer if the screen unmounts mid-login.
  useEffect(() => clearNavFallback, [clearNavFallback])

  // Complete the sign-in hand-off ONLY on server-confirmed auth.
  //
  // users.current keeps serving its cached unauthenticated result (null) until
  // the fresh sign-in token is adopted and the server confirms the session, so
  // reacting to that cached null is what turned a stalled token adoption into a
  // splash → sign-in bounce loop (prod logs, 2026-12-31). The root-level
  // recovery for the stalled adoption itself lives in SignInAdoptionWatchdog in
  // apps/mobile/app/_layout.tsx.
  useEffect(() => {
    if (navigatedRef.current || !serverAuthenticated || currentUser === undefined) return

    if (!currentUser) {
      // Auth is server-confirmed but there is no user doc — signed-out reality
      // after all. Hand back to the splash gate, which reroutes or recovers.
      navigatedRef.current = true
      clearNavFallback()
      form$.isLoading.set(false)
      router.replace(routes.splash(redirectTo))
      return
    }

    navigatedRef.current = true
    clearNavFallback()
    form$.isLoading.set(false)

    if (currentUser.emailVerified === false) {
      router.replace(
        routes.verifyEmail({ email: currentUser.email ?? form$.email.peek(), redirectTo }),
      )
      return
    }

    appActions.setAuth(currentUser._id)
    router.replace(
      currentUser.registrationPending
        ? routes.completeProfile(redirectTo)
        : resolveAuthRedirect(redirectTo),
    )
  }, [serverAuthenticated, currentUser, form$, clearNavFallback, redirectTo, router])

  const handleLogin = async () => {
    const currentEmail = form$.email.get()
    const currentPassword = form$.password.get()

    if (!currentEmail || !currentPassword) {
      form$.error.set('Please enter your email and password')
      return
    }

    form$.isLoading.set(true)
    form$.error.set(null)

    // Timeout wrapper — if signIn hangs (e.g., Convex WebSocket still connecting),
    // reject so the user isn't stuck forever. Cold starts after app updates can
    // take a few seconds for the WebSocket to re-establish.
    const SIGN_IN_TIMEOUT_MS = 30_000
    const signInPromise = signIn('password', {
      email: currentEmail,
      password: currentPassword,
      flow: 'signIn',
    })
    // Clear the timer once the race settles either way: Promise.race doesn't
    // cancel the loser, so a successful sign-in would otherwise leave it
    // rejecting 30s later as an unhandled rejection.
    let signInTimeoutId: ReturnType<typeof setTimeout> | null = null
    const clearSignInTimeout = () => {
      if (signInTimeoutId !== null) {
        clearTimeout(signInTimeoutId)
        signInTimeoutId = null
      }
    }
    const timeoutPromise = new Promise<never>((_, reject) => {
      signInTimeoutId = setTimeout(
        () => reject(new Error(`Sign in timed out after ${SIGN_IN_TIMEOUT_MS / 1000}s`)),
        SIGN_IN_TIMEOUT_MS,
      )
    })

    try {
      telemetry.breadcrumb('auth:signInStart', { email: currentEmail })

      const result = await Promise.race([signInPromise, timeoutPromise])
      clearSignInTimeout()

      telemetry.breadcrumb('auth:signInResult', {
        hasResult: !!result,
        signingIn:
          result && typeof result === 'object' && 'signingIn' in result
            ? result.signingIn
            : undefined,
      })

      // Check if verification is required (signingIn: false means email not verified)
      if (
        result &&
        typeof result === 'object' &&
        'signingIn' in result &&
        result.signingIn === false
      ) {
        // User needs to verify email - a new verification code was sent
        router.replace(routes.verifyEmail({ email: currentEmail, redirectTo }))
        form$.isLoading.set(false)
        return
      }

      pendingNavRef.current = true
      // Hand the fresh tokens off to the root-level recovery watchdog
      // (SignInAdoptionWatchdog in apps/mobile/app/_layout.tsx): if
      // server-confirmed auth doesn't land shortly, it remounts the auth
      // provider so it re-reads these tokens and re-keys the WebSocket — the
      // same thing a kill + relaunch does, without making the user do it.
      appActions.markSignInAdopting()

      // The navigation gate above completes once server-confirmed auth AND the
      // profile have both landed. If auth confirms but the profile query never
      // resolves (slow/flaky WebSocket on React Native), don't trap the user on
      // a dead login form — hand off to the splash gate's reconnect + retry UI.
      // This replaces the old 6s fallback, which also fired on UNconfirmed auth
      // and thereby caused the sign-in loop bounce.
      const POST_SIGN_IN_NAV_TIMEOUT_MS = 15_000
      clearNavFallback()
      navFallbackRef.current = setTimeout(() => {
        if (!pendingNavRef.current || navigatedRef.current) return
        if (!serverAuthenticatedRef.current || currentUserRef.current !== undefined) return
        pendingNavRef.current = false
        navFallbackRef.current = null
        form$.isLoading.set(false)
        telemetry.warn(
          'auth:navFallback',
          'users.current slow to resolve after sign-in; navigating via splash gate',
        )
        router.replace(routes.splash(redirectTo))
      }, POST_SIGN_IN_NAV_TIMEOUT_MS)
    } catch (err) {
      clearSignInTimeout()
      const errorMessage = err instanceof Error ? err.message : String(err)

      // Transient Convex auth blips (token expired during WS reconnect, server
      // briefly rejects, client auto-retries) are not user-actionable. Downgrade
      // to a warn so we keep the trail without firing a toast or error-level entry.
      if (isTransientAuthError(errorMessage)) {
        telemetry.warn('auth:signInTransient', 'Transient auth error during signIn', {
          error: errorMessage,
        })
      } else {
        telemetry.error('auth:signInError', 'Sign in failed', { error: errorMessage })
      }

      // Check if error is about email verification.
      // Only redirect if we haven't already navigated above.
      if (errorMessage.includes('verify') || errorMessage.includes('verification')) {
        // Don't double-navigate — if signIn already directed us to verification, skip
        if (!pendingNavRef.current) {
          router.replace(routes.verifyEmail({ email: currentEmail, redirectTo }))
        }
      } else if (errorMessage.includes('timed out')) {
        form$.error.set('Sign in timed out. Please check your connection and try again.')
      } else {
        form$.error.set('Invalid email or password')
      }
      form$.isLoading.set(false)
    }
  }

  return (
    <YStack flex={1} backgroundColor="background">
      <StatusBar barStyle={statusBarStyle} />
      <KeyboardAwareScrollView
        contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
      >
        <YStack justifyContent="center" paddingHorizontal={24} gap={32}>
          {/* Header */}
          <YStack alignItems="center" gap={16}>
            <YStack
              width={80}
              height={80}
              borderRadius={40}
              backgroundColor={'backgroundHover'}
              alignItems="center"
              justifyContent="center"
              borderWidth={2}
              borderColor={'primary'}
            >
              <Flame size={40} color={'primary'} />
            </YStack>
            <YStack alignItems="center" gap={8}>
              <Text fontSize={28} fontWeight="700">
                Welcome back
              </Text>
              <Text fontSize={15} color={'placeholderColor'}>
                Sign in to continue to Bondfires
              </Text>
            </YStack>
          </YStack>

          <SocialSignInButtons
            redirectTo={redirectTo}
            disabled={isLoading}
            onBusyChange={(busy) => form$.isLoading.set(busy)}
          />

          {/* Form */}
          <YStack gap={20}>
            <YStack gap={8}>
              <Text variant="label" color={'color'}>
                Email
              </Text>
              <Input
                placeholder="you@example.com"
                value={email}
                onChangeText={(text) => form$.email.set(text)}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="email"
                error={!!error}
              />
            </YStack>

            <YStack gap={8}>
              <Text variant="label" color={'color'}>
                Password
              </Text>
              <Input
                placeholder="Your password"
                value={password}
                onChangeText={(text) => form$.password.set(text)}
                secureTextEntry
                autoCapitalize="none"
                autoComplete="current-password"
                autoCorrect={false}
                error={!!error}
              />
            </YStack>

            {error && (
              <Text color={'error'} fontSize={14}>
                {error}
              </Text>
            )}

            <Button
              variant="ghost"
              size="sm"
              alignSelf="flex-end"
              onPress={() => router.push(routes.forgotPassword)}
            >
              Forgot password?
            </Button>
          </YStack>

          {/* Actions */}
          <YStack gap={12}>
            <Button variant="primary" size="lg" onPress={handleLogin} disabled={isLoading}>
              {isLoading ? <Spinner color={'color'} /> : <Text color={'color'}>Sign In</Text>}
            </Button>

            <Button
              variant="outline"
              size="md"
              onPress={() => router.push(routes.signupWithRedirect(redirectTo))}
            >
              <Text>Create an account</Text>
            </Button>
          </YStack>
        </YStack>
      </KeyboardAwareScrollView>
    </YStack>
  )
}
