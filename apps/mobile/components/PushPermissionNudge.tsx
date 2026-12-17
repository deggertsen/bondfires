import {
  appSessionStore$,
  appStore$,
  freeUpgradeStore$,
  hasRecordedVideo,
  subscriptionStore$,
} from '@bondfires/app'
import { useValue } from '@legendapp/state/react'
import { useQuery } from 'convex/react'
import { usePathname } from 'expo-router'
import { useState } from 'react'
import { api } from '../../../convex/_generated/api'
import { isCommunityAcceptanceGateOpen } from './CommunityAcceptanceGate'
import { MissedActivitySheet } from './MissedActivitySheet'
import { PushPrimerSheet } from './PushPrimerSheet'
import { isCreateRoute } from './UploadStatusLayout'

interface PushPermissionNudgeProps {
  /** Session "Not now" state of the CommunityAcceptanceGate, owned by the main layout. */
  communityGateDismissed: boolean
}

/**
 * Global push permission nudge for signed-in users who have not granted OS
 * notification permission. The finished-recording screen asks once, right
 * after a recording; this asks again on the feed in later app sessions, so a
 * user who said "Not now" there is asked once per session until they turn
 * notifications on.
 *
 * Waits until the user has recorded a video, so the ask comes when they have
 * something to hear back about. Decides only *when* the moment is right: it
 * stays out of the way of the other global surfaces and of the create/recording
 * route. PushPrimerSheet owns device, permission and once-per-session
 * eligibility.
 *
 * Also hosts the missed-push digest (MissedActivitySheet), which goes first:
 * the primer waits until the digest has decided, and a digest that opens takes
 * the session's push-sheet slot. The digest does not wait for a recording —
 * anyone can miss a push.
 */
export function PushPermissionNudge({ communityGateDismissed }: PushPermissionNudgeProps) {
  const pathname = usePathname()
  const acceptanceStatus = useQuery(api.legal.getAcceptanceStatus)
  const user = useQuery(api.users.current)
  const sessionStartedAt = useValue(appSessionStore$.startedAt)
  const notificationsEnabled = useValue(appStore$.preferences.notificationsEnabled)
  // An OS-level revocation flips the preference off itself — the feed nudge
  // must stay reachable as the recovery path in that case.
  const osRevoked = useValue(appStore$.pushPrimer.osRevoked)
  const isPaywallVisible = useValue(subscriptionStore$.isPaywallVisible)
  const isExplainerVisible = useValue(freeUpgradeStore$.isExplainerVisible)

  // Wait for the acceptance status so the nudge cannot open just before the gate does.
  const communityGatePending =
    !acceptanceStatus || isCommunityAcceptanceGateOpen(acceptanceStatus, communityGateDismissed)
  const surfaceBlocked =
    communityGatePending || isPaywallVisible || isExplainerVisible || isCreateRoute(pathname)

  return (
    <SessionPushSheets
      // A new session remounts both sheets so they re-check eligibility.
      key={sessionStartedAt}
      digestTrigger={!!user && !surfaceBlocked}
      primerTrigger={
        (notificationsEnabled || osRevoked) && hasRecordedVideo(user) && !surfaceBlocked
      }
    />
  )
}

function SessionPushSheets({
  digestTrigger,
  primerTrigger,
}: {
  digestTrigger: boolean
  primerTrigger: boolean
}) {
  const [digestResolved, setDigestResolved] = useState(false)
  return (
    <>
      <MissedActivitySheet trigger={digestTrigger} onResolved={() => setDigestResolved(true)} />
      <PushPrimerSheet context="feed" trigger={primerTrigger && digestResolved} />
    </>
  )
}
