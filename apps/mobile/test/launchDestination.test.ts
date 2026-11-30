import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import SplashScreen from '../app/index'
import { routes } from '../lib/routes'

type Profile = { _id: string; registrationPending?: boolean; ageBlocked?: boolean }
const { redirect, launchParams, session, logout } = vi.hoisted(() => ({
  session: {
    authenticated: true,
    profile: { _id: 'signed-in-user' } as Profile | null | undefined,
  },
  logout: vi.fn(),
  redirect: vi.fn((_props: { href: unknown }) => null),
  launchParams: {
    redirectTo: undefined as string | undefined,
    afterSocialSignIn: undefined as string | undefined,
  },
}))

vi.mock('@bondfires/app', () => ({
  appActions: { setAuth: vi.fn(), logout },
  appStore$: { hasSeenOnboarding: true },
  getLastLocation: () => ({ type: 'bondfire', bondfireId: 'previous-video' }),
  parsePersonalBondfireInvite: () => null,
  telemetry: { breadcrumb: vi.fn(), setUserId: vi.fn() },
}))
vi.mock('@legendapp/state/react', () => ({ useValue: () => true }))
vi.mock('convex/react', () => ({
  useConvexAuth: () => ({ isAuthenticated: session.authenticated }),
  useQuery: (_query: unknown, args: unknown) => (args === 'skip' ? undefined : session.profile),
  useConvex: () => ({}),
}))
vi.mock('expo-router', () => ({ Redirect: redirect, useLocalSearchParams: () => launchParams }))
vi.mock('../lib/socialAuth', () => ({
  registrationDestination: () => undefined,
  clearRegistrationDestination: vi.fn(),
}))
vi.mock('@bondfires/ui', () => ({ Spinner: 'Spinner' }))
vi.mock('@bondfires/ui/icons', () => ({}))
vi.mock('react-native', () => ({}))
vi.mock('tamagui', () => ({ YStack: 'YStack', Text: 'Text' }))

let screen: ReturnType<typeof create> | undefined
async function render() {
  await act(async () => {
    const element = createElement(SplashScreen)
    if (screen) screen.update(element)
    else screen = create(element)
  })
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  launchParams.redirectTo = undefined
  launchParams.afterSocialSignIn = undefined
  session.authenticated = true
  session.profile = { _id: 'signed-in-user' }
  vi.clearAllMocks()
})
afterEach(async () => {
  await act(async () => screen?.unmount())
  screen = undefined
  vi.unstubAllGlobals()
})

it('opens Home after watching a video, and honors an explicit launch destination', async () => {
  for (const destination of [undefined, routes.camps] as const) {
    launchParams.redirectTo = destination
    await render()
    expect(redirect.mock.lastCall?.[0]).toEqual({ href: destination ?? routes.feed })
  }
})

it.each([
  { name: 'returning user', profile: {}, destination: undefined, expected: routes.feed },
  { name: 'explicit destination', profile: {}, destination: routes.camps, expected: routes.camps },
  {
    name: 'new user',
    profile: { registrationPending: true },
    destination: routes.camps,
    expected: routes.completeProfile(routes.camps),
  },
  {
    name: 'age-blocked user',
    profile: { ageBlocked: true },
    destination: undefined,
    expected: routes.ageBlocked,
  },
])(
  'waits for the OAuth session before routing a $name',
  async ({ profile, destination, expected }) => {
    const route = routes.afterSocialSignIn(destination)
    if (typeof route === 'string') throw new Error('Expected a post-sign-in route with params')
    Object.assign(launchParams, route.params)
    session.authenticated = false
    session.profile = null
    await render()
    expect(redirect).not.toHaveBeenCalled()
    session.authenticated = true
    await render()
    expect(redirect).not.toHaveBeenCalled()
    expect(logout).not.toHaveBeenCalled()
    session.profile = { _id: 'signed-in-user', ...profile }
    await render()
    expect(redirect.mock.lastCall?.[0]).toEqual({ href: expected })
  },
)

it('still sends an ordinary signed-out launch to login', async () => {
  session.authenticated = false
  session.profile = null
  await render()
  expect(redirect.mock.lastCall?.[0]).toEqual({ href: routes.login() })
})
