/** Shared moderation contracts; keep values as `as const` for Zod and app use. */

export const MODERATION_SURFACES = [
  'ai_output',
  'pr_discussion_content',
  'pr_discussion_user',
] as const;
export type ModerationSurface = (typeof MODERATION_SURFACES)[number];

export const MODERATION_CONTENT_TARGET_KINDS = ['message', 'comment'] as const;
export const MODERATION_USER_TARGET_KIND = 'user' as const;
export const MODERATION_TARGET_KINDS = [
  ...MODERATION_CONTENT_TARGET_KINDS,
  MODERATION_USER_TARGET_KIND,
] as const;
export type ModerationTargetKind = (typeof MODERATION_TARGET_KINDS)[number];

export const MODERATION_REASONS = ['harmful', 'illegal', 'harassment', 'spam', 'other'] as const;
export type ModerationReason = (typeof MODERATION_REASONS)[number];

export const MODERATION_TRIAGE_STATUSES = ['received', 'open', 'actioned', 'rejected'] as const;
export type ModerationTriageStatus = (typeof MODERATION_TRIAGE_STATUSES)[number];

export const MODERATION_APPEAL_STATUSES = ['none', 'submitted', 'accepted', 'rejected'] as const;
export type ModerationAppealStatus = (typeof MODERATION_APPEAL_STATUSES)[number];

/** Current UGC Terms version. Bump only when the legal copy changes. */
export const CURRENT_UGC_TERMS_VERSION = 'ugc-2026-08-17';

/** Age posture recorded with a Terms acceptance. */
export const UGC_AGE_POSTURE = '13_plus' as const;
export type UgcAgePosture = typeof UGC_AGE_POSTURE;
