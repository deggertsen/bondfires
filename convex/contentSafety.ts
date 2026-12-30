import type { Doc, Id } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import { throwUserError } from './errors'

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
  _camp: Doc<'camps'> | null,
  _personalCamp: boolean,
): 'approved' {
  // Moderation is currently report-driven: UGC publishes immediately and no
  // pre-publication hold is applied, regardless of camp access level. This
  // stays a single seam so a pre-publication queue can be reintroduced by
  // access level later without touching every write path.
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
