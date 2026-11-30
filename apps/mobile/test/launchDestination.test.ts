import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { expect, it, vi } from 'vitest'
import SplashScreen from '../app/index'
import { routes } from '../lib/routes'

const { redirect, launchParams } = vi.hoisted(() => ({
  redirect: vi.fn((_props: { href: unknown }) => null),
  launchParams: { redirectTo: undefined as string | undefined },
}))

vi.mock('@bondfires/app', () => ({
  appActions: { setAuth: vi.fn() },
  appStore$: { hasSeenOnboarding: true },
  getLastLocation: () => ({ type: 'bondfire', bondfireId: 'previous-video' }),
  parsePersonalBondfireInvite: () => null,
  telemetry: { breadcrumb: vi.fn(), setUserId: vi.fn() },
}))
vi.mock('@legendapp/state/react', () => ({ useValue: () => true }))
vi.mock('convex/react', () => ({
  useQuery: () => ({ _id: 'signed-in-user' }),
  useConvex: () => ({}),
}))
vi.mock('expo-router', () => ({ Redirect: redirect, useLocalSearchParams: () => launchParams }))
vi.mock('../lib/socialAuth', () => ({
  registrationDestination: () => undefined,
  clearRegistrationDestination: vi.fn(),
}))
vi.mock('@bondfires/ui', () => ({}))
vi.mock('@bondfires/ui/icons', () => ({}))
vi.mock('react-native', () => ({}))
vi.mock('tamagui', () => ({}))

it('opens Home after watching a video, and honors an explicit launch destination', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  try {
    for (const destination of [undefined, routes.camps] as const) {
      launchParams.redirectTo = destination
      let screen: ReturnType<typeof create> | undefined
      await act(async () => {
        screen = create(createElement(SplashScreen))
      })
      expect(redirect.mock.lastCall?.[0]).toEqual({ href: destination ?? routes.feed })
      await act(async () => screen?.unmount())
    }
  } finally {
    vi.unstubAllGlobals()
  }
})
