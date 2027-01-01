// Fallback model for reviews whose config carries no model_slug. This is
// intentionally not PRIMARY_DEFAULT_MODEL: new configs already default to
// PRIMARY_DEFAULT_MODEL via createDefaultCodeReviewConfig, while existing
// configs without a model must keep resolving to Claude Sonnet.
export const DEFAULT_CODE_REVIEW_MODEL = 'anthropic/claude-sonnet-4.6';

export const DEFAULT_CODE_REVIEW_MODE = 'code' as const;

/** Max REVIEW.md conversion sessions a single actor may start per rolling window (abuse cap). */
export const REVIEW_MD_CONVERSION_RATE_LIMIT = 30;
export const REVIEW_MD_CONVERSION_RATE_WINDOW_SECONDS = 60 * 60;

/** Max review fix sessions a single actor may start per rolling window (abuse cap). */
export const REVIEW_FIX_SESSION_RATE_LIMIT = 30;
export const REVIEW_FIX_SESSION_RATE_WINDOW_SECONDS = 60 * 60;

/** Max confirmation-page comment reads a single actor may trigger per rolling window (abuse cap). */
export const REVIEW_FIX_CONFIRM_RATE_LIMIT = 30;
export const REVIEW_FIX_CONFIRM_RATE_WINDOW_SECONDS = 60 * 60;

export const DEFAULT_LIST_LIMIT = 50;

export const MAX_LIST_LIMIT = 100;

export const DEFAULT_LIST_OFFSET = 0;

/**
 * Characters of each existing inline comment body kept in review state and rendered in the
 * duplicate-detection table of the review prompt. The provider adapters and the prompt share this
 * ceiling so the reviewer sees as much of a prior finding as the lookup keeps.
 */
export const MAX_INLINE_COMMENT_BODY_CHARS = 500;

export const STALE_QUEUED_CODE_REVIEW_MINUTES = 5;
export const STALE_RUNNING_CODE_REVIEW_MINUTES = 90;
