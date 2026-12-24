import { paginationOptsValidator } from 'convex/server'
import { v } from 'convex/values'
import { internal } from './_generated/api'
import type { Doc, Id } from './_generated/dataModel'
import type { MutationCtx, QueryCtx } from './_generated/server'
import { internalMutation, mutation, query } from './_generated/server'
import { enforceInviteAttemptLimit } from './abuseLimits'
import {
  type AgeBand,
  type AgeProfile,
  assertUserAgeBand,
  assertUserCanAccessCamp,
  getCampAgeBand,
  getUserAgeBand,
  getUserMaximumAge,
  getUserMinimumAge,
  isUserEligibleForCamp,
} from './agePolicy'
import { auth } from './auth'
import { burnKindlingForCamp } from './campKindling'
import { isCampVisibleStatus, isOwnerManageableCampStatus } from './campLifecycle'
import type { SubscriptionTier } from './entitlements'
import {
  assertCanCreatePrivateCamp,
  assertCanCreatePublicCamp,
  getEntitlementSubscriptionTier,
  getTierMaxVideoDurationMs,
  PAID_TIERS,
  TIER_RANK,
} from './entitlements'
import { throwUserError, withUserFacingErrors } from './errors'
import { deleteBondfireInviteArtifacts } from './inviteArtifacts'
import {
  findReusableInviteCode,
  generateAndInsertInviteCode,
  isInviteCodeClaimable,
  normalizeInviteCode,
} from './inviteCodes'
import {
  buildCampDetailsPatch,
  buildCampRules,
  buildVisibilityPatch,
  isPublicAccess,
  PRIVATE_CAMP_DEFAULT_GUIDELINES,
  PRIVATE_CAMP_THEME,
} from './lib/campSettingsPolicy'
import { boundedInteger } from './lib/queryBounds'
import { cancelSegmentMedia } from './lib/segmentMediaCleanup'
import { isAppleSandboxAccount } from './lib/storeBillingPolicy'
import { deleteThreadMemberships } from './lib/threadMembership'
import { isEitherUserBlocked } from './userSafety'

type CampAccess = 'open' | 'approval' | 'invite'
type CampGender = 'male' | 'female' | 'any'
export type CampAccessVisibilityMode = 'hide' | 'gate'
export type CampVisibilityDeniedReason =
  | 'age_group'
  | 'wrong_gender'
  | 'tier_too_low'
  | 'underage'
  | 'invite_only'
export type CampVisibilityResult = {
  visible: boolean
  accessDeniedReason?: string
  accessDeniedCode?: CampVisibilityDeniedReason
}

/** Join-eligibility evaluation result. */
type CampJoinResult = {
  canJoin: boolean
  reason:
    | 'ok'
    | 'wrong_gender'
    | 'age_group'
    | 'tier_too_low'
    | 'underage'
    | 'invite_only'
    | 'approval_required'
    | 'banned'
    | 'already_member'
    | 'already_pending'
    | 'rejected_cooldown'
    | 'not_found'
    | 'private'
}

const JOIN_DENIED_MESSAGES: Partial<Record<CampJoinResult['reason'], string>> = {
  age_group: 'This camp is only available to members in a different age group',
  wrong_gender: 'This camp is limited to members who match its gender setting',
  tier_too_low: 'Your subscription tier is too low to join this camp',
  underage: 'You do not meet the age requirement for this camp',
  invite_only: 'This camp requires an invite',
  banned: 'You cannot join this camp',
  already_member: 'You are already a member of this camp',
  already_pending: 'You already have a pending request for this camp',
  rejected_cooldown:
    'Your previous request was denied. You can try again after the cooldown period.',
  private: 'This is a private camp',
}

/** Cooldown duration for re-applying after rejection (30 days in ms). */
const REJECTION_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000
const CAMP_PAGE_DEFAULT = 40
const CAMP_PAGE_MAX = 100
const LEGACY_CAMP_LIST_MAX = 200
const LEGACY_CAMP_SCAN_MAX = 500
const USER_MEMBERSHIP_READ_MAX = 500

type CampSeed = {
  slug: string
  name: string
  theme: string
  purpose: string
  icon: string
  color: string
  defaultPrompt: string
  gender: CampGender
  ageBand?: AgeBand
  crisisBroadcast?: boolean
  welcomeBroadcast?: boolean
  requiresTradeTags?: boolean
  advisoryGuidelines: readonly string[]
}

const MINIMUM_TIER_REASON: Record<SubscriptionTier, string> = {
  free: 'Requires free tier',
  plus: 'Requires Plus tier',
  premium: 'Requires Premium tier',
  pro: 'Requires Pro tier',
}

const roleValidator = v.union(v.literal('owner'), v.literal('moderator'), v.literal('member'))
const memberStatusValidator = v.union(
  v.literal('pending'),
  v.literal('active'),
  v.literal('banned'),
  v.literal('rejected'),
)
const accessValidator = v.union(v.literal('open'), v.literal('approval'), v.literal('invite'))
const accessVisibilityModeValidator = v.union(v.literal('hide'), v.literal('gate'))

const ALL_TIERS: readonly SubscriptionTier[] = ['free', 'plus', 'premium', 'pro']

/**
 * Max video duration enforced by the built-in launch camps.
 * Tier limits still apply on top of this, so the effective cap is the lower
 * of the camp rule and the member's tier limit.
 */
const LAUNCH_CAMP_MAX_VIDEO_DURATION_MS = 5 * 60 * 1000

const BASE_LAUNCH_CAMPS = [
  {
    slug: 'welcome-fires',
    name: 'Welcome Fires',
    theme: 'Arrival',
    purpose: 'First sparks, introductions, and orientation for new members.',
    icon: 'flame',
    color: '#F97316',
    defaultPrompt: 'Tell the camp who you are and what brought you to Bondfires.',
    welcomeBroadcast: true,
    advisoryGuidelines: [
      'Keep it brief, warm, and specific.',
      'Welcome first-time sparkers generously.',
    ],
  },
  {
    slug: 'victory-fires',
    name: 'Victory Fires',
    theme: 'Wins',
    purpose: 'A place to mark progress, celebrate wins, and let the camp witness momentum.',
    icon: 'trophy',
    color: '#EAB308',
    defaultPrompt: 'What win is worth marking today?',
    advisoryGuidelines: ['Name the win clearly.', 'Share what it cost or what changed.'],
  },
  {
    slug: 'signal-fires',
    name: 'Signal Fires',
    theme: 'Crisis Support',
    purpose: 'Urgent support when someone needs the camp to gather quickly.',
    icon: 'signal',
    color: '#DC2626',
    defaultPrompt: 'What do you need the camp to know right now?',
    crisisBroadcast: true,
    advisoryGuidelines: [
      'Use this camp for real support needs, not general updates.',
      'Respond with care, presence, and practical next steps.',
    ],
  },
  {
    slug: 'the-forge',
    name: 'The Forge',
    theme: 'Accountability',
    purpose: 'Goals, commitments, discipline, and the work of becoming sharper.',
    icon: 'hammer',
    color: '#EA580C',
    defaultPrompt: 'What are you committing to, and what will prove it happened?',
    advisoryGuidelines: [
      'Be specific about the commitment.',
      'Follow up with evidence, not vibes.',
    ],
  },
  {
    slug: 'the-trading-post',
    name: 'The Trading Post',
    theme: 'Needs and Offers',
    purpose: 'Requests, offers, resources, and practical help across the camp.',
    icon: 'handshake',
    color: '#059669',
    defaultPrompt: 'Are you bringing a need or an offer?',
    requiresTradeTags: true,
    advisoryGuidelines: ['Use need/offer tags.', 'Be clear about what action would help.'],
  },
  {
    slug: 'the-raise',
    name: 'The Raise',
    theme: 'Fatherhood',
    purpose: 'Fatherhood, parenting, and the work of raising children well.',
    icon: 'users',
    color: '#2563EB',
    defaultPrompt: 'What part of fatherhood are you carrying today?',
    advisoryGuidelines: ['Protect family privacy.', 'Share from your own seat first.'],
  },
  {
    slug: 'the-pursuit',
    name: 'The Pursuit',
    theme: 'Dating',
    purpose: 'Dating toward long-term partnership with honesty and maturity.',
    icon: 'heart',
    color: '#DB2777',
    defaultPrompt: 'What are you learning about pursuit, partnership, or readiness?',
    advisoryGuidelines: [
      'No objectifying language.',
      'Speak with respect for the person who is not in the room.',
    ],
  },
  {
    slug: 'the-castle',
    name: 'The Castle',
    theme: 'Marriage',
    purpose: 'Marriage, commitment, repair, partnership, and home life.',
    icon: 'castle',
    color: '#7C3AED',
    defaultPrompt: 'What does your marriage or long-term commitment need from you?',
    advisoryGuidelines: [
      'Honor your spouse or partner in how you speak.',
      'Do not turn conflict into spectacle.',
    ],
  },
  {
    slug: 'the-tempering',
    name: 'The Tempering',
    theme: 'Discipline and Recovery',
    purpose: 'Recovery, discipline, temptation, relapse prevention, and resilience.',
    icon: 'shield',
    color: '#0F766E',
    defaultPrompt: 'Where are you being tempered right now?',
    advisoryGuidelines: [
      'No graphic detail that could pull someone else backward.',
      'Name support needs plainly.',
    ],
  },
] as const

const TEEN_LAUNCH_CAMPS: CampSeed[] = [
  {
    slug: 'teen-welcome-fires',
    name: 'Teen Welcome Fires',
    theme: 'Arrival',
    purpose: 'A 13–17 community for introductions, orientation, and finding your people.',
    icon: 'flame',
    color: '#F97316',
    defaultPrompt: 'What should this camp know about you and what brought you here?',
    gender: 'any',
    ageBand: 'teen',
    welcomeBroadcast: true,
    advisoryGuidelines: [
      'Protect personal information such as your school, address, and exact location.',
      'Be welcoming and tell a trusted adult if an interaction feels unsafe.',
    ],
  },
  {
    slug: 'teen-victory-fires',
    name: 'Teen Victory Fires',
    theme: 'Wins',
    purpose: 'A 13–17 community for celebrating progress, creativity, school, sports, and life.',
    icon: 'trophy',
    color: '#EAB308',
    defaultPrompt: 'What win, big or small, are you proud of today?',
    gender: 'any',
    ageBand: 'teen',
    advisoryGuidelines: [
      'Celebrate without sharing identifying school or location details.',
      'Encourage effort and growth; do not compare or pressure others.',
    ],
  },
  {
    slug: 'teen-support-fires',
    name: 'Teen Support Fires',
    theme: 'Peer Support',
    purpose: 'A 13–17 community for age-appropriate encouragement and everyday challenges.',
    icon: 'shield',
    color: '#0F766E',
    defaultPrompt: 'What support or encouragement would help today?',
    gender: 'any',
    ageBand: 'teen',
    advisoryGuidelines: [
      'This camp is not emergency or professional support; contact a trusted adult in a crisis.',
      'Do not ask for or share private contact, school, or location information.',
    ],
  },
  {
    slug: 'rising-kings',
    name: 'Rising Kings',
    theme: "Guys' Club",
    purpose:
      'A 13–17 room for guys to hang out, celebrate wins, and talk through hard days — just the guys.',
    icon: 'crown',
    color: '#1E3A8A',
    defaultPrompt: "What's on your mind, and what would the guys here get?",
    gender: 'male',
    ageBand: 'teen',
    advisoryGuidelines: [
      'Keep what is shared here in the room — this camp is for the guys only.',
      'Protect personal information such as your school, address, and exact location.',
      'This camp is not emergency or professional support; contact a trusted adult in a crisis.',
    ],
  },
  {
    slug: 'rising-queens',
    name: 'Rising Queens',
    theme: "Girls' Club",
    purpose:
      'A 13–17 room for girls to hang out, celebrate wins, and talk through hard days — just the girls.',
    icon: 'crown',
    color: '#7E22CE',
    defaultPrompt: "What's on your mind, and what would the girls here get?",
    gender: 'female',
    ageBand: 'teen',
    advisoryGuidelines: [
      'Keep what is shared here in the room — this camp is for the girls only.',
      'Protect personal information such as your school, address, and exact location.',
      'This camp is not emergency or professional support; contact a trusted adult in a crisis.',
    ],
  },
]

function variantName(baseName: string, gender: Exclude<CampGender, 'any'>) {
  return [baseName, ' (', gender === 'male' ? 'Men' : 'Women', ')'].join('')
}

function variantSlug(baseSlug: string, gender: Exclude<CampGender, 'any'>) {
  return [baseSlug, gender === 'male' ? 'men' : 'women'].join('-')
}

// Camps that stay gendered (men's / women's variants)
const GENDERED_CAMP_SLUGS = [
  'signal-fires',
  'the-raise',
  'the-pursuit',
  'the-castle',
  'the-tempering',
] as const

function getLaunchCampSeeds(): CampSeed[] {
  const genderedCamps = BASE_LAUNCH_CAMPS.filter((camp) =>
    GENDERED_CAMP_SLUGS.includes(camp.slug as (typeof GENDERED_CAMP_SLUGS)[number]),
  ).flatMap((camp) =>
    (['male', 'female'] as const).map((gender) => ({
      ...camp,
      slug: variantSlug(camp.slug, gender),
      name: variantName(camp.name, gender),
      gender,
    })),
  )
  const mixedCamps = BASE_LAUNCH_CAMPS.filter(
    (camp) => !GENDERED_CAMP_SLUGS.includes(camp.slug as (typeof GENDERED_CAMP_SLUGS)[number]),
  ).map((camp) => ({
    ...camp,
    gender: 'any' as const,
  }))

  return [...mixedCamps, ...genderedCamps, ...TEEN_LAUNCH_CAMPS]
}

async function getCurrentUser(ctx: QueryCtx | MutationCtx) {
  const userId = await auth.getUserId(ctx)
  if (!userId) {
    throwUserError('Not authenticated')
  }

  const user = await ctx.db.get(userId)
  if (!user) {
    throwUserError('User not found')
  }

  return user
}

function normalizeCampSlug(name: string) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function normalizePrivateCampSlug(name: string, userId: Id<'users'>) {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)

  return ['private', base || 'camp', userId.slice(-6)].join('-')
}

function isAdmin(user: Doc<'users'>) {
  return user.isAdmin === true || user.role === 'admin'
}

/** Find the canonical admin user. Prefer the owned inbox, then role, then legacy flag. */
async function findAdminUser(ctx: QueryCtx | MutationCtx): Promise<Doc<'users'> | null> {
  const adminByEmail = await ctx.db
    .query('users')
    .withIndex('email', (q) => q.eq('email', 'admin@bondfires.org'))
    .first()
  if (adminByEmail) return adminByEmail

  const adminByRole = await ctx.db
    .query('users')
    .withIndex('by_role', (q) => q.eq('role', 'admin'))
    .first()
  if (adminByRole) return adminByRole

  return await ctx.db
    .query('users')
    .withIndex('by_is_admin', (q) => q.eq('isAdmin', true))
    .first()
}

async function getMembership(
  ctx: QueryCtx | MutationCtx,
  userId: Id<'users'>,
  campId: Id<'camps'>,
) {
  return await ctx.db
    .query('campMembers')
    .withIndex('by_user_camp', (q) => q.eq('userId', userId).eq('campId', campId))
    .first()
}

async function assertCanManageCamp(ctx: QueryCtx | MutationCtx, camp: Doc<'camps'>) {
  const user = await getCurrentUser(ctx)
  if (isAdmin(user)) {
    return user
  }

  if (!isOwnerManageableCampStatus(camp.status)) {
    throwUserError('This camp cannot be managed in its current state')
  }

  const membership = await getMembership(ctx, user._id, camp._id)
  if (
    membership?.status === 'active' &&
    (membership.role === 'owner' || membership.role === 'moderator')
  ) {
    return user
  }

  throwUserError('You do not have permission to manage this camp')
}

async function assertCanReviewAccessRequests(ctx: QueryCtx | MutationCtx, camp: Doc<'camps'>) {
  const user = await getCurrentUser(ctx)
  if (isAdmin(user) || camp.ownerId === user._id) {
    return user
  }

  const membership = await getMembership(ctx, user._id, camp._id)
  if (membership?.status === 'active' && membership.role === 'owner') {
    return user
  }

  throwUserError('Only the camp owner can review access requests')
}

async function findCampBySlug(ctx: QueryCtx | MutationCtx, slug: string) {
  return await ctx.db
    .query('camps')
    .withIndex('by_slug', (q) => q.eq('slug', slug))
    .first()
}

// ── Centralized Camp Eligibility Helpers ──────────────────────────────────

function deniedByAccessRule(
  visibilityMode: CampAccessVisibilityMode,
  accessDeniedCode: CampVisibilityDeniedReason,
  accessDeniedReason: string,
): CampVisibilityResult {
  return {
    visible: visibilityMode === 'gate',
    accessDeniedCode,
    accessDeniedReason,
  }
}

function getMinimumTier(tiers: readonly SubscriptionTier[]): SubscriptionTier | undefined {
  return tiers.reduce<SubscriptionTier | undefined>(
    (minimum, tier) => (!minimum || TIER_RANK[tier] < TIER_RANK[minimum] ? tier : minimum),
    undefined,
  )
}

/**
 * Compute camp visibility based on the new rules.access structure.
 *
 * - 'hide' mode rules: user doesn't match → camp is invisible (visible=false)
 * - 'gate' mode rules: user doesn't match → camp is visible but accessDeniedReason is set
 * - Invite-only camps default to hidden for non-members.
 */
export function computeVisibility(
  user: { gender?: string; tier: SubscriptionTier; ageProfile: AgeProfile | null },
  camp: Doc<'camps'>,
): CampVisibilityResult {
  const campAgeBand = getCampAgeBand(camp)
  // Anonymous viewers may discover adult camps before authentication. Teen
  // camps never appear without an authenticated age band, and a signed-in
  // viewer only ever sees camps in their own band.
  if (user.ageProfile ? getUserAgeBand(user.ageProfile) !== campAgeBand : campAgeBand === 'teen') {
    return deniedByAccessRule('hide', 'age_group', 'This camp is for a different age group')
  }

  // Legacy camps created before the rules field was introduced have no access
  // rules — treat them as visible to everyone.
  const access = camp.rules?.access
  if (!access) {
    return { visible: true }
  }

  if (camp.access === 'invite') {
    return deniedByAccessRule('hide', 'invite_only', 'This camp requires an invitation')
  }

  if (access.inviteOnly?.value) {
    return deniedByAccessRule(
      access.inviteOnly.visibilityMode,
      'invite_only',
      'This camp requires an invitation',
    )
  }

  if (access.gender && access.gender.value !== 'any' && user.gender !== access.gender.value) {
    const label = access.gender.value === 'male' ? 'men' : 'women'
    return deniedByAccessRule(
      access.gender.visibilityMode,
      'wrong_gender',
      `This camp is for ${label} only`,
    )
  }

  const age = user.ageProfile ? getUserMinimumAge(user.ageProfile) : null
  if (access.minAge && (age === null || age < access.minAge.value)) {
    return deniedByAccessRule(
      access.minAge.visibilityMode,
      'underage',
      `This camp requires you to be at least ${access.minAge.value}`,
    )
  }
  const maximumAge = user.ageProfile ? getUserMaximumAge(user.ageProfile) : null
  if (access.maxAge && (maximumAge === null || maximumAge > access.maxAge.value)) {
    return deniedByAccessRule(
      access.maxAge.visibilityMode,
      'underage',
      `This camp has a maximum age of ${access.maxAge.value}`,
    )
  }

  const allowedTiers = access.allowedTiers?.value ?? []
  if (allowedTiers.length > 0 && !allowedTiers.includes(user.tier)) {
    const minimumTier = getMinimumTier(allowedTiers)
    return deniedByAccessRule(
      access.allowedTiers?.visibilityMode ?? 'hide',
      'tier_too_low',
      minimumTier ? MINIMUM_TIER_REASON[minimumTier] : 'Your membership tier cannot join this camp',
    )
  }

  return { visible: true }
}

/**
 * Evaluate join rules using the rules.access structure.
 */
function evaluateJoinRules(
  camp: Doc<'camps'>,
  user: Doc<'users'>,
  userTier: SubscriptionTier,
  existingMembership: Doc<'campMembers'> | null,
): CampJoinResult {
  if (existingMembership?.status === 'banned') {
    return { canJoin: false, reason: 'banned' }
  }
  if (existingMembership?.status === 'active') {
    return { canJoin: false, reason: 'already_member' }
  }
  if (existingMembership?.status === 'pending') {
    return { canJoin: false, reason: 'already_pending' }
  }
  if (existingMembership?.status === 'rejected') {
    const cooldownElapsed =
      existingMembership.rejectedAt != null &&
      Date.now() - existingMembership.rejectedAt >= REJECTION_COOLDOWN_MS
    if (!cooldownElapsed) {
      return { canJoin: false, reason: 'rejected_cooldown' }
    }
    // Rejected but cooldown elapsed — eligible to re-apply
  }

  // Use computeVisibility for access rule checks
  const visibility = computeVisibility(
    {
      gender: user.gender,
      tier: userTier,
      ageProfile: user,
    },
    camp,
  )

  if (visibility.accessDeniedCode) {
    return { canJoin: false, reason: visibility.accessDeniedCode }
  }

  return { canJoin: true, reason: 'ok' }
}

/**
 * Compute sort rank for camp list ordering.
 * 0 = joinable/member, 1 = locked but visible, 2 = hidden.
 */
function computeSortRank(
  camp: Doc<'camps'>,
  user: Doc<'users'> | null,
  userTier: SubscriptionTier,
  membership: Doc<'campMembers'> | null,
): number {
  if (membership?.status === 'active') {
    return 0
  }

  if (!user) {
    // Anonymous user — compute visibility without user context
    const visibility = computeVisibility(
      {
        gender: 'other',
        tier: 'free',
        ageProfile: null,
      },
      camp,
    )
    return visibility.visible ? 0 : 2
  }

  const visibility = computeVisibility(
    {
      gender: user.gender,
      tier: userTier,
      ageProfile: user,
    },
    camp,
  )

  if (!visibility.visible) {
    return 2
  }
  if (visibility.accessDeniedReason) {
    return 1
  }
  return 0
}

/** Human-readable locked reason from access rules. */
function lockedReason(camp: Doc<'camps'>, userTier: SubscriptionTier): string | undefined {
  // Legacy camps created before the rules field existed have no tier restrictions.
  const access = camp.rules?.access
  if (!access?.allowedTiers) {
    return undefined
  }
  if (!access.allowedTiers.value.includes(userTier)) {
    const minTier = getMinimumTier(access.allowedTiers.value)
    return minTier ? MINIMUM_TIER_REASON[minTier] : 'Your membership tier cannot join this camp'
  }
  return undefined
}

function isInviteOnlyCamp(camp: Doc<'camps'>): boolean {
  // Legacy camps without rules are never invite-only at the rule level.
  return camp.access === 'invite' || camp.rules?.access?.inviteOnly?.value === true
}

/** Resolve camp display name — invite-only camps use nameOverride or ownerDisplayName. */
function resolveCampDisplayName(camp: Doc<'camps'>): string {
  if (isInviteOnlyCamp(camp)) {
    return camp.nameOverride ?? camp.ownerDisplayName ?? camp.name
  }
  return camp.name
}

function getJoinMembershipStatus(camp: Doc<'camps'>): 'pending' | 'active' {
  if (camp.access === 'approval') {
    return 'pending'
  }

  return 'active'
}

function throwJoinDeniedError(eligibility: CampJoinResult): never {
  throwUserError(JOIN_DENIED_MESSAGES[eligibility.reason] ?? 'You cannot join this camp')
}

async function upsertMembership(
  ctx: MutationCtx,
  args: {
    userId: Id<'users'>
    campId: Id<'camps'>
    role?: 'owner' | 'moderator' | 'member'
    status: 'pending' | 'active' | 'banned' | 'rejected'
  },
) {
  const now = Date.now()
  const existing = await getMembership(ctx, args.userId, args.campId)
  const patch = {
    role: args.role ?? existing?.role ?? ('member' as const),
    status: args.status,
    muted: existing?.muted ?? false,
    joinedAt: args.status === 'active' ? (existing?.joinedAt ?? now) : existing?.joinedAt,
    requestedAt:
      args.status === 'pending'
        ? existing?.status === 'pending'
          ? (existing.requestedAt ?? now)
          : now
        : existing?.requestedAt,
    approvedAt: args.status === 'active' ? (existing?.approvedAt ?? now) : existing?.approvedAt,
    rejectedAt: args.status === 'rejected' ? now : existing?.rejectedAt,
    updatedAt: now,
  }

  if (existing) {
    await ctx.db.patch(existing._id, patch)
    return existing._id
  }

  return await ctx.db.insert('campMembers', {
    userId: args.userId,
    campId: args.campId,
    ...patch,
    createdAt: now,
  })
}

async function scheduleAccessRequestNotifications(
  ctx: MutationCtx,
  args: {
    membershipId: Id<'campMembers'>
    camp: Doc<'camps'>
    requester: Doc<'users'>
  },
) {
  if (!args.camp.ownerId) {
    return
  }

  const requesterName = args.requester.displayName ?? args.requester.name ?? 'Someone'

  await ctx.scheduler.runAfter(0, internal.sendNotification.notifyAccessRequest, {
    membershipId: args.membershipId,
    campId: args.camp._id,
    requesterId: args.requester._id,
    requesterName,
  })
  await ctx.scheduler.runAfter(0, internal.sendNotification.emailAccessRequest, {
    membershipId: args.membershipId,
    campId: args.camp._id,
    requesterId: args.requester._id,
    requesterName,
  })
}

async function joinCamp(
  ctx: MutationCtx,
  campId: Id<'camps'>,
  options?: { requireApprovalAccess?: boolean },
) {
  const userId = await auth.getUserId(ctx)
  if (!userId) {
    throwUserError('Your session has expired. Please sign in again to join this camp.')
  }
  const user = await ctx.db.get(userId)
  if (!user) {
    throwUserError('User not found')
  }
  const camp = await ctx.db.get(campId)
  if (!camp || !isCampVisibleStatus(camp.status)) {
    throwUserError('Camp not found')
  }
  assertUserCanAccessCamp(user, camp)

  if (camp.status === 'frozen' || camp.status === 'grace') {
    throwUserError('This camp is not accepting new members right now.')
  }
  if (options?.requireApprovalAccess && camp.access !== 'approval') {
    throwUserError('This camp does not require approval to join')
  }

  const existing = await getMembership(ctx, user._id, camp._id)
  const userTier = await getEntitlementSubscriptionTier(ctx, user._id)
  const eligibility = evaluateJoinRules(camp, user, userTier, existing)

  if (!eligibility.canJoin) {
    throwJoinDeniedError(eligibility)
  }

  const status = getJoinMembershipStatus(camp)
  const membershipId = await upsertMembership(ctx, {
    userId: user._id,
    campId: camp._id,
    status,
    role: 'member',
  })

  if (status === 'active') {
    await refreshActiveMemberCount(ctx, camp._id)
  }

  if (status === 'pending') {
    await scheduleAccessRequestNotifications(ctx, {
      membershipId,
      camp,
      requester: user,
    })
  }

  return {
    membershipId,
    status,
  }
}

async function refreshActiveMemberCount(ctx: MutationCtx, campId: Id<'camps'>) {
  const activeMembers = await ctx.db
    .query('campMembers')
    .withIndex('by_camp_status', (q) => q.eq('campId', campId).eq('status', 'active'))
    .collect()

  await ctx.db.patch(campId, {
    activeMemberCount: activeMembers.length,
    updatedAt: Date.now(),
  })
}

async function ensureCamp(
  ctx: MutationCtx,
  seed: CampSeed,
  args?: { isLaunchCamp?: boolean; ownerId?: Id<'users'> },
) {
  const now = Date.now()
  const existing = await findCampBySlug(ctx, seed.slug)
  const campFields = {
    slug: seed.slug,
    name: seed.name,
    theme: seed.theme,
    purpose: seed.purpose,
    icon: seed.icon,
    color: seed.color,
    defaultPrompt: seed.defaultPrompt,
    rules: {
      access: {
        gender: { value: seed.gender, visibilityMode: 'hide' as const },
        // Welcome Fires is open to all tiers; all other launch camps require a paid tier
        allowedTiers: {
          value: seed.welcomeBroadcast ? [...ALL_TIERS] : [...PAID_TIERS],
          visibilityMode: 'gate' as const,
        },
      },
      participation: {
        maxDurationMs: LAUNCH_CAMP_MAX_VIDEO_DURATION_MS,
      },
      advisory: {
        guidelines: [...seed.advisoryGuidelines],
        requiresTradeTags: seed.requiresTradeTags ?? false,
      },
    },
    crisisBroadcast: seed.crisisBroadcast ?? false,
    welcomeBroadcast: seed.welcomeBroadcast ?? false,
    access: 'open' as const,
    ageBand: seed.ageBand ?? ('adult' as const),
    status: 'active' as const,
    bondfireCount: existing?.bondfireCount ?? 0,
    activeMemberCount: existing?.activeMemberCount ?? 0,
    isLaunchCamp: args?.isLaunchCamp ?? false,
    updatedAt: now,
  }

  if (existing) {
    // Update ownerId if provided and not already set
    const patchFields: Record<string, unknown> = { ...campFields }
    if (args?.ownerId && !existing.ownerId) {
      patchFields.ownerId = args.ownerId
    }
    await ctx.db.patch(existing._id, patchFields)
    return existing._id
  }

  if (!args?.ownerId) {
    throw new Error('ownerId is required when creating a new camp')
  }

  return await ctx.db.insert('camps', {
    ...campFields,
    ownerId: args.ownerId,
    createdAt: now,
  })
}

async function buildCampListViewer(ctx: QueryCtx) {
  const userId = await auth.getUserId(ctx)
  const memberships = userId
    ? await ctx.db
        .query('campMembers')
        .withIndex('by_user', (q) => q.eq('userId', userId))
        .take(USER_MEMBERSHIP_READ_MAX)
    : []
  const user = userId ? await ctx.db.get(userId) : null
  const userTier =
    user && userId
      ? await getEntitlementSubscriptionTier(ctx, userId)
      : ('free' as SubscriptionTier)

  return {
    memberships,
    membershipsByCamp: new Map(memberships.map((membership) => [membership.campId, membership])),
    user,
    userTier,
  }
}

async function getRestrictedMemberCamps(
  ctx: QueryCtx,
  viewer: Awaited<ReturnType<typeof buildCampListViewer>>,
) {
  const camps = await Promise.all(
    viewer.memberships
      .filter((membership) => membership.status === 'active')
      .map((membership) => ctx.db.get(membership.campId)),
  )
  return camps.filter(
    (camp): camp is Doc<'camps'> => camp?.status === 'frozen' || camp?.status === 'grace',
  )
}

async function hydrateCampListMemberships(
  ctx: QueryCtx,
  viewer: Awaited<ReturnType<typeof buildCampListViewer>>,
  camps: Doc<'camps'>[],
) {
  if (!viewer.user || viewer.memberships.length < USER_MEMBERSHIP_READ_MAX) return
  const userId = viewer.user._id
  await Promise.all(
    camps.map(async (camp) => {
      if (viewer.membershipsByCamp.has(camp._id)) return
      const membership = await ctx.db
        .query('campMembers')
        .withIndex('by_user_camp', (q) => q.eq('userId', userId).eq('campId', camp._id))
        .first()
      if (membership) viewer.membershipsByCamp.set(camp._id, membership)
    }),
  )
}

export function decorateCampListPage(
  camps: Doc<'camps'>[],
  viewer: Awaited<ReturnType<typeof buildCampListViewer>>,
  includeArchived: boolean,
) {
  const { membershipsByCamp, user, userTier } = viewer
  return camps
    .filter((camp) => includeArchived || isCampVisibleStatus(camp.status))
    .filter((camp) => {
      if (user ? !isUserEligibleForCamp(user, camp) : getCampAgeBand(camp) === 'teen') return false
      const membership = membershipsByCamp.get(camp._id)
      if (camp.status === 'frozen' || camp.status === 'grace') {
        return membership?.status === 'active'
      }
      if (membership?.status === 'active') return true
      return computeVisibility(
        {
          gender: user?.gender ?? 'other',
          tier: userTier,
          ageProfile: user,
        },
        camp,
      ).visible
    })
    .map((camp) => {
      const membership = membershipsByCamp.get(camp._id) ?? null
      const rank = computeSortRank(camp, user, userTier, membership)
      const visibility: CampVisibilityResult =
        membership?.status === 'active'
          ? { visible: true }
          : computeVisibility(
              {
                gender: user?.gender ?? 'other',
                tier: userTier,
                ageProfile: user,
              },
              camp,
            )
      const reason = visibility.accessDeniedReason ?? lockedReason(camp, userTier)
      return {
        ...camp,
        name: resolveCampDisplayName(camp),
        membership,
        _sortRank: camp.status === 'frozen' || camp.status === 'grace' ? 1 : rank,
        _lockedReason:
          camp.status === 'frozen'
            ? 'Frozen — upgrade to manage this camp'
            : membership?.status === 'active'
              ? undefined
              : reason,
        frozen: camp.status === 'frozen',
        grace: camp.status === 'grace',
      }
    })
    .filter((camp) => camp._sortRank < 2)
}

function sortCampList<T extends { _sortRank: number; name: string }>(camps: T[]): T[] {
  return camps.sort((left, right) => {
    if (left._sortRank !== right._sortRank) return left._sortRank - right._sortRank
    return left.name.localeCompare(right.name)
  })
}

/** Cursor-based camp discovery used by current clients. */
export const listPage = query({
  args: {
    includeArchived: v.optional(v.boolean()),
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const numItems = boundedInteger(args.paginationOpts.numItems, {
      defaultValue: CAMP_PAGE_DEFAULT,
      min: 1,
      max: CAMP_PAGE_MAX,
      name: 'paginationOpts.numItems',
    })
    const viewer = await buildCampListViewer(ctx)
    const campQuery = args.includeArchived
      ? ctx.db.query('camps').withIndex('by_status_created')
      : ctx.db.query('camps').withIndex('by_status_created', (q) => q.eq('status', 'active'))
    const result = await campQuery.paginate({
      ...args.paginationOpts,
      numItems,
      maximumRowsRead: CAMP_PAGE_MAX,
      maximumBytesRead: 2_000_000,
    })
    await hydrateCampListMemberships(ctx, viewer, result.page)
    const restrictedMemberCamps =
      args.paginationOpts.cursor === null && !args.includeArchived
        ? await getRestrictedMemberCamps(ctx, viewer)
        : []
    return {
      ...result,
      page: sortCampList(
        decorateCampListPage(
          [...restrictedMemberCamps, ...result.page],
          viewer,
          args.includeArchived === true,
        ),
      ),
    }
  },
})

/**
 * Backward-compatible array wrapper for installed clients. New clients use
 * listPage; this wrapper is deliberately capped so it cannot scan the table.
 */
export const list = query({
  args: {
    includeArchived: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const viewer = await buildCampListViewer(ctx)
    const campQuery = args.includeArchived
      ? ctx.db.query('camps').withIndex('by_status_created')
      : ctx.db.query('camps').withIndex('by_status_created', (q) => q.eq('status', 'active'))
    const [camps, restrictedMemberCamps] = await Promise.all([
      campQuery.take(LEGACY_CAMP_SCAN_MAX),
      args.includeArchived ? [] : getRestrictedMemberCamps(ctx, viewer),
    ])
    await hydrateCampListMemberships(ctx, viewer, camps)
    return sortCampList(
      decorateCampListPage(
        [...restrictedMemberCamps, ...camps],
        viewer,
        args.includeArchived === true,
      ),
    ).slice(0, LEGACY_CAMP_LIST_MAX)
  },
})

export const get = query({
  args: {
    campId: v.optional(v.id('camps')),
    slug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!args.campId && !args.slug) {
      throw new Error('campId or slug is required')
    }

    let camp: Doc<'camps'> | null
    if (args.campId) {
      camp = await ctx.db.get(args.campId)
    } else if (args.slug) {
      camp = await findCampBySlug(ctx, args.slug)
    } else {
      camp = null
    }
    if (!camp) {
      return null
    }

    const userId = await auth.getUserId(ctx)
    const membership = userId ? await getMembership(ctx, userId, camp._id) : null
    const user = userId ? await ctx.db.get(userId) : null
    if (user && !isUserEligibleForCamp(user, camp)) {
      return null
    }
    if (!user && getCampAgeBand(camp) === 'teen') {
      return null
    }

    // Archived camps are visible to active members only.
    if (camp.status === 'archived') {
      if (!membership || membership.status !== 'active') {
        return null
      }
      return {
        ...camp,
        name: resolveCampDisplayName(camp),
        membership,
        archived: true,
      }
    }

    if (!isCampVisibleStatus(camp.status)) {
      return null
    }

    // Frozen and grace camps are visible only to existing active members.
    if (camp.status === 'frozen' || camp.status === 'grace') {
      if (!membership || membership.status !== 'active') {
        return null
      }
      return {
        ...camp,
        name: resolveCampDisplayName(camp),
        membership,
        frozen: camp.status === 'frozen',
        grace: camp.status === 'grace',
      }
    }

    // Active members can always get their camps
    if (membership?.status === 'active') {
      return {
        ...camp,
        name: resolveCampDisplayName(camp),
        membership,
      }
    }

    // For non-members, use computeVisibility
    const userTier =
      user && userId
        ? await getEntitlementSubscriptionTier(ctx, userId)
        : ('free' as SubscriptionTier)

    const visibility = computeVisibility(
      {
        gender: user?.gender ?? 'other',
        tier: userTier,
        ageProfile: user,
      },
      camp,
    )

    if (!visibility.visible) {
      // If camp has hide-mode rules user doesn't match, throw same as not found
      return null
    }

    return {
      ...camp,
      name: resolveCampDisplayName(camp),
      membership,
    }
  },
})

export const listMine = query({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx)
    const memberships = await ctx.db
      .query('campMembers')
      .withIndex('by_user', (q) => q.eq('userId', user._id).eq('status', 'active'))
      .take(USER_MEMBERSHIP_READ_MAX)

    const camps = await Promise.all(memberships.map((membership) => ctx.db.get(membership.campId)))
    return camps
      .map((camp, index) => (camp ? { ...camp, membership: memberships[index] } : null))
      .filter(
        (camp): camp is NonNullable<typeof camp> =>
          !!camp &&
          isUserEligibleForCamp(user, camp) &&
          (isCampVisibleStatus(camp.status) || camp.status === 'archived'),
      )
      .sort((left, right) => left.name.localeCompare(right.name))
  },
})

export const join = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: (ctx, args) =>
    withUserFacingErrors(
      'camps.join',
      'Something went wrong joining this camp. Please try again.',
      () => joinCamp(ctx, args.campId),
    ),
})

export const requestJoin = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: (ctx, args) =>
    withUserFacingErrors(
      'camps.requestJoin',
      'Something went wrong requesting to join this camp. Please try again.',
      () => joinCamp(ctx, args.campId, { requireApprovalAccess: true }),
    ),
})

export const approveMember = mutation({
  args: {
    campId: v.id('camps'),
    userId: v.id('users'),
    role: v.optional(roleValidator),
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }
    await assertCanManageCamp(ctx, camp)
    const member = await ctx.db.get(args.userId)
    if (!member) throwUserError('User not found')
    assertUserCanAccessCamp(member, camp)

    const membershipId = await upsertMembership(ctx, {
      userId: args.userId,
      campId: args.campId,
      role: args.role ?? 'member',
      status: 'active',
    })
    await refreshActiveMemberCount(ctx, args.campId)

    return membershipId
  },
})

export const updateMemberStatus = mutation({
  args: {
    campId: v.id('camps'),
    userId: v.id('users'),
    status: memberStatusValidator,
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }
    await assertCanManageCamp(ctx, camp)

    const membership = await getMembership(ctx, args.userId, args.campId)
    if (!membership) {
      throwUserError('Membership not found')
    }
    if (args.status === 'active') {
      const member = await ctx.db.get(args.userId)
      if (!member) throwUserError('User not found')
      assertUserCanAccessCamp(member, camp)
    }

    const now = Date.now()
    await ctx.db.patch(membership._id, {
      status: args.status,
      joinedAt: args.status === 'active' ? (membership.joinedAt ?? now) : membership.joinedAt,
      approvedAt: args.status === 'active' ? (membership.approvedAt ?? now) : membership.approvedAt,
      rejectedAt: args.status === 'rejected' ? now : membership.rejectedAt,
      updatedAt: now,
    })
    await refreshActiveMemberCount(ctx, args.campId)

    // A pending request approved through this path also notifies the
    // requester. Other transitions (rejections, removals) stay silent.
    if (membership.status === 'pending' && args.status === 'active') {
      await ctx.scheduler.runAfter(0, internal.sendNotification.notifyAccessApproved, {
        campId: args.campId,
        userId: args.userId,
      })
      await ctx.scheduler.runAfter(0, internal.sendNotification.emailAccessApproved, {
        campId: args.campId,
        userId: args.userId,
      })
    }

    return membership._id
  },
})

/** Approve a pending access request by membership ID. Camp owner only. */
export const approveAccessRequest = mutation({
  args: {
    membershipId: v.id('campMembers'),
  },
  handler: async (ctx, args) => {
    const membership = await ctx.db.get(args.membershipId)
    if (!membership) {
      throwUserError('Membership not found')
    }
    if (membership.status !== 'pending') {
      throwUserError('This request is not pending')
    }

    const camp = await ctx.db.get(membership.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }

    await assertCanReviewAccessRequests(ctx, camp)
    const requester = await ctx.db.get(membership.userId)
    if (!requester) throwUserError('User not found')
    assertUserCanAccessCamp(requester, camp)

    const now = Date.now()
    await ctx.db.patch(args.membershipId, {
      status: 'active',
      approvedAt: now,
      joinedAt: membership.joinedAt ?? now,
      updatedAt: now,
    })
    await refreshActiveMemberCount(ctx, camp._id)

    // Tell the requester they're in (push + email). Denials stay silent.
    await ctx.scheduler.runAfter(0, internal.sendNotification.notifyAccessApproved, {
      campId: camp._id,
      userId: membership.userId,
    })
    await ctx.scheduler.runAfter(0, internal.sendNotification.emailAccessApproved, {
      campId: camp._id,
      userId: membership.userId,
    })

    return { success: true }
  },
})

/** Reject a pending access request by membership ID. Camp owner only. */
export const rejectAccessRequest = mutation({
  args: {
    membershipId: v.id('campMembers'),
  },
  handler: async (ctx, args) => {
    const membership = await ctx.db.get(args.membershipId)
    if (!membership) {
      throwUserError('Membership not found')
    }
    if (membership.status !== 'pending') {
      throwUserError('This request is not pending')
    }

    const camp = await ctx.db.get(membership.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }

    await assertCanReviewAccessRequests(ctx, camp)

    const now = Date.now()
    await ctx.db.patch(args.membershipId, {
      status: 'rejected',
      rejectedAt: now,
      updatedAt: now,
    })

    return { success: true }
  },
})

/** Get pending access requests for a camp. Camp owner only. */
export const getPendingRequests = query({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }
    await assertCanReviewAccessRequests(ctx, camp)

    // Only active camps can have pending requests; return empty for archived/frozen/etc.
    if (!isCampVisibleStatus(camp.status)) {
      return []
    }

    const pendingRequests = await ctx.db
      .query('campMembers')
      .withIndex('by_camp_status', (q) => q.eq('campId', args.campId).eq('status', 'pending'))
      .collect()

    // Join with users to get name, displayName info
    const requestsWithUser = await Promise.all(
      pendingRequests.map(async (req) => {
        const userDoc = await ctx.db.get(req.userId)
        return {
          membershipId: req._id,
          userId: req.userId,
          requestedAt: req.requestedAt ?? req.createdAt,
          role: req.role,
          userName: userDoc?.name ?? 'Unknown',
          displayName: userDoc?.displayName,
          photoUrl: userDoc?.photoUrl,
        }
      }),
    )

    // Sort oldest first
    requestsWithUser.sort((a, b) => a.requestedAt - b.requestedAt)

    return requestsWithUser
  },
})

export const leave = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)
    const membership = await getMembership(ctx, user._id, args.campId)
    if (!membership) {
      return { left: false }
    }

    if (membership.role === 'owner') {
      throwUserError('Camp owners cannot leave their own camp')
    }

    await ctx.db.delete(membership._id)
    await refreshActiveMemberCount(ctx, args.campId)

    return { left: true }
  },
})

export const muteCamp = mutation({
  args: {
    campId: v.id('camps'),
    muted: v.boolean(),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)
    const membership = await getMembership(ctx, user._id, args.campId)
    if (!membership) {
      throwUserError('You are not a member of this camp')
    }

    await ctx.db.patch(membership._id, {
      muted: args.muted,
      updatedAt: Date.now(),
    })

    return membership._id
  },
})

export const createInvite = mutation({
  args: {
    campId: v.id('camps'),
    maxUses: v.optional(v.number()),
    expiresAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp || !isCampVisibleStatus(camp.status)) {
      throwUserError('Camp not found')
    }

    // Frozen and grace camps cannot create new invites.
    if (camp.status === 'frozen' || camp.status === 'grace') {
      throwUserError('This camp is not accepting new invites right now.')
    }

    const user = await assertCanManageCamp(ctx, camp)
    assertUserCanAccessCamp(user, camp)

    const canReuseExistingInvite = args.expiresAt === undefined && args.maxUses === undefined
    const result = canReuseExistingInvite
      ? ((await findReusableInviteCode(ctx, {
          parentType: 'camp',
          parentId: camp._id,
          createdBy: user._id,
        })) ??
        (await generateAndInsertInviteCode(ctx, {
          parentType: 'camp',
          parentId: camp._id,
          createdBy: user._id,
        })))
      : await generateAndInsertInviteCode(ctx, {
          parentType: 'camp',
          parentId: camp._id,
          createdBy: user._id,
          expiresAt: args.expiresAt,
          maxUses: args.maxUses,
        })

    return {
      inviteId: null, // inviteCodes entries are keyed by code, not numeric ID
      code: result.code,
    }
  },
})

export const redeemInvite = mutation({
  args: {
    code: v.string(),
  },
  handler: (ctx, args) =>
    withUserFacingErrors(
      'camps.redeemInvite',
      'Something went wrong joining this camp. Please try again.',
      () => redeemCampInviteHandler(ctx, args.code),
    ),
})

export async function redeemCampInviteHandler(
  ctx: MutationCtx,
  rawCode: string,
  options: { rateLimitAlreadyConsumed?: boolean } = {},
) {
  const user = await getCurrentUser(ctx)
  if (!options.rateLimitAlreadyConsumed) await enforceInviteAttemptLimit(ctx, user._id)
  const now = Date.now()
  const normalizedCode = normalizeInviteCode(rawCode)
  if (!normalizedCode || normalizedCode.length > 128) return { invalid: true as const }

  const invite = await ctx.db
    .query('inviteCodes')
    .withIndex('by_code', (q) => q.eq('code', normalizedCode))
    .first()

  if (!invite) {
    return { invalid: true as const }
  }

  if (!isInviteCodeClaimable(invite, now)) {
    return { invalid: true as const }
  }
  if (invite.parentType !== 'camp') {
    return { invalid: true as const }
  }

  const camp = await ctx.db.get(invite.parentId as Id<'camps'>)
  if (!camp) {
    return { invalid: true as const }
  }

  if (!isCampVisibleStatus(camp.status)) {
    return { invalid: true as const }
  }

  // Frozen and grace camps do not accept new members via invite.
  if (camp.status === 'frozen' || camp.status === 'grace') {
    return { invalid: true as const }
  }
  if (
    !isUserEligibleForCamp(user, camp) ||
    (await isEitherUserBlocked(ctx, user._id, invite.createdBy))
  ) {
    return { invalid: true as const }
  }

  const existingMembership = await getMembership(ctx, user._id, camp._id)
  if (existingMembership?.status === 'active') {
    return {
      membershipId: existingMembership._id,
      campId: camp._id,
    }
  }

  const userTier = await getEntitlementSubscriptionTier(ctx, user._id)
  const eligibility = evaluateJoinRules(camp, user, userTier, existingMembership)

  // Invite bypasses invite_only and private — re-check only hard blocks
  if (
    !eligibility.canJoin &&
    eligibility.reason !== 'invite_only' &&
    eligibility.reason !== 'private'
  ) {
    return { invalid: true as const }
  }

  const membershipId = await upsertMembership(ctx, {
    userId: user._id,
    campId: camp._id,
    status: 'active',
    role: 'member',
  })

  await ctx.db.patch(invite._id, {
    uses: invite.uses + 1,
  })
  await refreshActiveMemberCount(ctx, camp._id)

  return {
    membershipId,
    campId: camp._id,
  }
}

export const setCampAccess = mutation({
  args: {
    campId: v.id('camps'),
    access: accessValidator,
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }

    // Admin-only. Owners change visibility through changeCampVisibility,
    // which enforces the Pro requirement and handles pending requests.
    const user = await getCurrentUser(ctx)
    if (!isAdmin(user)) {
      throwUserError('Only admins can change camp access directly')
    }

    await ctx.db.patch(args.campId, {
      access: args.access as CampAccess,
      updatedAt: Date.now(),
    })

    return args.campId
  },
})

export const seedLaunchCamps = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx)
    if (!isAdmin(user)) throwUserError('Only admins can seed launch camps')

    const launchCampIds = []
    for (const seed of getLaunchCampSeeds()) {
      launchCampIds.push(await ensureCamp(ctx, seed, { isLaunchCamp: true, ownerId: user._id }))
    }

    return {
      launchCampIds,
      launchCampCount: launchCampIds.length,
    }
  },
})

/** Idempotently create/update only the 13–17 launch camps. Admin-only. */
export const seedTeenCamps = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx)
    if (!isAdmin(user)) throwUserError('Only admins can seed teen camps')
    const campIds = []
    for (const seed of TEEN_LAUNCH_CAMPS) {
      campIds.push(await ensureCamp(ctx, seed, { isLaunchCamp: true, ownerId: user._id }))
    }
    return { campIds, count: campIds.length }
  },
})

/** Deployment-safe CLI path: npx convex run internal:camps:seedTeenCampsAdmin */
export const seedTeenCampsAdmin = internalMutation({
  args: {},
  handler: async (ctx) => {
    const adminUser = await findAdminUser(ctx)
    const ownerId = adminUser?._id ?? (await ctx.db.query('users').first())?._id
    if (!ownerId) throw new Error('No users found to assign as camp owner')
    const campIds = []
    for (const seed of TEEN_LAUNCH_CAMPS) {
      campIds.push(await ensureCamp(ctx, seed, { isLaunchCamp: true, ownerId }))
    }
    return { campIds, count: campIds.length }
  },
})

/**
 * Admin-only mutation to delete all camps (and their associated data)
 * and re-seed from scratch. Used during the camp rules restructure migration.
 */
export const resetAndReseed = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx)
    if (!isAdmin(user)) {
      throwUserError('Only admins can reset and reseed camps')
    }

    // Delete all data that references camps
    const allCamps = await ctx.db.query('camps').collect()

    for (const camp of allCamps) {
      // Delete bondfires in this camp
      const bondfires = await ctx.db
        .query('bondfires')
        .withIndex('by_camp', (q) => q.eq('campId', camp._id))
        .collect()

      for (const bondfire of bondfires) {
        // Delete response videos for each bondfire
        const videos = await ctx.db
          .query('bondfireVideos')
          .withIndex('by_bondfire', (q) => q.eq('bondfireId', bondfire._id))
          .collect()
        for (const video of videos) {
          await cancelSegmentMedia(ctx, video)
          await ctx.db.delete(video._id)
        }
        await deleteBondfireInviteArtifacts(ctx, bondfire._id)
        await cancelSegmentMedia(ctx, bondfire)
        await deleteThreadMemberships(ctx, bondfire._id)
        await ctx.db.delete(bondfire._id)
      }

      // Delete camp memberships
      const memberships = await ctx.db
        .query('campMembers')
        .withIndex('by_camp', (q) => q.eq('campId', camp._id))
        .collect()
      for (const membership of memberships) {
        await ctx.db.delete(membership._id)
      }

      // Delete camp invites
      const invites = await ctx.db
        .query('inviteCodes')
        .withIndex('by_parent', (q) => q.eq('parentType', 'camp').eq('parentId', camp._id))
        .collect()
      for (const invite of invites) {
        await ctx.db.delete(invite._id)
      }

      // Delete the camp itself
      await ctx.db.delete(camp._id)
    }

    // Re-seed
    const launchCampIds = []
    for (const seed of getLaunchCampSeeds()) {
      launchCampIds.push(await ensureCamp(ctx, seed, { isLaunchCamp: true, ownerId: user._id }))
    }

    return {
      deletedCamps: allCamps.length,
      launchCampIds,
      launchCampCount: launchCampIds.length,
    }
  },
})

// Internal version for admin tooling — bypasses authentication check.
// Run via: npx convex run "internal:camps:resetAndReseedAdmin"
export const resetAndReseedAdmin = internalMutation({
  args: {},
  handler: async (ctx) => {
    // Delete all data that references camps
    const allCamps = await ctx.db.query('camps').collect()

    for (const camp of allCamps) {
      const bondfires = await ctx.db
        .query('bondfires')
        .withIndex('by_camp', (q) => q.eq('campId', camp._id))
        .collect()
      for (const bondfire of bondfires) {
        const videos = await ctx.db
          .query('bondfireVideos')
          .withIndex('by_bondfire', (q) => q.eq('bondfireId', bondfire._id))
          .collect()
        for (const video of videos) {
          await cancelSegmentMedia(ctx, video)
          await ctx.db.delete(video._id)
        }
        await deleteBondfireInviteArtifacts(ctx, bondfire._id)
        await cancelSegmentMedia(ctx, bondfire)
        await deleteThreadMemberships(ctx, bondfire._id)
        await ctx.db.delete(bondfire._id)
      }
      const memberships = await ctx.db
        .query('campMembers')
        .withIndex('by_camp', (q) => q.eq('campId', camp._id))
        .collect()
      for (const membership of memberships) {
        await ctx.db.delete(membership._id)
      }
      const invites = await ctx.db
        .query('inviteCodes')
        .withIndex('by_parent', (q) => q.eq('parentType', 'camp').eq('parentId', camp._id))
        .collect()
      for (const invite of invites) {
        await ctx.db.delete(invite._id)
      }
      await ctx.db.delete(camp._id)
    }

    const adminUser = await ctx.db
      .query('users')
      .withIndex('email', (q) => q.eq('email', 'admin@bondfires.org'))
      .first()
    const ownerId = adminUser?._id ?? (await ctx.db.query('users').first())?._id
    if (!ownerId) throw new Error('No users found to assign as camp owner')

    const launchCampIds = []
    for (const seed of getLaunchCampSeeds()) {
      launchCampIds.push(await ensureCamp(ctx, seed, { isLaunchCamp: true, ownerId }))
    }

    return {
      deletedCamps: allCamps.length,
      launchCampIds,
      launchCampCount: launchCampIds.length,
    }
  },
})

/**
 * One-shot backfill: apply the launch-camp max video duration to existing
 * launch camps without touching bondfires, memberships, or invites.
 * Deployment-safe CLI path: npx convex run internal:camps:setLaunchCampMaxDurationAdmin
 */
export const setLaunchCampMaxDurationAdmin = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()
    const camps = await ctx.db.query('camps').collect()

    let patched = 0
    let skipped = 0

    for (const camp of camps) {
      if (camp.isLaunchCamp !== true) {
        skipped += 1
        continue
      }
      if (camp.rules?.participation.maxDurationMs === LAUNCH_CAMP_MAX_VIDEO_DURATION_MS) {
        skipped += 1
        continue
      }
      await ctx.db.patch(camp._id, {
        rules: {
          ...camp.rules,
          participation: {
            ...camp.rules.participation,
            maxDurationMs: LAUNCH_CAMP_MAX_VIDEO_DURATION_MS,
          },
        },
        updatedAt: now,
      })
      patched += 1
    }

    return { patched, skipped, maxDurationMs: LAUNCH_CAMP_MAX_VIDEO_DURATION_MS }
  },
})

/**
 * Create a public camp. Requires Pro subscription and at least 1 kindling.
 * Immediately consumes 1 kindling for the first month.
 */
export const createPublicCamp = mutation({
  args: {
    name: v.string(),
    purpose: v.string(),
    defaultPrompt: v.optional(v.string()),
    icon: v.optional(v.string()),
    color: v.optional(v.string()),
    access: v.optional(v.union(v.literal('open'), v.literal('approval'))),
    rules: v.optional(
      v.object({
        access: v.optional(
          v.object({
            gender: v.optional(
              v.object({
                value: v.union(v.literal('male'), v.literal('female'), v.literal('any')),
                visibilityMode: v.optional(v.union(v.literal('hide'), v.literal('gate'))),
              }),
            ),
            allowedTiers: v.optional(
              v.object({
                value: v.optional(
                  v.array(
                    v.union(
                      v.literal('free'),
                      v.literal('plus'),
                      v.literal('premium'),
                      v.literal('pro'),
                    ),
                  ),
                ),
                visibilityMode: v.optional(v.union(v.literal('hide'), v.literal('gate'))),
              }),
            ),
            minAge: v.optional(
              v.object({
                value: v.optional(v.number()),
                visibilityMode: v.optional(v.union(v.literal('hide'), v.literal('gate'))),
              }),
            ),
          }),
        ),
        advisory: v.optional(
          v.object({
            guidelines: v.optional(v.array(v.string())),
          }),
        ),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)
    const ownerAgeBand = assertUserAgeBand(user)

    // Validate Pro subscription and kindling balance
    await assertCanCreatePublicCamp(ctx, user._id)

    const name = args.name.trim()
    if (name.length < 3) {
      throwUserError('Camp name must be at least 3 characters')
    }

    const purpose = args.purpose.trim()
    if (purpose.length < 10) {
      throwUserError('Purpose must be at least 10 characters')
    }

    const now = Date.now()
    const slug = normalizeCampSlug(name)

    // Idempotency: slug uniqueness enforced
    const existingSlug = await findCampBySlug(ctx, slug)
    if (existingSlug) {
      throwUserError('A camp with a similar name already exists')
    }

    const campId = await ctx.db.insert('camps', {
      slug,
      name,
      purpose,
      icon: args.icon ?? 'campfire',
      color: args.color ?? '#f97316',
      defaultPrompt: args.defaultPrompt ?? 'What does this camp mean to you?',
      rules: {
        access: {
          gender: args.rules?.access?.gender?.value
            ? {
                value: args.rules.access.gender.value,
                visibilityMode: args.rules.access.gender.visibilityMode ?? 'hide',
              }
            : { value: 'any' as const, visibilityMode: 'hide' as const },
          allowedTiers: args.rules?.access?.allowedTiers?.value
            ? {
                value: [...args.rules.access.allowedTiers.value],
                visibilityMode: args.rules.access.allowedTiers.visibilityMode ?? 'gate',
              }
            : {
                value: [...ALL_TIERS] as const,
                visibilityMode: 'gate' as const,
              },
          minAge:
            args.rules?.access?.minAge?.value !== undefined
              ? {
                  value: args.rules.access.minAge.value,
                  visibilityMode: args.rules.access.minAge.visibilityMode ?? 'gate',
                }
              : undefined,
        },
        participation: {
          maxDurationMs: LAUNCH_CAMP_MAX_VIDEO_DURATION_MS,
        },
        advisory: {
          guidelines: args.rules?.advisory?.guidelines ?? [],
        },
      },
      ownerDisplayName: user.displayName ?? user.name ?? undefined,
      crisisBroadcast: false,
      welcomeBroadcast: false,
      access: args.access ?? 'open',
      ageBand: ownerAgeBand,
      status: 'active',
      ownerId: user._id,
      bondfireCount: 0,
      activeMemberCount: 1,
      isLaunchCamp: false,
      createdAt: now,
      updatedAt: now,
    })

    // Create camp membership for the owner
    await upsertMembership(ctx, {
      userId: user._id,
      campId,
      role: 'owner',
      status: 'active',
    })

    // Add admin as moderator
    const adminUser = await findAdminUser(ctx)
    if (adminUser && adminUser._id !== user._id && getUserAgeBand(adminUser) === ownerAgeBand) {
      await upsertMembership(ctx, {
        userId: adminUser._id,
        campId,
        role: 'moderator',
        status: 'active',
      })
      await refreshActiveMemberCount(ctx, campId)
    }

    // Consume 1 kindling for the first month in the same transaction.
    await burnKindlingForCamp(ctx, {
      userId: user._id,
      campId,
    })

    return campId
  },
})

export const createPrivateCamp = mutation({
  args: {
    name: v.string(),
    purpose: v.optional(v.string()),
    defaultPrompt: v.optional(v.string()),
    color: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)
    const ownerAgeBand = assertUserAgeBand(user)
    const tier = await assertCanCreatePrivateCamp(ctx, user._id)

    const name = args.name.trim()
    if (name.length < 3) {
      throwUserError('Private camp name must be at least 3 characters')
    }

    const now = Date.now()
    const slug = normalizePrivateCampSlug(name, user._id)

    const existing = await findCampBySlug(ctx, slug)
    if (existing) {
      throwUserError('Private camp already exists')
    }

    const campId = await ctx.db.insert('camps', {
      slug,
      name,
      theme: PRIVATE_CAMP_THEME,
      purpose:
        args.purpose?.trim() ||
        ['Private camp hosted by', user.displayName ?? user.name ?? 'this member'].join(' '),
      icon: 'lock',
      color: args.color ?? '#334155',
      defaultPrompt:
        args.defaultPrompt ?? 'What do you want your private camp to gather around today?',
      rules: {
        access: {
          gender: { value: 'any', visibilityMode: 'hide' },
          allowedTiers: { value: [...PAID_TIERS], visibilityMode: 'hide' },
        },
        participation: {
          maxDurationMs: getTierMaxVideoDurationMs(tier),
        },
        advisory: {
          guidelines: [...PRIVATE_CAMP_DEFAULT_GUIDELINES],
        },
      },
      nameOverride: name, // Custom name set by owner
      ownerDisplayName: user.displayName ?? user.name ?? undefined, // Default fallback
      crisisBroadcast: false,
      welcomeBroadcast: false,
      access: 'invite',
      ageBand: ownerAgeBand,
      status: 'active',
      ownerId: user._id,
      bondfireCount: 0,
      activeMemberCount: 1,
      isLaunchCamp: false,
      createdAt: now,
      updatedAt: now,
    })

    if (TIER_RANK[tier] >= TIER_RANK.pro) {
      // Pro private camps consume 1 kindling for the first month in the same transaction.
      const { insufficientKindling } = await burnKindlingForCamp(ctx, {
        userId: user._id,
        campId,
      })

      if (insufficientKindling) {
        await ctx.db.delete(campId)
        throwUserError(
          'Insufficient camp kindling. Buy a kindling pack to create more private camps.',
        )
      }
      // alreadyConsumed is fine — means the kindling was already paid this period.
    }

    await upsertMembership(ctx, {
      userId: user._id,
      campId,
      role: 'owner',
      status: 'active',
    })

    const adminUser = await findAdminUser(ctx)
    if (adminUser && adminUser._id !== user._id && getUserAgeBand(adminUser) === ownerAgeBand) {
      await upsertMembership(ctx, {
        userId: adminUser._id,
        campId,
        role: 'moderator',
        status: 'active',
      })
      await refreshActiveMemberCount(ctx, campId)
    }

    return campId
  },
})

export const claimInactivePublicCamp = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)
    // Test credits cannot buy ownership of another member's camp.
    if (isAppleSandboxAccount(user._id))
      return { success: false as const, reason: 'not_claimable' as const }
    const camp = await ctx.db.get(args.campId)

    if (!camp || camp.access === 'invite' || camp.status !== 'inactive') {
      return { success: false as const, reason: 'not_claimable' as const }
    }
    assertUserCanAccessCamp(user, camp)

    const existingMembership = await getMembership(ctx, user._id, camp._id)
    if (existingMembership?.status === 'banned') {
      return { success: false as const, reason: 'banned' as const }
    }

    const tier = await getEntitlementSubscriptionTier(ctx, user._id)
    if (TIER_RANK[tier] < TIER_RANK.pro) {
      return { success: false as const, reason: 'not_pro' as const }
    }

    const kindlingResult = await burnKindlingForCamp(ctx, {
      userId: user._id,
      campId: camp._id,
    })

    if (kindlingResult.insufficientKindling) {
      return { success: false as const, reason: 'insufficient_kindling' as const }
    }

    const previousOwnerId = camp.ownerId
    const now = Date.now()

    await ctx.db.patch(camp._id, {
      ownerId: user._id,
      ownerDisplayName: user.displayName ?? user.name ?? undefined,
      status: 'active',
      gracePeriodStart: undefined,
      gracePeriodEnd: undefined,
      reclaimDeadline: undefined,
      updatedAt: now,
    })

    const claimantWasActive = existingMembership?.status === 'active'
    await upsertMembership(ctx, {
      userId: user._id,
      campId: camp._id,
      role: 'owner',
      status: 'active',
    })

    if (previousOwnerId && previousOwnerId !== user._id) {
      const previousOwnerMembership = await getMembership(ctx, previousOwnerId, camp._id)
      if (previousOwnerMembership?.role === 'owner') {
        await ctx.db.patch(previousOwnerMembership._id, {
          role: 'member',
          updatedAt: now,
        })
      }
    }

    await ctx.db.insert('campSlotTransactions', {
      userId: user._id,
      type: 'member_claim',
      amount: 0,
      campId: camp._id,
      metadata: previousOwnerId ? { previousOwnerId } : {},
      createdAt: now,
    })

    if (!claimantWasActive) {
      await refreshActiveMemberCount(ctx, camp._id)
    }

    const claimedCamp = await ctx.db.get(camp._id)
    if (!claimedCamp) {
      throwUserError('Camp not found')
    }

    return { success: true as const, camp: claimedCamp }
  },
})

// ── Backfill Migration: Admin account setup + required camp ownership ──

/**
 * Backfill mutation to:
 * 1. Set ownerId on all camps that don't have one
 * 2. Add admin@bondfires.org as an active camp member
 *    - owner when the admin account owns the camp
 *    - moderator when another user owns the camp
 * 3. Set admin roles without demoting legacy isAdmin accounts
 *
 * Run against prod via Convex dashboard or CLI:
 *   npx convex run --prod camps:adminBackfill
 */
export const adminBackfill = mutation({
  args: {},
  handler: async (ctx) => {
    const user = await getCurrentUser(ctx)
    if (!isAdmin(user)) {
      throw new Error('Only admins can run this backfill')
    }

    const now = Date.now()

    // Find the canonical admin user
    const adminUser = await ctx.db
      .query('users')
      .withIndex('email', (q) => q.eq('email', 'admin@bondfires.org'))
      .first()

    if (!adminUser) {
      return {
        error: 'Admin user admin@bondfires.org not found. Create the admin account first.',
      }
    }

    const result = {
      campsOwnerSet: 0,
      campsAlreadyOwned: 0,
      adminMembershipsAdded: 0,
      adminMembershipsUpdated: 0,
      adminMembershipsAlreadyPresent: 0,
      activeMemberCountsRefreshed: 0,
      adminRoleSet: 0,
      adminFlagSet: 0,
      userRolesSet: 0,
      usersScanned: 0,
    }

    const camps = await ctx.db.query('camps').collect()
    for (const camp of camps) {
      let ownerId = camp.ownerId
      if (!camp.ownerId) {
        await ctx.db.patch(camp._id, {
          ownerId: adminUser._id,
          updatedAt: now,
        })
        ownerId = adminUser._id
        result.campsOwnerSet += 1
      } else {
        result.campsAlreadyOwned += 1
      }

      const adminMembershipRole = ownerId === adminUser._id ? 'owner' : 'moderator'
      const existingMembership = await getMembership(ctx, adminUser._id, camp._id)
      if (!isUserEligibleForCamp(adminUser, camp)) {
        if (existingMembership?.status === 'active') {
          await ctx.db.patch(existingMembership._id, {
            status: 'rejected',
            moderationReason: 'Administrative account is outside this camp age group.',
            rejectedAt: now,
            updatedAt: now,
          })
          await refreshActiveMemberCount(ctx, camp._id)
        }
        continue
      }
      if (!existingMembership) {
        await upsertMembership(ctx, {
          userId: adminUser._id,
          campId: camp._id,
          role: adminMembershipRole,
          status: 'active',
        })
        result.adminMembershipsAdded += 1
        await refreshActiveMemberCount(ctx, camp._id)
        result.activeMemberCountsRefreshed += 1
      } else if (
        existingMembership.role !== adminMembershipRole ||
        existingMembership.status !== 'active'
      ) {
        await upsertMembership(ctx, {
          userId: adminUser._id,
          campId: camp._id,
          role: adminMembershipRole,
          status: 'active',
        })
        result.adminMembershipsUpdated += 1
        await refreshActiveMemberCount(ctx, camp._id)
        result.activeMemberCountsRefreshed += 1
      } else {
        result.adminMembershipsAlreadyPresent += 1
      }
    }

    const users = await ctx.db.query('users').collect()
    result.usersScanned = users.length

    for (const u of users) {
      const updates: { role?: 'admin' | 'user'; isAdmin?: true; updatedAt?: number } = {}
      if (u._id === adminUser._id) {
        if (u.role !== 'admin') {
          updates.role = 'admin'
          result.adminRoleSet += 1
        }
        if (u.isAdmin !== true) {
          updates.isAdmin = true
          result.adminFlagSet += 1
        }
      } else if (u.isAdmin === true && u.role !== 'admin') {
        updates.role = 'admin'
        result.adminRoleSet += 1
      } else if (!u.role) {
        updates.role = 'user'
        result.userRolesSet += 1
      }

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(u._id, {
          ...updates,
          updatedAt: now,
        })
      }
    }

    return result
  },
})

export const adminBackfillAdmin = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now()

    const adminUser = await ctx.db
      .query('users')
      .withIndex('email', (q) => q.eq('email', 'admin@bondfires.org'))
      .first()

    if (!adminUser) {
      return {
        error: 'Admin user admin@bondfires.org not found. Create the admin account first.',
      }
    }

    const result = {
      campsOwnerSet: 0,
      campsAlreadyOwned: 0,
      adminMembershipsAdded: 0,
      adminMembershipsUpdated: 0,
      adminMembershipsAlreadyPresent: 0,
      activeMemberCountsRefreshed: 0,
      adminRoleSet: 0,
      adminFlagSet: 0,
      userRolesSet: 0,
      usersScanned: 0,
    }

    const camps = await ctx.db.query('camps').collect()
    for (const camp of camps) {
      let ownerId = camp.ownerId
      if (!camp.ownerId) {
        await ctx.db.patch(camp._id, {
          ownerId: adminUser._id,
          updatedAt: now,
        })
        ownerId = adminUser._id
        result.campsOwnerSet += 1
      } else {
        result.campsAlreadyOwned += 1
      }

      const adminMembershipRole = ownerId === adminUser._id ? 'owner' : 'moderator'
      const existingMembership = await getMembership(ctx, adminUser._id, camp._id)
      if (!isUserEligibleForCamp(adminUser, camp)) {
        if (existingMembership?.status === 'active') {
          await ctx.db.patch(existingMembership._id, {
            status: 'rejected',
            moderationReason: 'Administrative account is outside this camp age group.',
            rejectedAt: now,
            updatedAt: now,
          })
          await refreshActiveMemberCount(ctx, camp._id)
        }
        continue
      }
      if (!existingMembership) {
        await upsertMembership(ctx, {
          userId: adminUser._id,
          campId: camp._id,
          role: adminMembershipRole,
          status: 'active',
        })
        result.adminMembershipsAdded += 1
        await refreshActiveMemberCount(ctx, camp._id)
        result.activeMemberCountsRefreshed += 1
      } else if (
        existingMembership.role !== adminMembershipRole ||
        existingMembership.status !== 'active'
      ) {
        await upsertMembership(ctx, {
          userId: adminUser._id,
          campId: camp._id,
          role: adminMembershipRole,
          status: 'active',
        })
        result.adminMembershipsUpdated += 1
        await refreshActiveMemberCount(ctx, camp._id)
        result.activeMemberCountsRefreshed += 1
      } else {
        result.adminMembershipsAlreadyPresent += 1
      }
    }

    const users = await ctx.db.query('users').collect()
    result.usersScanned = users.length

    for (const u of users) {
      const updates: { role?: 'admin' | 'user'; isAdmin?: true; updatedAt?: number } = {}
      if (u._id === adminUser._id) {
        if (u.role !== 'admin') {
          updates.role = 'admin'
          result.adminRoleSet += 1
        }
        if (u.isAdmin !== true) {
          updates.isAdmin = true
          result.adminFlagSet += 1
        }
      } else if (u.isAdmin === true && u.role !== 'admin') {
        updates.role = 'admin'
        result.adminRoleSet += 1
      } else if (!u.role) {
        updates.role = 'user'
        result.userRolesSet += 1
      }

      if (Object.keys(updates).length > 0) {
        await ctx.db.patch(u._id, {
          ...updates,
          updatedAt: now,
        })
      }
    }

    return result
  },
})

// ── Admin-Only Mutations ──

/**
 * Transfer camp ownership to another user.
 * Only callable by admin users (checked via user.role).
 */
export const setOwner = mutation({
  args: {
    campId: v.id('camps'),
    newOwnerId: v.id('users'),
  },
  handler: async (ctx, args) => {
    const currentUser = await getCurrentUser(ctx)
    if (!isAdmin(currentUser)) {
      throw new Error('Only admins can transfer camp ownership')
    }

    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throw new Error('Camp not found')
    }

    const newOwner = await ctx.db.get(args.newOwnerId)
    if (!newOwner) {
      throw new Error('New owner user not found')
    }
    assertUserCanAccessCamp(newOwner, camp)

    const previousOwnerId = camp.ownerId
    const now = Date.now()

    // Update camp ownerId
    await ctx.db.patch(args.campId, {
      ownerId: args.newOwnerId,
      ownerDisplayName: newOwner.displayName ?? newOwner.name ?? undefined,
      updatedAt: now,
    })

    const newOwnerMembership = await getMembership(ctx, args.newOwnerId, args.campId)
    const newOwnerWasActive = newOwnerMembership?.status === 'active'
    await upsertMembership(ctx, {
      userId: args.newOwnerId,
      campId: args.campId,
      role: 'owner',
      status: 'active',
    })
    if (!newOwnerWasActive) {
      await refreshActiveMemberCount(ctx, args.campId)
    }

    if (previousOwnerId && previousOwnerId !== args.newOwnerId) {
      const prevOwnerMembership = await getMembership(ctx, previousOwnerId, args.campId)
      if (prevOwnerMembership && prevOwnerMembership.role === 'owner') {
        await ctx.db.patch(prevOwnerMembership._id, {
          role: 'member',
          updatedAt: now,
        })
      }
    }

    return { campId: args.campId, previousOwnerId, newOwnerId: args.newOwnerId }
  },
})

// ── Member Management ──

function normalizeModerationReason(reason: string | undefined) {
  const trimmed = reason?.trim()
  if (!trimmed) return undefined
  if (trimmed.length > 500) {
    throwUserError('Moderation reason must be 500 characters or less')
  }
  return trimmed
}

/** Assert caller can moderate the target membership and return it. */
async function assertCanModerateMember(ctx: MutationCtx, membershipId: Id<'campMembers'>) {
  const caller = await getCurrentUser(ctx)
  const targetMembership = await ctx.db.get(membershipId)
  if (!targetMembership) {
    throwUserError('Membership not found')
  }

  const camp = await ctx.db.get(targetMembership.campId)
  if (!camp) {
    throwUserError('Camp not found')
  }

  // Cannot target the camp owner
  if (targetMembership.role === 'owner') {
    throwUserError('The camp owner cannot be moderated')
  }

  // Admins bypass camp membership and camp status checks.
  if (isAdmin(caller)) {
    return targetMembership
  }

  if (!isOwnerManageableCampStatus(camp.status)) {
    throwUserError('This camp cannot be managed in its current state')
  }

  const callerMembership = await getMembership(ctx, caller._id, targetMembership.campId)
  if (
    !callerMembership ||
    callerMembership.status !== 'active' ||
    (callerMembership.role !== 'owner' && callerMembership.role !== 'moderator')
  ) {
    throwUserError('You do not have permission to manage members in this camp')
  }

  // Only owners can moderate other moderators
  if (targetMembership.role === 'moderator' && callerMembership.role !== 'owner') {
    throwUserError('Only the camp owner can moderate other moderators')
  }

  return targetMembership
}

/** Remove a member from the camp entirely. They can rejoin or re-request. */
export const removeMember = mutation({
  args: {
    membershipId: v.id('campMembers'),
  },
  handler: async (ctx, args) => {
    const targetMembership = await assertCanModerateMember(ctx, args.membershipId)
    const targetUserId = targetMembership.userId
    const targetCampId = targetMembership.campId
    await ctx.db.delete(args.membershipId)
    await refreshActiveMemberCount(ctx, targetCampId)

    // Log admin audit
    const caller = await getCurrentUser(ctx)
    if (isAdmin(caller)) {
      const camp = await ctx.db.get(targetCampId)
      await ctx.runMutation(internal.adminAudit.internalLogAdminAction, {
        adminId: caller._id,
        action: 'member_remove',
        targetType: 'user',
        targetId: targetUserId,
        metadata: {
          campName: camp?.name,
          membershipId: args.membershipId,
        },
      })
    }

    return { removed: true }
  },
})

/** Ban a member from the camp. Sets status to 'banned'. */
export const banMember = mutation({
  args: {
    membershipId: v.id('campMembers'),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const targetMembership = await assertCanModerateMember(ctx, args.membershipId)
    if (targetMembership.status === 'banned') {
      throwUserError('This member is already banned')
    }

    const now = Date.now()
    await ctx.db.patch(args.membershipId, {
      status: 'banned',
      moderationReason: normalizeModerationReason(args.reason),
      updatedAt: now,
    })
    await refreshActiveMemberCount(ctx, targetMembership.campId)

    // Log admin audit
    const caller = await getCurrentUser(ctx)
    if (isAdmin(caller)) {
      const camp = await ctx.db.get(targetMembership.campId)
      await ctx.runMutation(internal.adminAudit.internalLogAdminAction, {
        adminId: caller._id,
        action: 'member_ban',
        targetType: 'user',
        targetId: targetMembership.userId,
        metadata: {
          reason: normalizeModerationReason(args.reason),
          campName: camp?.name,
          membershipId: args.membershipId,
        },
      })
    }

    return { banned: true }
  },
})

/** Unban a member — deletes the membership row entirely so they start fresh. */
export const unbanMember = mutation({
  args: {
    membershipId: v.id('campMembers'),
  },
  handler: async (ctx, args) => {
    const targetMembership = await assertCanModerateMember(ctx, args.membershipId)
    if (targetMembership.status !== 'banned') {
      throwUserError('This member is not banned')
    }

    await ctx.db.delete(args.membershipId)
    return { unbanned: true }
  },
})

/** List active (and optionally pending) members for a camp. Manager-only. */
export const listCampMembers = query({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp || !isCampVisibleStatus(camp.status)) {
      throwUserError('Camp not found')
    }

    // Only owners and moderators can list members
    const user = await getCurrentUser(ctx)
    const callerMembership = await getMembership(ctx, user._id, args.campId)
    if (
      !isAdmin(user) &&
      (!callerMembership ||
        callerMembership.status !== 'active' ||
        (callerMembership.role !== 'owner' && callerMembership.role !== 'moderator'))
    ) {
      throwUserError('You do not have permission to view members')
    }

    const memberships = await ctx.db
      .query('campMembers')
      .withIndex('by_camp_status', (q) => q.eq('campId', args.campId).eq('status', 'active'))
      .collect()

    // Join with users table
    const members = await Promise.all(
      memberships.map(async (m) => {
        const userDoc = await ctx.db.get(m.userId)
        return {
          membershipId: m._id,
          userId: m.userId,
          role: m.role,
          status: m.status,
          muted: m.muted,
          moderationReason: m.moderationReason,
          joinedAt: m.joinedAt ?? m.createdAt,
          name: userDoc?.name,
          displayName: userDoc?.displayName,
          photoUrl: userDoc?.photoUrl,
        }
      }),
    )

    // Sort: owner first, then moderators, then members, then by joined date
    const roleOrder = { owner: 0, moderator: 1, member: 2 }
    members.sort((a, b) => {
      const roleDiff = (roleOrder[a.role] ?? 3) - (roleOrder[b.role] ?? 3)
      if (roleDiff !== 0) return roleDiff
      return (a.joinedAt ?? 0) - (b.joinedAt ?? 0)
    })

    return members
  },
})

/** List banned members for a camp. Manager-only. */
export const getBannedMembers = query({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const camp = await ctx.db.get(args.campId)
    if (!camp || !isCampVisibleStatus(camp.status)) {
      throwUserError('Camp not found')
    }

    // Only owners and moderators can view banned members
    const user = await getCurrentUser(ctx)
    const callerMembership = await getMembership(ctx, user._id, args.campId)
    if (
      !isAdmin(user) &&
      (!callerMembership ||
        callerMembership.status !== 'active' ||
        (callerMembership.role !== 'owner' && callerMembership.role !== 'moderator'))
    ) {
      throwUserError('You do not have permission to view banned members')
    }

    const bannedMemberships = await ctx.db
      .query('campMembers')
      .withIndex('by_camp_status', (q) => q.eq('campId', args.campId).eq('status', 'banned'))
      .collect()

    // Join with users table
    const bannedMembers = await Promise.all(
      bannedMemberships.map(async (m) => {
        const userDoc = await ctx.db.get(m.userId)
        return {
          membershipId: m._id,
          userId: m.userId,
          role: m.role,
          moderationReason: m.moderationReason,
          updatedAt: m.updatedAt,
          name: userDoc?.name,
          displayName: userDoc?.displayName,
          photoUrl: userDoc?.photoUrl,
        }
      }),
    )

    // Sort by ban date (most recent first)
    bannedMembers.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

    return bannedMembers
  },
})

const campSettingsFields = {
  name: v.optional(v.string()),
  theme: v.optional(v.string()),
  purpose: v.optional(v.string()),
  icon: v.optional(v.string()),
  color: v.optional(v.string()),
  defaultPrompt: v.optional(v.string()),
  rules: v.optional(
    v.object({
      access: v.object({
        gender: v.optional(
          v.object({
            value: v.union(v.literal('male'), v.literal('female'), v.literal('any')),
            visibilityMode: accessVisibilityModeValidator,
          }),
        ),
        allowedTiers: v.optional(
          v.object({
            value: v.array(
              v.union(v.literal('free'), v.literal('plus'), v.literal('premium'), v.literal('pro')),
            ),
            visibilityMode: v.union(v.literal('hide'), v.literal('gate')),
          }),
        ),
        inviteOnly: v.optional(
          v.object({
            value: v.boolean(),
            visibilityMode: accessVisibilityModeValidator,
          }),
        ),
        minAge: v.optional(
          v.object({
            value: v.number(),
            visibilityMode: accessVisibilityModeValidator,
          }),
        ),
        maxAge: v.optional(
          v.object({
            value: v.number(),
            visibilityMode: accessVisibilityModeValidator,
          }),
        ),
      }),
      participation: v.object({
        maxDurationMs: v.optional(v.number()),
        maxResponses: v.optional(v.number()),
      }),
      advisory: v.object({
        guidelines: v.optional(v.array(v.string())),
        requiresTradeTags: v.optional(v.boolean()),
      }),
    }),
  ),
  nameOverride: v.optional(v.string()),
  access: v.optional(v.union(v.literal('open'), v.literal('approval'), v.literal('invite'))),
  status: v.optional(
    v.union(
      v.literal('active'),
      v.literal('frozen'),
      v.literal('grace'),
      v.literal('inactive'),
      v.literal('archived'),
    ),
  ),
}

/**
 * Update camp settings.
 * Callable by the camp owner or an admin.
 */
export const updateSettings = mutation({
  args: {
    campId: v.id('camps'),
    ...campSettingsFields,
  },
  handler: async (ctx, args) => {
    const { campId, ...fields } = args
    const user = await getCurrentUser(ctx)

    const camp = await ctx.db.get(campId)
    if (!camp) {
      throw new Error('Camp not found')
    }

    if (!isAdmin(user) && camp.ownerId !== user._id) {
      throw new Error('Only the camp owner or an admin can update camp settings')
    }

    if (!isAdmin(user) && !isOwnerManageableCampStatus(camp.status)) {
      throw new Error('This camp cannot be managed in its current state')
    }

    // Visibility and rules have their own owner mutations with tier checks
    // (changeCampVisibility, updateCampRules). Only admins write them raw.
    if (!isAdmin(user) && (fields.access !== undefined || fields.rules !== undefined)) {
      throwUserError('Change visibility and rules from camp settings')
    }

    if (fields.status !== undefined) {
      if (fields.status === 'archived' && camp.isLaunchCamp === true) {
        throw new Error('Launch camps cannot be archived')
      }
      if (!isAdmin(user)) {
        const ownerStatusChange =
          camp.ownerId === user._id && (fields.status === 'frozen' || fields.status === 'archived')
        if (!ownerStatusChange) {
          throw new Error('Only admins can change camp status')
        }
      }
    }

    const now = Date.now()
    const updates: Record<string, unknown> = { updatedAt: now }

    if (fields.name !== undefined) updates.name = fields.name
    if (fields.theme !== undefined) updates.theme = fields.theme
    if (fields.purpose !== undefined) updates.purpose = fields.purpose
    if (fields.icon !== undefined) updates.icon = fields.icon
    if (fields.color !== undefined) updates.color = fields.color
    if (fields.defaultPrompt !== undefined) updates.defaultPrompt = fields.defaultPrompt
    if (fields.rules !== undefined) updates.rules = fields.rules
    if (fields.nameOverride !== undefined) updates.nameOverride = fields.nameOverride
    if (fields.access !== undefined) updates.access = fields.access
    if (fields.status !== undefined) {
      updates.status = fields.status
      if (fields.status === 'archived' && camp.status !== 'archived') {
        updates.archivedAt = now
      }
      if (fields.status === 'archived') {
        updates.access = 'invite'
      }
    }

    await ctx.db.patch(campId, updates)

    return campId
  },
})

const tierValidator = v.union(
  v.literal('free'),
  v.literal('plus'),
  v.literal('premium'),
  v.literal('pro'),
)
const nullableNumber = v.union(v.number(), v.null())

const campRulesInputValidator = v.object({
  gender: v.optional(v.union(v.literal('any'), v.literal('male'), v.literal('female'))),
  minAge: v.optional(nullableNumber),
  maxAge: v.optional(nullableNumber),
  allowedTiers: v.optional(v.array(tierValidator)),
  visibilityMode: v.optional(accessVisibilityModeValidator),
  maxDurationMinutes: v.optional(nullableNumber),
  maxResponses: v.optional(nullableNumber),
  requiresTradeTags: v.optional(v.boolean()),
  guidelines: v.optional(v.array(v.string())),
})

/**
 * Load a camp for an owner settings edit. The owner (or an admin) may edit;
 * moderators manage members but not settings.
 */
async function assertCanEditCampSettings(ctx: MutationCtx, campId: Id<'camps'>) {
  const user = await getCurrentUser(ctx)
  const camp = await ctx.db.get(campId)
  if (!camp) {
    throwUserError('Camp not found')
  }
  if (isAdmin(user)) {
    return { camp, user }
  }
  if (camp.ownerId !== user._id) {
    throwUserError('Only the camp owner can change camp settings')
  }
  if (!isOwnerManageableCampStatus(camp.status)) {
    throwUserError('This camp cannot be managed in its current state')
  }
  return { camp, user }
}

/** Owner: rename the camp or change its purpose or prompt. */
export const updateCampDetails = mutation({
  args: {
    campId: v.id('camps'),
    name: v.optional(v.string()),
    purpose: v.optional(v.string()),
    defaultPrompt: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { camp } = await assertCanEditCampSettings(ctx, args.campId)
    const patch = buildCampDetailsPatch(camp, args)
    await ctx.db.patch(camp._id, { ...patch, updatedAt: Date.now() })
    return camp._id
  },
})

/** Owner: edit who can join and how the camp's videos and responses work. */
export const updateCampRules = mutation({
  args: {
    campId: v.id('camps'),
    rules: campRulesInputValidator,
  },
  handler: async (ctx, args) => {
    const { camp } = await assertCanEditCampSettings(ctx, args.campId)
    const rules = buildCampRules(camp.rules, args.rules, getCampAgeBand(camp))
    await ctx.db.patch(camp._id, { rules, updatedAt: Date.now() })
    return camp._id
  },
})

/**
 * Owner: switch a camp between public (open / approval) and private (invite).
 *
 * - Going public needs Pro, the same bar as createPublicCamp. It costs no
 *   kindling: the camp already burns one a month either way.
 * - Going private removes pending join requests (only invite codes get people
 *   in now). Members stay; only the owner can spark from then on.
 * - Going open approves pending requests that still meet the resulting join rules.
 */
export const changeCampVisibility = mutation({
  args: {
    campId: v.id('camps'),
    access: accessValidator,
  },
  handler: async (ctx, args) => {
    const { camp, user } = await assertCanEditCampSettings(ctx, args.campId)
    const result = { campId: camp._id, approvedRequests: 0, removedRequests: 0 }
    if (camp.access === args.access) {
      return result
    }

    if (!isAdmin(user)) {
      if (camp.isLaunchCamp === true) {
        throwUserError('Launch camps can’t change visibility')
      }
      if (isPublicAccess(args.access)) {
        const tier = await getEntitlementSubscriptionTier(ctx, user._id)
        if (TIER_RANK[tier] < TIER_RANK.pro) {
          throwUserError('Public camps need Pro')
        }
      }
    }

    const now = Date.now()
    const visibilityPatch = buildVisibilityPatch(camp, args.access)
    const nextCamp = { ...camp, ...visibilityPatch }
    const pending = await ctx.db
      .query('campMembers')
      .withIndex('by_camp_status', (q) => q.eq('campId', camp._id).eq('status', 'pending'))
      .collect()

    if (args.access === 'invite') {
      for (const request of pending) {
        await ctx.db.delete(request._id)
        result.removedRequests++
      }
    } else if (args.access === 'open') {
      for (const request of pending) {
        const requester = await ctx.db.get(request.userId)
        if (!requester || !isUserEligibleForCamp(requester, nextCamp)) {
          continue
        }
        const tier = await getEntitlementSubscriptionTier(ctx, requester._id)
        // Evaluate against the resulting public rules, without treating this
        // pending request as a reason to deny joining.
        if (!evaluateJoinRules(nextCamp, requester, tier, null).canJoin) {
          continue
        }
        await ctx.db.patch(request._id, {
          status: 'active',
          approvedAt: now,
          joinedAt: request.joinedAt ?? now,
          updatedAt: now,
        })
        await ctx.scheduler.runAfter(0, internal.sendNotification.notifyAccessApproved, {
          campId: camp._id,
          userId: request.userId,
        })
        await ctx.scheduler.runAfter(0, internal.sendNotification.emailAccessApproved, {
          campId: camp._id,
          userId: request.userId,
        })
        result.approvedRequests++
      }
    }

    await ctx.db.patch(camp._id, { ...visibilityPatch, updatedAt: now })
    if (result.approvedRequests > 0) {
      await refreshActiveMemberCount(ctx, camp._id)
    }
    return result
  },
})

/**
 * Archive a camp. Owner-only (or admin).
 * Sets status to 'archived', records archivedAt, and switches access to 'invite'
 * to prevent new members from joining. Launch camps cannot be archived.
 */
export const archiveCamp = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)

    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }

    if (camp.isLaunchCamp === true) {
      throwUserError('Launch camps cannot be archived')
    }

    if (!isAdmin(user) && camp.ownerId !== user._id) {
      throwUserError('Only the camp owner or an admin can archive this camp')
    }

    const now = Date.now()

    await ctx.db.patch(args.campId, {
      status: 'archived',
      archivedAt: camp.archivedAt ?? now,
      access: 'invite',
      updatedAt: now,
    })

    // Log admin audit if performed by an admin
    if (isAdmin(user)) {
      await ctx.runMutation(internal.adminAudit.internalLogAdminAction, {
        adminId: user._id,
        action: 'camp_archive',
        targetType: 'camp',
        targetId: args.campId,
        metadata: {
          campName: camp.name,
          previousStatus: camp.status,
        },
      })
    }

    return args.campId
  },
})

/**
 * Unarchive a camp. Owner-only (or admin).
 * Restores status to 'active' and clears archivedAt.
 * Launch camps cannot be unarchived directly (always active).
 */
export const unarchiveCamp = mutation({
  args: {
    campId: v.id('camps'),
  },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx)

    const camp = await ctx.db.get(args.campId)
    if (!camp) {
      throwUserError('Camp not found')
    }

    if (camp.status !== 'archived') {
      throwUserError('Camp is not archived')
    }

    if (!isAdmin(user) && camp.ownerId !== user._id) {
      throwUserError('Only the camp owner or an admin can unarchive this camp')
    }

    const now = Date.now()

    await ctx.db.patch(args.campId, {
      status: 'active',
      archivedAt: undefined,
      updatedAt: now,
    })

    // Log admin audit if performed by an admin
    if (isAdmin(user)) {
      await ctx.runMutation(internal.adminAudit.internalLogAdminAction, {
        adminId: user._id,
        action: 'camp_unarchive',
        targetType: 'camp',
        targetId: args.campId,
        metadata: {
          campName: camp.name,
          previousStatus: camp.status,
        },
      })
    }

    return args.campId
  },
})
