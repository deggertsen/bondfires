import { useAppThemeColors } from '@bondfires/app'
import { Button, Spinner, Text } from '@bondfires/ui'
import { useMutation, useQuery } from 'convex/react'
import { useNavigation, useRouter } from 'expo-router'
import { type ReactNode, useState } from 'react'
import { Alert, Linking, ScrollView, StatusBar } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { YStack } from 'tamagui'
import { api } from '../../../convex/_generated/api'
import { goBackOrReplace } from '../lib/navigation'
import { routes } from '../lib/routes'

// This version identifies the disclosure the member actually saw. Never echo
// the latest server version when an older client is asking for permission.
const DISCLOSURE_VERSION = 1

function AIChoice({ enabled }: { enabled: boolean | null }) {
  const setConsent = useMutation(api.legal.setAIConsent)
  const [saving, setSaving] = useState(false)
  const firstChoice = enabled === null
  async function save(next: boolean) {
    setSaving(true)
    try {
      await setConsent({ enabled: next, version: DISCLOSURE_VERSION })
    } catch {
      Alert.alert('Could not save your AI preference', 'Check your connection and try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <YStack gap={14}>
      <Text fontSize={firstChoice ? 24 : 17} fontWeight="700" accessibilityRole="header">
        {firstChoice
          ? 'Allow AI captions and summaries?'
          : `AI captions and summaries · ${enabled ? 'On' : 'Off'}`}
      </Text>
      <Text>
        If you allow this, we send video and audio from new uploads to Cloudflare Workers AI for
        captions. We send transcript text and summaries to OpenRouter and its AI providers for
        summaries, tags and conversation titles.
      </Text>
      <Text>
        This includes replies and private Hearth videos. People who can view the conversation may
        see the results. You can record and share with AI off.
      </Text>
      <Text color="placeholderColor" fontSize={14}>
        Change this anytime in Profile → Safety &amp; legal. Turning AI off stops new requests.
        Requests already sent may finish and existing results stay visible.
      </Text>
      <Button
        variant="ghost"
        accessibilityRole="link"
        onPress={() => Linking.openURL('https://bondfires.org/privacy')}
      >
        Privacy Policy
      </Button>
      <Button variant="outline" disabled={saving} onPress={() => save(!enabled)}>
        {enabled ? 'Turn off AI' : 'Allow AI processing'}
      </Button>
      {firstChoice ? (
        <Button variant="outline" disabled={saving} onPress={() => save(false)}>
          Continue without AI
        </Button>
      ) : null}
      {saving ? <Spinner /> : null}
    </YStack>
  )
}

export function AISettings() {
  const status = useQuery(api.legal.getAcceptanceStatus)
  return status?.aiEnabled === undefined ? null : <AIChoice enabled={status.aiEnabled} />
}

/** Ask before mounting the camera, once per account and disclosure version. */
export function RecordingAIChoice({ children }: { children: ReactNode }) {
  const status = useQuery(api.legal.getAcceptanceStatus)
  const router = useRouter()
  const navigation = useNavigation()
  const { colors, statusBarStyle } = useAppThemeColors()
  if (status === undefined)
    return (
      <YStack flex={1} justifyContent="center" backgroundColor="background">
        <Spinner />
      </YStack>
    )
  if (status?.aiEnabled !== null) return children
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
      <StatusBar barStyle={statusBarStyle} />
      <ScrollView contentContainerStyle={{ flexGrow: 1, justifyContent: 'center' }}>
        <YStack padding={24} gap={12} maxWidth={560} width="100%" alignSelf="center">
          <AIChoice enabled={null} />
          <Button variant="ghost" onPress={() => goBackOrReplace(router, navigation, routes.feed)}>
            Go back
          </Button>
        </YStack>
      </ScrollView>
    </SafeAreaView>
  )
}
