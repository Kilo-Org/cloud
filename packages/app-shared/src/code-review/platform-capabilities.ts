import { CODE_REVIEW_PLATFORMS, type CodeReviewPlatform } from './enums';

/**
 * Per-platform Code Reviewer capabilities. This is the single source of truth
 * for which platforms support personal scope, repository-mode picking, gate
 * checks, REVIEW.md, manual review jobs, skip-bot, and council, and for their
 * display labels. Web routers/UI and mobile surfaces derive validation, lists,
 * labels, and write-time normalization from this map instead of maintaining
 * separate platform equality checks.
 */
export type CodeReviewPlatformCapabilities = {
  /**
   * 'all' platforms support personal scope and the all-repositories mode;
   * 'org' is org-only and selected-only.
   */
  scopes: 'all' | 'org';
  /** Whether the repository picker offers the all-vs-selected choice. */
  selectionModePicker: boolean;
  /** Whether the platform supports the review status gate. */
  gateRow: boolean;
  /** Whether the platform supports REVIEW.md guidance. */
  reviewMd: boolean;
  /** Whether the platform supports generic manual review jobs. */
  manualReview: boolean;
  /** Whether automated reviews can skip bot-authored pull requests. */
  skipBotPullRequests: boolean;
  /** Whether the platform supports the multi-specialist council. */
  council: boolean;
  /** Human-readable display label. */
  label: string;
};

export const CODE_REVIEW_PLATFORM_CAPABILITIES = {
  github: {
    scopes: 'all',
    selectionModePicker: true,
    gateRow: true,
    reviewMd: true,
    manualReview: true,
    skipBotPullRequests: true,
    council: true,
    label: 'GitHub',
  },
  gitlab: {
    scopes: 'all',
    selectionModePicker: false,
    gateRow: true,
    reviewMd: true,
    manualReview: true,
    skipBotPullRequests: false,
    council: true,
    label: 'GitLab',
  },
  bitbucket: {
    scopes: 'org',
    selectionModePicker: false,
    gateRow: false,
    reviewMd: false,
    manualReview: false,
    skipBotPullRequests: false,
    council: false,
    label: 'Bitbucket',
  },
} satisfies Record<CodeReviewPlatform, CodeReviewPlatformCapabilities>;

type PlatformCapabilityMap = typeof CODE_REVIEW_PLATFORM_CAPABILITIES;

export type PersonalReviewPlatform = {
  [Platform in keyof PlatformCapabilityMap]: PlatformCapabilityMap[Platform]['scopes'] extends 'all'
    ? Platform
    : never;
}[keyof PlatformCapabilityMap];

export type ManualReviewPlatform = {
  [
    Platform in keyof PlatformCapabilityMap
  ]: PlatformCapabilityMap[Platform]['manualReview'] extends true ? Platform : never;
}[keyof PlatformCapabilityMap];

/** Platforms that accept personal-scope procedures (all platforms with `scopes: 'all'`). */
export const PERSONAL_REVIEW_PLATFORMS = CODE_REVIEW_PLATFORMS.filter(
  platform => CODE_REVIEW_PLATFORM_CAPABILITIES[platform].scopes === 'all'
) as unknown as readonly [PersonalReviewPlatform, ...PersonalReviewPlatform[]];

/** Platforms that accept generic manual-review jobs (`manualReview: true`). */
export const MANUAL_REVIEW_PLATFORMS = CODE_REVIEW_PLATFORMS.filter(
  platform => CODE_REVIEW_PLATFORM_CAPABILITIES[platform].manualReview
) as unknown as readonly [ManualReviewPlatform, ...ManualReviewPlatform[]];

export function isPersonalReviewPlatform(
  platform: CodeReviewPlatform
): platform is PersonalReviewPlatform {
  return CODE_REVIEW_PLATFORM_CAPABILITIES[platform].scopes === 'all';
}

export function isManualReviewPlatform(
  platform: CodeReviewPlatform
): platform is ManualReviewPlatform {
  return CODE_REVIEW_PLATFORM_CAPABILITIES[platform].manualReview;
}

/**
 * Display label for a code-review platform (e.g. 'github' -> 'GitHub'), falling
 * back to the raw value for anything unrecognized. Use this instead of a CSS
 * `capitalize`, which renders 'github' -> 'Github'.
 */
export function codeReviewPlatformLabel(platform: string): string {
  return (CODE_REVIEW_PLATFORMS as readonly string[]).includes(platform)
    ? CODE_REVIEW_PLATFORM_CAPABILITIES[platform as CodeReviewPlatform].label
    : platform;
}
