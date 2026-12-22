import type { Doc, Id } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import { throwUserError } from './errors'

// Bump when the data, recipients or purpose of optional AI sharing changes.
export const AI_CONSENT_VERSION = 1

export function aiGrant(user: Doc<'users'> | null) {
  const choice = user?.aiConsent
  return choice?.enabled && choice.version === AI_CONSENT_VERSION && !user?.accountDeletionStatus
    ? choice.revision
    : undefined
}

export function permitsRecordingAI(
  owner: Doc<'users'> | null,
  recording: Doc<'segmentRecordings'>,
  video: Doc<'bondfires'> | Doc<'bondfireVideos'>,
) {
  return (
    recording.aiConsentRevision !== undefined &&
    recording.aiConsentRevision === aiGrant(owner) &&
    owner?._id === recording.userId &&
    video.userId === recording.userId &&
    recording.status === 'ready' &&
    video.segmentRecordingId === recording._id &&
    (recording.responseId ?? recording.bondfireId) === video._id &&
    video.moderationStatus !== 'removed'
  )
}

export const CURRENT_TERMS_VERSION = '2026-08-31'
export const CURRENT_COMMUNITY_GUIDELINES_VERSION = '2026-08-31'

type DbCtx = QueryCtx | MutationCtx

export function hasCurrentLegalAcceptance(user: Doc<'users'> | null): boolean {
  return (
    !!user &&
    user.acceptedTermsVersion === CURRENT_TERMS_VERSION &&
    user.acceptedCommunityGuidelinesVersion === CURRENT_COMMUNITY_GUIDELINES_VERSION
  )
}

export async function requireUgcPermission(ctx: DbCtx, userId: Id<'users'>) {
  const user = await ctx.db.get(userId)
  if (!user) throwUserError('User not found')
  if (user.moderationStatus === 'suspended') {
    throwUserError('Your account is suspended from posting. Contact safety@bondfires.org.')
  }
  if (!hasCurrentLegalAcceptance(user)) {
    throwUserError('Accept the current Terms and Community Guidelines before posting')
  }
  return user
}

export function initialModerationStatus(
  camp: Doc<'camps'> | null,
  personalCamp: boolean,
): 'pending_review' | 'approved' {
  // Publicly discoverable UGC is held for human review. Invite-only and Hearth
  // content stays private-by-membership and is immediately available to its
  // intended participants, while remaining reportable and blockable.
  if (!personalCamp && camp && (camp.access === 'open' || camp.access === 'approval')) {
    return 'pending_review'
  }
  return 'approved'
}

export function isModeratedContentVisible(
  status: 'pending_review' | 'approved' | 'removed' | undefined,
  args: { isOwner: boolean; isAdmin: boolean },
) {
  if (status === 'removed') return args.isOwner || args.isAdmin
  if (status === 'pending_review') return args.isOwner || args.isAdmin
  return true
}
