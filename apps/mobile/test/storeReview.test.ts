import { createElement } from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SubscriptionPaywall } from '../../../packages/ui/src/SubscriptionPaywall'
import { AISettings, RecordingAIChoice } from '../components/AIConsent'

const mocks = vi.hoisted(() => ({
  useQuery: vi.fn(),
  save: vi.fn(),
  openURL: vi.fn(),
  alert: vi.fn(),
}))
vi.mock('convex/react', () => ({ useQuery: mocks.useQuery, useMutation: () => mocks.save }))
vi.mock('expo-router', () => ({ useRouter: () => ({}), useNavigation: () => ({}) }))
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: 'SafeAreaView' }))
vi.mock('react-native', () => ({
  StatusBar: 'StatusBar',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  Platform: { OS: 'ios' },
  Linking: { openURL: mocks.openURL },
  Alert: { alert: mocks.alert },
}))
vi.mock('@bondfires/app', () => ({ useAppThemeColors: () => ({ colors: {} }) }))
vi.mock('@bondfires/ui', () => ({ Button: 'Button', Spinner: 'Spinner', Text: 'Text' }))
vi.mock('../../../packages/ui/src/Button', () => ({ Button: 'Button' }))
vi.mock('../../../packages/ui/src/Spinner', () => ({ Spinner: 'Spinner' }))
vi.mock('../../../packages/ui/src/icons', () => ({
  Check: 'Check',
  Flame: 'Flame',
  Crown: 'Crown',
  Star: 'Star',
  Sparkles: 'Sparkles',
  X: 'X',
}))
vi.mock('tamagui', async () => {
  const { Fragment, createElement } = await import('react')
  return {
    Card: 'Card',
    Text: 'Text',
    XStack: 'XStack',
    YStack: 'YStack',
    Sheet: Object.assign(
      ({ children }: { children: React.ReactNode }) => createElement(Fragment, null, children),
      { Container: 'Container', Background: 'Background', Overlay: 'Overlay' },
    ),
  }
})

let renderer: ReturnType<typeof create>
beforeEach(() => {
  vi.clearAllMocks()
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(async () => {
  if (renderer) await act(async () => renderer.unmount())
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
})

it.each([true, false])(
  'asks before capture, stores the explicit choice (%s), and permits either answer',
  async (enabled) => {
    mocks.useQuery.mockReturnValue({ aiEnabled: null })
    const view = createElement(RecordingAIChoice, null, 'Recorder')
    await act(async () => {
      renderer = create(view)
    })
    const screen = JSON.stringify(renderer.toJSON())
    expect(screen).toContain('Cloudflare Workers AI')
    expect(screen).toContain('OpenRouter')
    expect(screen).not.toContain('Recorder')
    expect(mocks.save).not.toHaveBeenCalled()
    await act(async () =>
      renderer.root
        .findByProps({ children: enabled ? 'Allow AI processing' : 'Continue without AI' })
        .props.onPress(),
    )
    expect(mocks.save).toHaveBeenCalledWith({ enabled, version: 1 })
    mocks.useQuery.mockReturnValue({ aiEnabled: enabled })
    await act(async () => renderer.update(createElement(RecordingAIChoice, null, 'Recorder')))
    expect(renderer.toJSON()).toBe('Recorder')
  },
)

it('offers withdrawal and keeps the server choice visible on save failure', async () => {
  mocks.useQuery.mockReturnValue({ aiEnabled: true })
  mocks.save.mockRejectedValueOnce(new Error('Offline'))
  await act(async () => {
    renderer = create(createElement(AISettings))
  })
  await act(async () => renderer.root.findByProps({ children: 'Turn off AI' }).props.onPress())
  expect(mocks.save).toHaveBeenCalledWith({ enabled: false, version: 1 })
  expect(mocks.alert).toHaveBeenCalledOnce()
  expect(JSON.stringify(renderer.toJSON())).toContain('Turn off AI')
})

it('uses the available annual price and product, with legal links and restore accessible', async () => {
  const onPurchase = vi.fn()
  const onRestore = vi.fn()
  await act(async () => {
    renderer = create(
      createElement(SubscriptionPaywall, {
        open: true,
        onOpenChange: vi.fn(),
        currentTier: 'free',
        onPurchase,
        onRestore,
        isRestoring: false,
        isPurchasing: false,
        purchasingTier: null,
        lastError: null,
        tiers: [
          {
            tier: 'plus',
            displayName: 'Plus',
            description: 'Start a conversation',
            features: [],
            isCurrent: false,
            isFeatured: false,
            isAvailable: true,
            price: null,
            productId: 'monthly',
            annualProductId: 'annual',
            annualPrice: '€49,99',
          },
        ],
      }),
    )
  })
  const screen = JSON.stringify(renderer.toJSON())
  expect(screen).toContain('renew automatically')
  expect(screen).toContain('24 hours')
  expect(screen).toContain('€49,99')
  for (const link of renderer.root.findAllByProps({ accessibilityRole: 'link' }))
    link.props.onPress()
  expect(mocks.openURL).toHaveBeenCalledWith('https://bondfires.org/privacy')
  expect(mocks.openURL).toHaveBeenCalledWith('https://bondfires.org/terms')
  renderer.root
    .findByProps({ accessibilityLabel: 'Restore subscription purchases' })
    .props.onPress()
  expect(onRestore).toHaveBeenCalledOnce()
  renderer.root.findByType('Button').props.onPress()
  expect(onPurchase).toHaveBeenCalledWith('plus', 'annual')
})
