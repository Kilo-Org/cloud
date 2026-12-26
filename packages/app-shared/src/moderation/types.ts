/**
 * Shared moderation contracts for the web and mobile apps.
 *
 * Values must stay in sync with the moderation schema and router in
 * `apps/web` (see the moderation slice of the plan). Keep these as `as const`
 * values and arrays so both apps and Zod schemas can consume one source of
 * truth.
 */

export const MODERATION_SURFACE = {
  ai_output: 'ai_output',
  pr_discussion_content: 'pr_discussion_content',
  pr_discussion_user: 'pr_discussion_user',
} as const;
export const MODERATION_SURFACES = [
  MODERATION_SURFACE.ai_output,
  MODERATION_SURFACE.pr_discussion_content,
  MODERATION_SURFACE.pr_discussion_user,
] as const;
export type ModerationSurface = (typeof MODERATION_SURFACES)[number];

export const MODERATION_TARGET_KIND = {
  message: 'message',
  comment: 'comment',
  user: 'user',
} as const;
export const MODERATION_TARGET_KINDS = [
  MODERATION_TARGET_KIND.message,
  MODERATION_TARGET_KIND.comment,
  MODERATION_TARGET_KIND.user,
] as const;
export type ModerationTargetKind = (typeof MODERATION_TARGET_KINDS)[number];

/** Target kinds accepted by `reportContent`; `user` is only used by `reportUser`. */
export const MODERATION_CONTENT_TARGET_KINDS = [
  MODERATION_TARGET_KIND.message,
  MODERATION_TARGET_KIND.comment,
] as const;
export type ModerationContentTargetKind = (typeof MODERATION_CONTENT_TARGET_KINDS)[number];

export const MODERATION_REASON = {
  harmful: 'harmful',
  illegal: 'illegal',
  harassment: 'harassment',
  spam: 'spam',
  other: 'other',
} as const;
export const MODERATION_REASONS = [
  MODERATION_REASON.harmful,
  MODERATION_REASON.illegal,
  MODERATION_REASON.harassment,
  MODERATION_REASON.spam,
  MODERATION_REASON.other,
] as const;
export type ModerationReason = (typeof MODERATION_REASONS)[number];

export const MODERATION_TRIAGE_STATUS = {
  received: 'received',
  open: 'open',
  actioned: 'actioned',
  rejected: 'rejected',
} as const;
export const MODERATION_TRIAGE_STATUSES = [
  MODERATION_TRIAGE_STATUS.received,
  MODERATION_TRIAGE_STATUS.open,
  MODERATION_TRIAGE_STATUS.actioned,
  MODERATION_TRIAGE_STATUS.rejected,
] as const;
export type ModerationTriageStatus = (typeof MODERATION_TRIAGE_STATUSES)[number];

export const MODERATION_APPEAL_STATUS = {
  none: 'none',
  submitted: 'submitted',
  accepted: 'accepted',
  rejected: 'rejected',
} as const;
export const MODERATION_APPEAL_STATUSES = [
  MODERATION_APPEAL_STATUS.none,
  MODERATION_APPEAL_STATUS.submitted,
  MODERATION_APPEAL_STATUS.accepted,
  MODERATION_APPEAL_STATUS.rejected,
] as const;
export type ModerationAppealStatus = (typeof MODERATION_APPEAL_STATUSES)[number];

/**
 * Whether a moderation report can still be appealed: it has no appeal yet and
 * triage has reached a decision. Shared by the receipt UI and the appeal
 * mutation so the button and the server accept the same states.
 */
export function isModerationReportAppealable(report: {
  appealStatus: string;
  triageStatus: string;
}): boolean {
  return (
    report.appealStatus === MODERATION_APPEAL_STATUS.none &&
    (report.triageStatus === MODERATION_TRIAGE_STATUS.actioned ||
      report.triageStatus === MODERATION_TRIAGE_STATUS.rejected)
  );
}

/** Current UGC Terms version. Bump only when the legal copy changes. */
export const CURRENT_UGC_TERMS_VERSION = 'ugc-2026-08-17';

/** Age posture recorded with a Terms acceptance. */
export const UGC_AGE_POSTURE = '13_plus' as const;
export type UgcAgePosture = typeof UGC_AGE_POSTURE;
