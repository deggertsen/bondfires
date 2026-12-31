import { observable, syncState, when } from '@legendapp/state'
import { ObservablePersistMMKV } from '@legendapp/state/persist-plugins/mmkv'
import { configureObservableSync, syncObservable } from '@legendapp/state/sync'
import type { MissedDigestState } from '../utils/missedDigest'
import { isPushPrimerEligible } from '../utils/pushNudge'
import { appSessionStore$ } from './appSession.store'

// Configure MMKV as default persistence plugin
configureObservableSync({
  persist: {
    plugin: ObservablePersistMMKV,
  },
})

// App-wide state that persists
export interface AppState {
  // Onboarding
  hasSeenOnboarding: boolean

  // User preferences
  preferences: {
    autoplayVideos: boolean
    videoMuted: boolean
    notificationsEnabled: boolean
    playbackQuality: 720 | 1080
    playbackSpeed: number // 1.0 to 2.0
    captionsEnabled: boolean
  }

  // Auth state (managed by Convex, but cached locally)
  isAuthenticated: boolean
  userId: string | null

  // Camp context
  currentCampId: string | null

  // Install/deep-link attribution for invite codes captured before auth.
  pendingInviteCode: string | null
  hasCompletedInviteCheck: boolean

  // Bumped when we need a one-time fix to already-persisted state. See the
  // migration block below. Absent on installs that predate this field, which
  // read as 0 and get migrated.
  migrationVersion: number

  // Push permission priming — we never fire the one-shot OS permission
  // dialog cold. An in-app pre-prompt asks first, at a high-intent moment
  // (the finished-recording screen, or the feed once the user has recorded).
  pushPrimer: {
    // Last time the pre-prompt was shown (ms epoch). Shown at most once per
    // app session (appSessionStore$).
    lastShownAt: number | null
    // Times the user said no ("Not now", or back from Settings still off).
    // Bookkeeping only: declines don't stop the primer.
    declineCount: number
    // User said yes and the OS permission was actually granted.
    accepted: boolean
    // The OS permission was granted once and later revoked in system settings.
    // Distinct from an in-app opt-out: `accepted` is reset and the recovery
    // nudge (Settings mode) is allowed to fire again. Cleared when the OS
    // permission is granted again or the user opts out in-app.
    osRevoked: boolean
  }

  // Missed-push digest (MissedActivitySheet): what didn't reach this phone
  // while notifications were off. Shares the primer's one-per-session slot.
  missedDigest: MissedDigestState
}

const defaultState: AppState = {
  hasSeenOnboarding: false,
  preferences: {
    autoplayVideos: true,
    videoMuted: true,
    notificationsEnabled: true,
    playbackQuality: 720,
    playbackSpeed: 1.0,
    // On by default: videos default to muted (videoMuted above), and captions
    // make muted watching actually work.
    captionsEnabled: true,
  },
  isAuthenticated: false,
  userId: null,
  currentCampId: null,
  pendingInviteCode: null,
  hasCompletedInviteCheck: false,
  migrationVersion: 0,
  pushPrimer: {
    lastShownAt: null,
    declineCount: 0,
    accepted: false,
    osRevoked: false,
  },
  missedDigest: {
    lastShownAt: null,
    settledThrough: null,
  },
}

// Create the observable store
export const appStore$ = observable<AppState>(defaultState)

// Sync/persist the store with MMKV
syncObservable(appStore$, {
  persist: {
    name: 'bondfires-app',
  },
})

// ── One-time migrations for already-persisted state ──────────────────────────
//
// Persisted preferences shadow code defaults: once a value lives in MMKV, later
// changes to `defaultState` never reach existing installs. Bump
// CURRENT_MIGRATION_VERSION and add a step here when a default change must also
// apply to devices that already wrote the old value.
//
// Must run AFTER persistence has loaded, or the loaded MMKV blob would clobber
// whatever the migration set. `syncState(...).isPersistLoaded` resolves
// synchronously for the MMKV plugin, so this normally fires on the same tick.
const CURRENT_MIGRATION_VERSION = 4

when(syncState(appStore$).isPersistLoaded, () => {
  const persistedVersion = appStore$.migrationVersion.peek() ?? 0
  if (persistedVersion >= CURRENT_MIGRATION_VERSION) {
    return
  }

  // v2 — captions were introduced as an on-by-default preference. Persisted
  // preference objects from existing installs predate the key, so seed it
  // explicitly after hydration instead of relying on the in-code default.
  if (persistedVersion < 2) {
    appStore$.preferences.captionsEnabled.set(true)
  }

  if (persistedVersion < 3) {
    appStore$.preferences.playbackQuality.set(720)
  }

  // v4 — before the push nudge shipped, tapping "Notify me" marked the primer
  // accepted even when the OS dialog was then denied, which silenced those
  // users for good. Clear it once: the primer checks the OS permission before
  // opening, so users who did grant it still never see the sheet.
  if (persistedVersion < 4) {
    appStore$.pushPrimer.accepted.set(false)
  }

  appStore$.migrationVersion.set(CURRENT_MIGRATION_VERSION)
})

// Actions
export const appActions = {
  completeOnboarding: () => {
    appStore$.hasSeenOnboarding.set(true)
  },

  setAutoplayVideos: (enabled: boolean) => {
    appStore$.preferences.autoplayVideos.set(enabled)
  },

  setVideoMuted: (muted: boolean) => {
    appStore$.preferences.videoMuted.set(muted)
  },

  setNotificationsEnabled: (enabled: boolean) => {
    appStore$.preferences.notificationsEnabled.set(enabled)
    if (!enabled) {
      // An explicit in-app opt-out overrides any OS-revocation recovery state.
      appStore$.pushPrimer.osRevoked.set(false)
    }
  },

  setPlaybackQuality: (quality: 720 | 1080) => {
    appStore$.preferences.playbackQuality.set(quality)
  },

  setPlaybackSpeed: (speed: number) => {
    appStore$.preferences.playbackSpeed.set(speed)
  },

  setCaptionsEnabled: (enabled: boolean) => {
    appStore$.preferences.captionsEnabled.set(enabled)
  },

  setAuth: (userId: string | null) => {
    appStore$.isAuthenticated.set(!!userId)
    appStore$.userId.set(userId)
  },

  setCurrentCampId: (campId: string | null) => {
    appStore$.currentCampId.set(campId)
  },

  setPendingInviteCode: (code: string | null) => {
    appStore$.pendingInviteCode.set(code)
  },

  completeInviteCheck: () => {
    appStore$.hasCompletedInviteCheck.set(true)
  },

  logout: () => {
    appStore$.isAuthenticated.set(false)
    appStore$.userId.set(null)
    appStore$.currentCampId.set(null)
  },

  // ── Sign-in adoption recovery ────────────────────────────────────────────
  // Driven by SignInAdoptionWatchdog in apps/mobile/app/_layout.tsx: a sign-in
  // hands fresh tokens to the client, and the watchdog recovers the rare case
  // where the client stalls before the server confirms the new session.

  /** Arm the watchdog the moment a sign-in flow hands fresh tokens to the client. */
  markSignInAdopting: () => {
    appSessionStore$.signInAdoption.startedAt.set(Date.now())
    appSessionStore$.signInAdoption.remountedFor.set(null)
  },

  /**
   * Recovery step: remount ConvexAuthProvider (authEpoch) so it re-reads the
   * just-stored tokens and rebuilds the WebSocket — the launch path, in place.
   */
  remountAuthProvider: () => {
    const startedAt = appSessionStore$.signInAdoption.startedAt.peek() ?? Date.now()
    appSessionStore$.signInAdoption.remountedFor.set(startedAt)
    appSessionStore$.authEpoch.set((epoch) => epoch + 1)
  },

  /** Done: the server confirmed the session; no recovery pending anymore. */
  clearSignInAdoption: () => {
    appSessionStore$.signInAdoption.startedAt.set(null)
    appSessionStore$.signInAdoption.remountedFor.set(null)
  },

  reset: () => {
    appStore$.set(defaultState)
  },

  // ── Missed-push digest ──

  /** Snapshot for `canConsiderMissedDigest`; tolerates installs that predate the key. */
  getMissedDigestState: (): MissedDigestState => ({
    lastShownAt: appStore$.missedDigest.lastShownAt.peek() ?? null,
    settledThrough: appStore$.missedDigest.settledThrough.peek() ?? null,
  }),

  /**
   * Claim the digest synchronously, the same way as `claimPushPrimer`: records
   * "shown" and returns a release function to call only if the sheet never
   * opened. Eligibility is checked by the caller.
   */
  claimMissedDigest: (): (() => void) => {
    const previous = appStore$.missedDigest.lastShownAt.peek() ?? null
    const claimedAt = Date.now()
    appStore$.missedDigest.lastShownAt.set(claimedAt)
    return () => {
      if (appStore$.missedDigest.lastShownAt.peek() === claimedAt) {
        appStore$.missedDigest.lastShownAt.set(previous)
      }
    }
  },

  /** The user has seen every miss up to this server timestamp. */
  settleMissedDigest: (through: number) => {
    const current = appStore$.missedDigest.settledThrough.peek() ?? 0
    if (through > current) appStore$.missedDigest.settledThrough.set(through)
  },

  // ── Push permission priming ──

  /** Whether the in-app push pre-prompt may be shown right now. */
  shouldShowPushPrimer: (): boolean =>
    isPushPrimerEligible(appStore$.pushPrimer.get(), appSessionStore$.startedAt.peek()),

  recordPushPrimerShown: () => {
    appStore$.pushPrimer.lastShownAt.set(Date.now())
  },

  /**
   * Claim the primer synchronously: returns null when it is not eligible,
   * otherwise records "shown" (so a second mount in the same moment sees it
   * was already shown this session) and returns a release function. Call release only if the sheet
   * never actually opened, to hand the slot back.
   */
  claimPushPrimer: (): (() => void) | null => {
    if (!appActions.shouldShowPushPrimer()) return null
    const previous = appStore$.pushPrimer.lastShownAt.peek()
    const claimedAt = Date.now()
    appStore$.pushPrimer.lastShownAt.set(claimedAt)
    return () => {
      if (appStore$.pushPrimer.lastShownAt.peek() === claimedAt) {
        appStore$.pushPrimer.lastShownAt.set(previous)
      }
    }
  },

  recordPushPrimerDeclined: () => {
    appStore$.pushPrimer.declineCount.set((count) => count + 1)
  },

  recordPushPrimerAccepted: () => {
    appStore$.pushPrimer.accepted.set(true)
  },

  /**
   * Called when the OS permission is detected as revoked (e.g. the user turned
   * notifications off in system settings while the app was closed). Resets the
   * first-grant latch so the recovery nudge can fire in later sessions, and
   * syncs the in-app toggle to reality. Sets the OS-revoked flag directly —
   * not via setNotificationsEnabled — so it survives its own pref flip.
   */
  markOsPermissionRevoked: () => {
    appStore$.pushPrimer.accepted.set(false)
    appStore$.pushPrimer.osRevoked.set(true)
    appStore$.preferences.notificationsEnabled.set(false)
  },

  /**
   * Called when the OS permission is detected as granted again after a
   * revocation (foreground or mount check). No-op unless a revocation is on
   * record, so a user who intentionally opted out in-app is not force-enabled.
   */
  markOsPermissionRestoredIfRevoked: () => {
    if (!appStore$.pushPrimer.osRevoked.peek()) return
    appStore$.pushPrimer.osRevoked.set(false)
    appStore$.preferences.notificationsEnabled.set(true)
  },
}
