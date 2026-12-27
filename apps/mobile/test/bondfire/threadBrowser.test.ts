import { createElement, useState } from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Id } from '../../../../convex/_generated/dataModel'
import { ThreadBrowser } from '../../app/(main)/bondfire/_components/ThreadBrowser'
import type {
  BondfireVideoItem,
  ThreadParticipant,
} from '../../app/(main)/bondfire/_lib/bondfireDetailHelpers'
import { getThreadCatchUp } from '../../app/(main)/bondfire/_lib/threadCatchUp'

vi.mock('@bondfires/ui', () => ({
  Button: 'Button',
  ReactionChip: 'ReactionChip',
  Text: 'Text',
  UserAvatar: 'UserAvatar',
}))
vi.mock('@bondfires/ui/icons', () => ({
  Bell: 'Bell',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Flame: 'Flame',
  Share2: 'Share2',
}))
vi.mock('@bondfires/app', async () => {
  const { observable } = await import('@legendapp/state')
  return { appStore$: observable({ userId: undefined }) }
})
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('tamagui', async () => {
  const { createElement } = await import('react')
  return {
    XStack: 'XStack',
    YStack: 'YStack',
    Sheet: Object.assign((props: Record<string, unknown>) => createElement('Sheet', props), {
      Container: 'Container',
      Background: 'Background',
      Handle: 'Handle',
      Overlay: 'Overlay',
    }),
  }
})
vi.mock('react-native', async () => {
  const { createElement } = await import('react')
  return {
    Pressable: 'Pressable',
    FlatList: ({
      data,
      renderItem,
      ...props
    }: {
      data: { key: string }[]
      renderItem: (args: { item: { key: string } }) => React.ReactNode
    }) =>
      createElement(
        'FlatList',
        props,
        data.map((item) =>
          createElement('Row', { key: item.key, rowKey: item.key }, renderItem({ item })),
        ),
      ),
  }
})

const videos: BondfireVideoItem[] = [true, true, true, false, false].map(
  (watchedByViewer, index) => ({
    key: `video-${index}`,
    videoOwnerId: 'owner' as Id<'users'>,
    creatorName: 'Creator',
    isMainVideo: index === 0,
    isLive: false,
    createdAt: 1000,
    watchedByViewer,
    url: null,
  }),
)
const arrival = getThreadCatchUp(videos, 4)
const acknowledged = vi.fn()
const loadOlder = vi.fn()
const selectVideo = vi.fn()
function Harness({
  currentVideoIndex = 4,
  catchUp = arrival,
  hasOlder = false,
  loadingOlder = false,
  videoItemsOverride,
  canRespondOverride = false,
  canShareOverride = false,
  participants: participantsOverride,
}: {
  currentVideoIndex?: number
  catchUp?: ReturnType<typeof getThreadCatchUp>
  hasOlder?: boolean
  loadingOlder?: boolean
  videoItemsOverride?: BondfireVideoItem[]
  canRespondOverride?: boolean
  canShareOverride?: boolean
  participants?: ThreadParticipant[]
}) {
  const [pending, setPending] = useState(true)
  return createElement(ThreadBrowser, {
    title: 'Thread',
    hasOlderResponses: hasOlder,
    loadingOlderResponses: loadingOlder,
    onLoadOlderResponses: loadOlder,
    videoItems: videoItemsOverride ?? videos,
    currentVideoIndex,
    catchUp,
    catchUpAutoOpenPending: pending,
    onCatchUpAutoOpened: () => {
      acknowledged()
      setPending(false)
    },
    participants: participantsOverride,
    processingCount: 0,
    canRespond: canRespondOverride,
    canShare: canShareOverride,
    onSelectVideo: selectVideo,
    onRespond: vi.fn(),
    onShare: vi.fn(),
  })
}

async function signIn(viewer: Id<'users'>) {
  const { appStore$ } = await import('@bondfires/app')
  appStore$.userId.set(viewer)
}

describe('thread browser turn label', () => {
  let renderer: ReturnType<typeof create>
  const scrollToOffset = vi.fn()
  const text = (value: string) =>
    renderer.root
      .findAllByType('Text')
      .find((node: { props: { children: unknown } }) => node.props.children === value)

  const otherLast = videos.map((video, index) => ({
    ...video,
    videoOwnerId: (index === videos.length - 1 ? 'other' : 'owner') as Id<'users'>,
  }))
  const viewerLast = otherLast.slice(0, -1).concat({
    ...otherLast[otherLast.length - 1],
    videoOwnerId: 'viewer' as Id<'users'>,
  })
  const participants = (ids: string[]) =>
    ids.map(
      (id) =>
        ({
          user: { _id: id, displayName: id === 'other' ? 'Other Person' : undefined },
          latestAt: 1,
          videoCount: 1,
          isPinned: false,
        }) as unknown as ThreadParticipant,
    )

  beforeEach(async () => {
    vi.useFakeTimers()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await signIn('viewer' as Id<'users'>)
    await act(async () => {
      renderer = create(createElement(Harness), {
        createNodeMock: () => ({ scrollToOffset }),
      })
    })
  })
  afterEach(async () => {
    await act(async () => renderer.unmount())
    await signIn(undefined as unknown as Id<'users'>)
    vi.useRealTimers()
  })

  it('asks the viewer when the other person spoke last', async () => {
    await act(async () =>
      renderer.update(
        createElement(Harness, {
          videoItemsOverride: otherLast,
          canRespondOverride: true,
          participants: participants(['owner', 'other', 'viewer']),
        }),
      ),
    )
    expect(text('Your turn')).toBeDefined()
  })

  it('names the turn only for a one-to-one thread the viewer spoke last', async () => {
    await act(async () =>
      renderer.update(
        createElement(Harness, {
          videoItemsOverride: viewerLast,
          canRespondOverride: true,
          participants: participants(['owner', 'other', 'viewer']),
        }),
      ),
    )
    expect(text("Other's turn")).toBeUndefined()
    await act(async () =>
      renderer.update(
        createElement(Harness, {
          videoItemsOverride: viewerLast,
          canRespondOverride: true,
          participants: participants(['other', 'viewer']),
        }),
      ),
    )
    expect(text("Other's turn")).toBeDefined()
  })

  it('stays plain when the viewer cannot respond and no one is waiting on them', async () => {
    await act(async () =>
      renderer.update(
        createElement(Harness, {
          videoItemsOverride: otherLast,
          canRespondOverride: false,
          canShareOverride: true,
          participants: participants(['owner', 'other', 'viewer']),
        }),
      ),
    )
    expect(text('Your turn')).toBeUndefined()
    expect(text("Other's turn")).toBeUndefined()
  })

  it('shows a plain bar without a signed-in viewer', async () => {
    await act(async () => renderer.unmount())
    await signIn(undefined as unknown as Id<'users'>)
    await act(async () => {
      renderer = create(
        createElement(Harness, {
          videoItemsOverride: otherLast,
          canRespondOverride: true,
          participants: participants(['owner', 'other', 'viewer']),
        }),
        { createNodeMock: () => ({ scrollToOffset }) },
      )
    })
    expect(text('Your turn')).toBeUndefined()
    expect(text("Other's turn")).toBeUndefined()
  })
})

describe('ThreadBrowser catch-up interactions', () => {
  let renderer: ReturnType<typeof create>
  const scrollToOffset = vi.fn()
  const sheet = () => renderer.root.findByType('Sheet')
  const text = (value: string) =>
    renderer.root
      .findAllByType('Text')
      .find((node: { props: { children: unknown } }) => node.props.children === value)
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    await act(async () => {
      renderer = create(createElement(Harness), {
        createNodeMock: () => ({ scrollToOffset }),
      })
    })
  })
  afterEach(async () => {
    await act(async () => renderer.unmount())
    vi.useRealTimers()
  })

  it('loads older responses with the existing Show vocabulary, disables while loading, and disappears at the end', async () => {
    await act(async () => renderer.update(createElement(Harness, { hasOlder: true })))
    const olderButton = () =>
      renderer.root
        .findAllByType('Pressable')
        .find(
          (node: { props: { accessibilityLabel?: string } }) =>
            node.props.accessibilityLabel === 'See older responses',
        )
    expect(renderer.root.findAllByType('Row')[0].children[0].props.accessibilityLabel).toBe(
      'See older responses',
    )
    await act(async () => olderButton().props.onPress())
    expect(loadOlder).toHaveBeenCalledTimes(1)
    await act(async () =>
      renderer.update(createElement(Harness, { hasOlder: true, loadingOlder: true })),
    )
    expect(olderButton().props.disabled).toBe(true)
    expect(text('Loading…')).toBeDefined()
    await act(async () => renderer.update(createElement(Harness, { hasOlder: false })))
    expect(olderButton()).toBeUndefined()
  })

  it('opens once and stays dismissed through playback updates', async () => {
    expect(sheet().props.open).toBe(false)
    await act(async () => vi.advanceTimersByTime(350))
    expect(sheet().props.open).toBe(true)
    expect(acknowledged).toHaveBeenCalledTimes(1)
    await act(async () => sheet().props.onOpenChange(false))
    await act(async () => renderer.update(createElement(Harness, { currentVideoIndex: 3 })))
    await act(async () => vi.advanceTimersByTime(1000))
    expect(sheet().props.open).toBe(false)
  })

  it('does not reopen after manual open and dismissal during the arrival delay', async () => {
    const bar = renderer.root
      .findAllByType('Pressable')
      .find(
        (node: { props: { style?: { position?: string } } }) =>
          node.props.style?.position === 'absolute',
      )
    await act(async () => bar.props.onPress())
    await act(async () => sheet().props.onOpenChange(false))
    await act(async () => vi.advanceTimersByTime(1000))
    expect(sheet().props.open).toBe(false)
    expect(acknowledged).toHaveBeenCalledTimes(1)
  })

  it('reveals the playing row and prevents Hide from folding it away', async () => {
    await act(async () => renderer.update(createElement(Harness, { currentVideoIndex: 1 })))
    expect(text('NOW')).toBeDefined()
    expect(text('Hide')).toBeUndefined()
    expect(renderer.root.findAllByType('Row')).toHaveLength(7)
    expect(renderer.root.findByType('FlatList').props).not.toHaveProperty('stickyHeaderIndices')
    await act(async () => renderer.update(createElement(Harness, { currentVideoIndex: 4 })))
    expect(text('Show')).toBeDefined()
  })

  it('resets a manually expanded fold on a new arrival in the same thread', async () => {
    await act(async () => text('Show').parent.parent.props.onPress())
    expect(text('Hide')).toBeDefined()
    await act(async () =>
      renderer.update(createElement(Harness, { catchUp: getThreadCatchUp(videos, 3) })),
    )
    expect(text('Show')).toBeDefined()
  })

  it.each([false, true])(
    'expands and hides non-sticky history without losing rows or scroll position (hasOlder=%s)',
    async (hasOlder) => {
      await act(async () => renderer.update(createElement(Harness, { hasOlder })))
      // Let the arrival open and settle before testing user-driven scrolling.
      await act(async () => vi.advanceTimersByTime(350))
      await act(async () => vi.advanceTimersByTime(60))
      expect(sheet().props.open).toBe(true)
      const list = () => renderer.root.findByType('FlatList')
      const row = (key: string) =>
        renderer.root
          .findAllByType('Row')
          .find((node: { props: { rowKey: string } }) => node.props.rowKey === key)
      const rowKeys = () =>
        renderer.root
          .findAllByType('Row')
          .map((node: { props: { rowKey: string } }) => node.props.rowKey)
      const olderKeys = hasOlder ? ['load-older'] : []
      const foldedKeys = [...olderKeys, 'earlier', 'new-label', 'video-3', 'video-4']
      expect(rowKeys()).toEqual(foldedKeys)

      // Repeat the insert/remove cycle that triggered the native crash.
      for (let cycle = 0; cycle < 2; cycle++) {
        await act(async () => row('earlier').findByType('Pressable').props.onPress())
        expect(text('Hide')).toBeDefined()
        expect(list().props).not.toHaveProperty('stickyHeaderIndices')
        expect(rowKeys()).toEqual([
          ...olderKeys,
          'earlier',
          'video-0',
          'video-1',
          'video-2',
          'new-label',
          'video-3',
          'video-4',
        ])
        await act(async () => list().props.onContentSizeChange())
        // Header (32), optional older-page row (54), then one watched row
        // (54): the newest two watched videos sit just above the new section.
        expect(scrollToOffset).toHaveBeenLastCalledWith({
          offset: (hasOlder ? 54 : 0) + 32 + 54,
          animated: false,
        })
        await act(async () => row('video-1').findByType('Pressable').props.onPress())
        expect(selectVideo).toHaveBeenLastCalledWith(1)

        await act(async () => row('earlier').findByType('Pressable').props.onPress())
        expect(text('Hide')).toBeUndefined()
        expect(rowKeys()).toEqual(foldedKeys)
        await act(async () => list().props.onContentSizeChange())
        expect(scrollToOffset).toHaveBeenLastCalledWith({ offset: 0, animated: false })
        expect(loadOlder).not.toHaveBeenCalled()
      }
    },
  )
})

describe('ThreadBrowser list position', () => {
  // A fully watched thread opens on its most recent video.
  const watchedThread: BondfireVideoItem[] = Array.from({ length: 12 }, (_, index) => ({
    ...videos[0],
    key: `watched-${index}`,
    isMainVideo: index === 0,
    watchedByViewer: true,
  }))
  const lastIndex = watchedThread.length - 1
  const compactRowHeight = 54

  it('keeps the closed list on the most recent video so the menu opens at the bottom', async () => {
    const scrollToOffset = vi.fn()
    let renderer: ReturnType<typeof create> | undefined
    await act(async () => {
      renderer = create(
        createElement(ThreadBrowser, {
          title: 'Thread',
          hasOlderResponses: false,
          loadingOlderResponses: false,
          onLoadOlderResponses: vi.fn(),
          videoItems: watchedThread,
          currentVideoIndex: lastIndex,
          catchUp: getThreadCatchUp(watchedThread, lastIndex),
          catchUpAutoOpenPending: false,
          onCatchUpAutoOpened: vi.fn(),
          processingCount: 0,
          canRespond: false,
          canShare: false,
          onSelectVideo: vi.fn(),
          onRespond: vi.fn(),
          onShare: vi.fn(),
        }),
        { createNodeMock: () => ({ scrollToOffset }) },
      )
    })
    const sheet = renderer?.root.findByType('Sheet')
    expect(sheet?.props.open).toBe(false)
    expect(scrollToOffset).toHaveBeenLastCalledWith({
      offset: lastIndex * compactRowHeight - compactRowHeight * 1.5,
      animated: false,
    })
    await act(async () => renderer?.unmount())
  })
})
