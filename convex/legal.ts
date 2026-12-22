import { v } from 'convex/values'
import { mutation, query } from './_generated/server'
import { auth } from './auth'
import {
  AI_CONSENT_VERSION,
  CURRENT_COMMUNITY_GUIDELINES_VERSION,
  CURRENT_TERMS_VERSION,
  hasCurrentLegalAcceptance,
} from './contentSafety'
import { throwUserError } from './errors'

export const getAcceptanceStatus = query({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) return null
    const user = await ctx.db.get(userId)
    return {
      accepted: hasCurrentLegalAcceptance(user),
      aiEnabled: user?.aiConsent?.version === AI_CONSENT_VERSION ? user.aiConsent.enabled : null,
      termsVersion: CURRENT_TERMS_VERSION,
      communityGuidelinesVersion: CURRENT_COMMUNITY_GUIDELINES_VERSION,
      acceptedAt: user?.legalAcceptedAt,
    }
  },
})

export const acceptCurrent = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await auth.getUserId(ctx)
    if (!userId) throwUserError('Not authenticated')
    const now = Date.now()
    await ctx.db.patch(userId, {
      acceptedTermsVersion: CURRENT_TERMS_VERSION,
      acceptedCommunityGuidelinesVersion: CURRENT_COMMUNITY_GUIDELINES_VERSION,
      legalAcceptedAt: now,
      updatedAt: now,
    })
    return { acceptedAt: now }
  },
})

export const setAIConsent = mutation({
  args: { enabled: v.boolean(), version: v.number() },
  handler: async (ctx, { enabled, version }) => {
    const id = await auth.getUserId(ctx)
    const user = id ? await ctx.db.get(id) : null
    if (!user || user.accountDeletionStatus) throwUserError('Not authenticated')
    // Older disclosures cannot grant a new permission. Always allow withdrawal.
    if (enabled && version !== AI_CONSENT_VERSION) throwUserError('Update Bondfires to enable AI.')
    const prior = user.aiConsent
    if (prior?.enabled === enabled && prior.version === AI_CONSENT_VERSION) return
    await ctx.db.patch(user._id, {
      aiConsent: {
        enabled,
        version: AI_CONSENT_VERSION,
        revision: (prior?.revision ?? 0) + 1,
        updatedAt: Date.now(),
      },
    })
  },
})
