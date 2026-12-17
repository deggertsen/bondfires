import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()
crons.interval(
  'nudge stalled segment uploads',
  { minutes: 15 },
  internal.uploadResumeNudges.startSweep,
)

// Abandoned uploads are only due after a week, so an hourly indexed sweep is enough.
// Cancelled tombstones retry hourly. Reconciliation catches legacy orphans once a day;
// explicit deletion already calls cancelSegmentMedia and stays immediate.
crons.interval('cleanup internal segment media', { hours: 1 }, internal.segmentMedia.cleanup, {})
crons.interval(
  'retry cancelled segment media tombstones',
  { hours: 1 },
  internal.segmentMedia.cleanup,
  {
    mode: 'cancelled',
  },
)
crons.interval('reconcile segment media', { hours: 24 }, internal.segmentMedia.cleanup, {
  mode: 'reconcile',
})

// Age-band reads enforce birthday transitions immediately. These bounded,
// self-paginating sweeps remove stale membership rows and Hearth participants.
crons.daily(
  'reconcile camp age memberships',
  { hourUTC: 0, minuteUTC: 30 },
  internal.ageSafetyMaintenance.reconcileCampMemberships,
  {},
)
crons.daily(
  'reconcile hearth age participants',
  { hourUTC: 0, minuteUTC: 45 },
  internal.ageSafetyMaintenance.reconcileHearthParticipants,
  {},
)

crons.interval('cleanup stale presence', { minutes: 1 }, internal.presence.cleanupStalePresence)

// Account deletion normally self-schedules each bounded batch. This hourly
// sweep recovers jobs if a scheduler delivery or worker process was interrupted.
crons.interval('resume stale account deletions', { hours: 1 }, internal.accountDeletion.resumeStale)

crons.interval('resume retention cleanup', { minutes: 5 }, internal.retentionCleanup.resumeStale)

// Store webhooks are the fast path; bounded authoritative re-verification is
// the backstop for missed, delayed, or out-of-order notifications.
crons.interval(
  'reconcile store subscriptions',
  { hours: 6 },
  internal.storeBillingActions.reconcileSubscriptions,
  { limit: 20 },
)

// Process frozen camps whose 30-day reclaim window has expired.
// Runs daily at 9:00 UTC to catch expired reclaim deadlines.
crons.daily(
  'process expired camp reclaims',
  { hourUTC: 9, minuteUTC: 0 },
  internal.subscriptions.processExpiredReclaims,
)

// Grant 3 free monthly kindling to Pro subscribers.
// Idempotent: uses billing-period checks so it's safe to run multiple times.
// Runs daily at 10:00 UTC, before camp kindling consumption.
crons.daily(
  'grant daily pro kindling',
  { hourUTC: 10, minuteUTC: 0 },
  internal.campKindling.grantDailyProKindling,
)

// Burn 1 kindling per active public camp on its monthly consumption anniversary.
// Idempotent: uses camp-period checks so it's safe to run multiple times.
// Runs daily at 10:30 UTC after monthly grants have landed.
crons.daily(
  'burn daily camp kindling',
  { hourUTC: 10, minuteUTC: 30 },
  internal.campKindling.burnDailyCampKindling,
)

// Move expired grace-period public camps to inactive.
// Runs daily at 11:00 UTC after monthly camp kindling consumption.
crons.daily(
  'expire grace period camps',
  { hourUTC: 11, minuteUTC: 0 },
  internal.campKindling.expireGracePeriodCamps,
)

// Purge client telemetry logs older than 30 days.
// Runs daily at 12:00 UTC.
crons.daily('purge old client logs', { hourUTC: 12, minuteUTC: 0 }, internal.clientLogs.purgeOld)

// Missed-push digest rows are only shown for 7 days; keep 30 for diagnostics.
crons.daily(
  'purge old missed push log',
  { hourUTC: 12, minuteUTC: 10 },
  internal.missedPush.purgeOld,
  {},
)

crons.daily(
  'cleanup stale abuse windows',
  { hourUTC: 12, minuteUTC: 20 },
  internal.abuseLimits.cleanupStale,
)

crons.daily(
  'purge old store billing events',
  { hourUTC: 12, minuteUTC: 25 },
  internal.storeBilling.purgeOldEvents,
)

// Cleanup expired invite codes.
// Runs daily at 12:30 UTC, after log purge.
crons.daily(
  'cleanup expired invite codes',
  { hourUTC: 12, minuteUTC: 30 },
  internal.inviteCodes.cleanupExpiredInviteCodes,
)

// Cleanup archived camps past the 30-day retention window.
// Runs daily at 13:00 UTC — atomically claims Camps, then resumes bounded cleanup.
crons.daily(
  'cleanup archived camps',
  { hourUTC: 13, minuteUTC: 0 },
  internal.cleanup.dailyCleanupArchivedCamps,
)

// Repair bondfire.videoCount drift and backfill countedAt markers.
// Self-paginates; logs video:count_drift for any disagreement it heals.
// Runs daily at 13:30 UTC, between archived-camp cleanup and reconciliation.
crons.daily(
  'repair bondfire video counts',
  { hourUTC: 13, minuteUTC: 30 },
  internal.videoCountRepair.repairVideoCounts,
  {},
)

// Run daily camp kindling reconciliation at 14:00 UTC.
// Compares ledger against verified store purchases and logs discrepancies.
crons.daily(
  'daily kindling reconciliation',
  { hourUTC: 14, minuteUTC: 0 },
  internal.reconciliation.dailyReconciliation,
)

// Enforce bondfire-level video retention: Plus/Free = 30-day expiry from
// newest activity in the bondfire thread. An entire bondfire (spark + all
// responses) is deleted when no video in the thread is newer than 30 days.
// Premium and Pro owners have unlimited retention and are always skipped.
// Runs daily at 15:00 UTC, after all other daily cleanup jobs.
//
// TODO: Increase frequency as traffic grows (every 6h → every 1h) to avoid
// large batch backlogs.
crons.daily(
  'enforce bondfire video retention',
  { hourUTC: 15, minuteUTC: 0 },
  internal.bondfireRetention.enforceBondfireRetention,
)

// Delete video transcripts whose parent bondfire/response was deleted by any
// of the deletion cascades (retention, failure cleanup, user deletes, camp
// cleanup). Runs at 15:30 UTC, right after retention so its orphans are swept
// the same day.
crons.daily(
  'sweep orphaned video transcripts',
  { hourUTC: 15, minuteUTC: 30 },
  internal.ai.sweepOrphanedTranscripts,
  {},
)

// Send daily unwatched-activity digests (and 72h nudges) to users whose
// local digest window (~5pm) just opened. Runs hourly so every timezone
// gets local-evening delivery; idempotent via notificationDeliveries.
crons.hourly('send digest reminders', { minuteUTC: 10 }, internal.digest.runHourlySweep)

// Delete Hearth draft bondfires whose 24h recording window lapsed without a
// recording. Invalidates invite codes and claims so shared links stop working.
crons.hourly(
  'cleanup expired draft bondfires',
  { minuteUTC: 30 },
  internal.personalBondfires.cleanupExpiredDrafts,
)

// Final push + email warning to owners of frozen/inactive camps whose
// reclaim deadline is within 3 days. Idempotent via notificationDeliveries.
crons.daily(
  'send camp reclaim warnings',
  { hourUTC: 16, minuteUTC: 0 },
  internal.sendNotification.sendReclaimWarnings,
)

crons.daily(
  'cleanup imported media',
  { hourUTC: 16, minuteUTC: 30 },
  internal.mediaImports.cleanup,
  {},
)

crons.interval(
  'recover caption processing',
  { minutes: 5 },
  internal.segmentTranscription.recover,
  {},
)

// One-shot index of thread participation. scanPage reschedules itself; this
// kick only restarts it if a page stalled. It no-ops once the job is complete.
crons.interval(
  'index thread memberships',
  { minutes: 5 },
  internal.threadMembershipBackfill.kick,
  {},
)

export default crons
