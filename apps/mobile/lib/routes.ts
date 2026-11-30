import { parsePersonalBondfireInvite } from '@bondfires/app'
import type { Href } from 'expo-router'

const CAMP_SETTINGS_PATHS = {
  details: '/(main)/camp/[id]/settings/details',
  visibility: '/(main)/camp/[id]/settings/visibility',
  'who-can-join': '/(main)/camp/[id]/settings/who-can-join',
  videos: '/(main)/camp/[id]/settings/videos',
  guidelines: '/(main)/camp/[id]/settings/guidelines',
} as const

export type CampSettingsSection = keyof typeof CAMP_SETTINGS_PATHS

/**
 * Centralized, type-safe route registry for the mobile app.
 *
 * WHY THIS EXISTS
 * ---------------
 * Expo Router's `typedRoutes` experiment validates route literals against the
 * real files in `app/`. By building EVERY navigation target here, a moved or
 * renamed screen becomes a compile error in this single file (caught by
 * `yarn typecheck`) instead of a runtime crash for users — the exact class of
 * bug that motivated `docs/RELEASE_PROCESS.md`.
 *
 * RULES
 * -----
 * 1. Never pass a raw path string to `router.push` / `router.replace` / `<Redirect>`.
 * 2. Never use `as RelativePathString` (or any cast) to silence a route error —
 *    add or fix a builder here instead.
 * 3. For untrusted input (push notifications, deep links), use
 *    `resolveExternalRoute` so the target is validated against an allowlist.
 *
 * The `satisfies` clause below validates every static path and every builder's
 * return value against `Href` at definition time, while preserving precise types
 * for callers.
 */
export const routes = {
  splash: (redirectTo?: string): Href =>
    redirectTo ? { pathname: '/', params: { redirectTo } } : '/',

  afterSocialSignIn: (redirectTo?: string): Href => ({
    pathname: '/',
    params: { afterSocialSignIn: '1', redirectTo },
  }),

  // --- Auth ---
  onboarding: '/(auth)/onboarding',
  signup: '/(auth)/signup',
  signupWithRedirect: (redirectTo?: string): Href => ({
    pathname: '/(auth)/signup',
    params: { redirectTo },
  }),
  completeProfile: (redirectTo?: string): Href => ({
    pathname: '/(auth)/complete-profile',
    params: { redirectTo },
  }),
  forgotPassword: '/(auth)/forgot-password',
  // Static block after a device age range reported under 13; never reopens registration.
  ageBlocked: '/(auth)/age-blocked',

  login: (redirectTo?: string): Href =>
    redirectTo ? { pathname: '/(auth)/login', params: { redirectTo } } : '/(auth)/login',

  verifyEmail: (params: { email?: string; redirectTo?: string } = {}): Href => ({
    pathname: '/(auth)/verify-email',
    params: {
      ...(params.email ? { email: params.email } : {}),
      ...(params.redirectTo ? { redirectTo: params.redirectTo } : {}),
    },
  }),

  resetPassword: (email: string): Href => ({
    pathname: '/(auth)/reset-password',
    params: { email },
  }),

  // --- Main tabs ---
  feed: '/(main)/(tabs)/feed',
  camps: '/(main)/(tabs)/camps',
  myFires: '/(main)/(tabs)/my-fires',
  // The create screen is a pushed stack screen (see (main)/_layout.tsx), not a
  // tab, so it cleanly unmounts when the user navigates away.
  create: '/(main)/create',

  // Generic Spark/create entry — no camp pre-selected, so the composer opens on
  // People. Use this for the bottom tab so stale search params from a prior
  // visit cannot open the Camp tab instead.
  createFresh: (): Href => ({
    pathname: '/(main)/create',
    params: {},
  }),

  createRespondTo: (bondfireId: string): Href => ({
    pathname: '/(main)/create',
    params: { respondTo: bondfireId },
  }),

  createForCamp: (campId: string): Href => ({
    pathname: '/(main)/create',
    params: { campId },
  }),

  createForPersonalCamp: (newFire?: string): Href => ({
    pathname: '/(main)/create',
    params: newFire ? { personalCamp: '1', newFire } : { personalCamp: '1' },
  }),

  resumeDraft: (draftBondfireId: string): Href => ({
    pathname: '/(main)/create',
    params: { personalCamp: '1', resumeDraft: draftBondfireId },
  }),

  personalCampWithInvite: (bondfireId: string, createdAfter?: number): Href => ({
    pathname: '/(main)/personal-camp',
    params:
      createdAfter === undefined
        ? { newFire: bondfireId }
        : { newFire: bondfireId, createdAfter: String(createdAfter) },
  }),

  // --- Main stack ---
  personalCamp: '/(main)/personal-camp',
  familyConnections: '/(main)/family-connections',

  bondfire: (id: string, videoId?: string): Href => ({
    pathname: '/(main)/bondfire/[id]',
    params: { id, ...(videoId ? { videoId } : {}) },
  }),

  camp: (id: string): Href => ({
    pathname: '/(main)/camp/[id]',
    params: { id },
  }),

  campSettings: (id: string): Href => ({
    pathname: '/(main)/camp/[id]/settings',
    params: { id },
  }),

  /** One camp settings sub-screen (owner only). */
  campSettingsSection: (id: string, section: CampSettingsSection): Href => ({
    pathname: CAMP_SETTINGS_PATHS[section],
    params: { id },
  }),

  campJoinGate: (campId: string, redirect?: string): Href => ({
    pathname: '/(main)/camp/[id]/join',
    params: { id: campId, ...(redirect ? { redirect } : {}) },
  }),

  personalBondfire: (bondfireId: string, code: string): Href => ({
    pathname: '/(main)/personal-bondfire/[bondfireId]/[code]',
    params: { bondfireId, code },
  }),

  // --- Invite deep links ---
  externalInvite: (code: string): Href => ({
    pathname: '/invite/[code]',
    params: { code },
  }),

  loginWithInvite: (code: string): Href => ({
    pathname: '/(auth)/login',
    params: { redirectTo: `/invite/${code}` },
  }),

  externalCampInvite: (code: string): Href => ({
    pathname: '/invite/camp/[code]',
    params: { code },
  }),

  loginWithCampInvite: (code: string): Href => ({
    pathname: '/(auth)/login',
    params: { redirectTo: `/invite/camp/${code}` },
  }),

  externalFamilyInvite: (code: string): Href => ({
    pathname: '/invite/family/[code]',
    params: { code },
  }),

  loginWithFamilyInvite: (code: string): Href => ({
    pathname: '/(auth)/login',
    params: { redirectTo: `/invite/family/${code}` },
  }),
} satisfies Record<string, Href | ((...args: never[]) => Href)>

/**
 * Canonical string form of a personal bondfire invite path.
 *
 * Used when the route must be serialized as a value (e.g. passed as a
 * `redirectTo` query param to the login screen) rather than navigated to
 * directly. Keeping the format here means the path shape lives in exactly one
 * place and round-trips with `parsePersonalBondfireInvite`.
 */
export function personalBondfirePath(bondfireId: string, code: string): string {
  return `/(main)/personal-bondfire/${bondfireId}/${code}`
}

export function campPath(campId: string): string {
  return `/(main)/camp/${encodeURIComponent(campId)}`
}

export function createForCampPath(campId: string): string {
  return `/(main)/create?campId=${encodeURIComponent(campId)}`
}

/**
 * Serialized form of `routes.createRespondTo`, for the camp join gate's
 * `redirect` param: a Respond press that had to join first continues into the
 * respond recorder after an open-camp join.
 */
export function createRespondToPath(bondfireId: string): string {
  return `/(main)/create?respondTo=${encodeURIComponent(bondfireId)}`
}

export function campJoinGatePath(campId: string, redirect?: string): string {
  const path = `${campPath(campId)}/join`
  return redirect ? `${path}?redirect=${encodeURIComponent(redirect)}` : path
}

/**
 * Resolve a post-auth `redirectTo` value into a typed navigation target.
 *
 * Falls back to the feed when the value is missing or is not a recognized,
 * safe redirect destination.
 */
export function resolveAuthRedirect(redirectTo: string | string[] | undefined): Href {
  const invite = parsePersonalBondfireInvite(redirectTo)
  if (invite) return routes.personalBondfire(invite.bondfireId, invite.code)
  if (typeof redirectTo === 'string') {
    return resolveExternalRoute(redirectTo) ?? routes.feed
  }
  return routes.feed
}

// Static routes that are safe to open from an untrusted payload.
const EXTERNAL_STATIC_ROUTES: Record<string, Href> = {
  '/(main)/(tabs)/feed': routes.feed,
  '/(main)/(tabs)/camps': routes.camps,
  '/(main)/(tabs)/my-fires': routes.myFires,
  // Any controlled entry into Spark/create resolves directly to the pushed stack
  // screen. The tab route component itself stays inert so it cannot redirect
  // during navigation focus churn.
  '/(main)/(tabs)/create': routes.create,
  '/(main)/(tabs)/spark': routes.create,
  '/(main)/create': routes.create,
  '/(main)/personal-camp': routes.personalCamp,
  '/(main)/family-connections': routes.familyConnections,
}

const EXTERNAL_BONDFIRE_ROUTE = /^\/\(main\)\/bondfire\/([^/?#]+)$/
const EXTERNAL_CAMP_ROUTE = /^\/\(main\)\/camp\/([^/?#]+)$/
const EXTERNAL_CAMP_JOIN_ROUTE = /^\/\(main\)\/camp\/([^/?#]+)\/join(?:\?redirect=([^#]+))?$/
const EXTERNAL_CREATE_FOR_CAMP_ROUTE = /^\/\(main\)\/create\?campId=([^&#]+)$/
// Exactly one query param; the create screen re-checks camp membership itself.
const EXTERNAL_CREATE_RESPOND_TO_ROUTE = /^\/\(main\)\/create\?respondTo=([^&#]+)$/

const EXTERNAL_INVITE_ROUTE = /^\/invite\/([^/?#]+)$/
const EXTERNAL_CAMP_INVITE_ROUTE = /^\/invite\/camp\/([^/?#]+)$/
const EXTERNAL_FAMILY_INVITE_ROUTE = /^\/invite\/family\/([^/?#]+)$/

/**
 * Validate and resolve a route path from an UNTRUSTED source (push notification
 * `data.screen`, deep links, etc.) into a typed `Href`.
 *
 * Unlike casting an arbitrary string to a route type, this only returns a target
 * for a known, allowlisted destination — anything else yields `null` so callers
 * can decline to navigate instead of crashing on a non-existent screen.
 */
export function resolveExternalRoute(path: string | null | undefined): Href | null {
  if (!path) return null

  const bondfireMatch = EXTERNAL_BONDFIRE_ROUTE.exec(path)
  if (bondfireMatch) return routes.bondfire(decodeURIComponent(bondfireMatch[1]))

  const campJoinMatch = EXTERNAL_CAMP_JOIN_ROUTE.exec(path)
  if (campJoinMatch) {
    return routes.campJoinGate(
      decodeURIComponent(campJoinMatch[1]),
      campJoinMatch[2] ? decodeURIComponent(campJoinMatch[2]) : undefined,
    )
  }

  const campMatch = EXTERNAL_CAMP_ROUTE.exec(path)
  if (campMatch) return routes.camp(decodeURIComponent(campMatch[1]))

  const createForCampMatch = EXTERNAL_CREATE_FOR_CAMP_ROUTE.exec(path)
  if (createForCampMatch) return routes.createForCamp(decodeURIComponent(createForCampMatch[1]))

  const createRespondToMatch = EXTERNAL_CREATE_RESPOND_TO_ROUTE.exec(path)
  if (createRespondToMatch) {
    return routes.createRespondTo(decodeURIComponent(createRespondToMatch[1]))
  }

  const inviteMatch = EXTERNAL_INVITE_ROUTE.exec(path)
  if (inviteMatch) return routes.externalInvite(decodeURIComponent(inviteMatch[1]))

  const campInviteMatch = EXTERNAL_CAMP_INVITE_ROUTE.exec(path)
  if (campInviteMatch) return routes.externalCampInvite(decodeURIComponent(campInviteMatch[1]))

  const familyInviteMatch = EXTERNAL_FAMILY_INVITE_ROUTE.exec(path)
  if (familyInviteMatch) {
    return routes.externalFamilyInvite(decodeURIComponent(familyInviteMatch[1]))
  }

  return EXTERNAL_STATIC_ROUTES[path] ?? null
}
