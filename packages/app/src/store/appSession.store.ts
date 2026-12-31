import { observable } from '@legendapp/state'
import { AppState } from 'react-native'
import { startsNewAppSession } from '../utils/appSession'

/**
 * Transient (not persisted) app-session state. A session starts at launch, or
 * when the app returns after `APP_SESSION_IDLE_MS` in the background. Used for
 * "once per session" prompts such as the push primer.
 */
export interface AppSessionState {
  /** When the current session started (ms epoch). */
  startedAt: number

  /**
   * Sign-in adoption recovery bookkeeping, driven by SignInAdoptionWatchdog in
   * apps/mobile/app/_layout.tsx. Armed the moment a sign-in hands fresh tokens
   * to the client (appActions.markSignInAdopting) and cleared once the server
   * confirms the session (appActions.clearSignInAdoption).
   */
  signInAdoption: {
    /** ms epoch the hand-off began; null while nothing is pending. */
    startedAt: number | null
    /** The startedAt the watchdog already force-remounted the provider for — one remount per sign-in attempt. */
    remountedFor: number | null
  }

  /**
   * Bumped by the watchdog to remount ConvexAuthProvider (apps/mobile/app/_layout.tsx
   * uses it as a React key). Recovery bookkeeping only — do not read for logic.
   */
  authEpoch: number
}

export const appSessionStore$ = observable<AppSessionState>({
  startedAt: Date.now(),
  signInAdoption: { startedAt: null, remountedFor: null },
  authEpoch: 0,
})

let backgroundedAt: number | null = null

AppState.addEventListener('change', (state) => {
  if (state === 'background') {
    backgroundedAt = Date.now()
    return
  }
  if (state === 'active') {
    const now = Date.now()
    if (startsNewAppSession(backgroundedAt, now)) appSessionStore$.startedAt.set(now)
    backgroundedAt = null
  }
})
