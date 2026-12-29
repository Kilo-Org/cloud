import {
  CODE_REVIEW_PLATFORM_CAPABILITIES,
  CODE_REVIEW_PLATFORMS,
  type CodeReviewActionRequiredState,
  type CodeReviewConfigPatch,
  type CodeReviewPlatform,
  codeReviewPlatformLabel,
  isPersonalReviewPlatform,
  type PersonalReviewPlatform,
  type RepositoryModelOverrideInput,
} from '@kilocode/app-shared/code-review';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { parseOrganizationScope } from '@/lib/cloud-agent-scope';
import { parseParam } from '@/lib/route-params';

export {
  GATE_THRESHOLDS,
  REVIEW_FOCUS_AREAS,
  REVIEW_STYLES,
} from '@kilocode/app-shared/code-review';

export type ReviewerPlatform = CodeReviewPlatform;

export const PERSONAL_SCOPE = 'personal';

/** Whether the scope names the caller's own account rather than an organization. */
export function isPersonal(scope: string) {
  return scope === PERSONAL_SCOPE;
}

export const PLATFORM_CAPABILITIES = CODE_REVIEW_PLATFORM_CAPABILITIES;

/**
 * Display label for a code-review platform (e.g. 'github' → 'GitHub'), falling
 * back to the raw value for anything unrecognized. Use this instead of a CSS
 * `capitalize`, which renders 'github' → 'Github'.
 */
export const reviewerPlatformLabel = codeReviewPlatformLabel;

/**
 * A route's validated scope+platform combination, as a discriminated union.
 * Personal Bitbucket is impossible (`bitbucket` is org-only per
 * PLATFORM_CAPABILITIES); the `kind: 'personal'` variant carries only
 * `github | gitlab`, so a personal+bitbucket object is not representable.
 */
export type ReviewerScopePlatform =
  | { kind: 'personal'; platform: PersonalReviewPlatform }
  | { kind: 'org'; organizationId: string; platform: ReviewerPlatform };

/**
 * Runtime validation for the `[scope]` segment shared by every Code Reviewer
 * route. A scope is the personal scope or an organization id. Every
 * organization procedure validates its id as a UUID, and an unvalidated segment
 * reaches router navigation unencoded, so anything else must be rejected at the
 * route boundary.
 */
export function parseReviewerScope(rawScope: string | string[] | undefined): string | null {
  const scope = parseParam(rawScope);
  if (scope === null) {
    return null;
  }
  if (isPersonal(scope)) {
    return scope;
  }
  return parseOrganizationScope(scope) ?? null;
}

/**
 * Strictly parses a route's platform segment against the supported
 * scope+platform combinations. Replaces the old `asReviewerPlatform`
 * coercion, which silently fell back to `'github'` for any unrecognized
 * value — so a malformed deep link (e.g. a personal-scope route to
 * Bitbucket, which is org-only per PLATFORM_CAPABILITIES) could end up
 * reading/mutating a different platform's config than the URL claimed.
 * Returns `null` for an unknown platform or an unsupported combination.
 */
export function parseReviewerPlatform(
  scope: string,
  rawPlatform: string | string[] | undefined
): ReviewerScopePlatform | null {
  const parsedScope = parseReviewerScope(scope);
  if (parsedScope === null) {
    return null;
  }
  const platform = parseParam(rawPlatform, CODE_REVIEW_PLATFORMS);
  if (!platform) {
    return null;
  }
  if (parsedScope === PERSONAL_SCOPE) {
    if (!isPersonalReviewPlatform(platform)) {
      return null;
    }
    return { kind: 'personal', platform };
  }
  return { kind: 'org', organizationId: parsedScope, platform };
}

/**
 * Narrows a `ReviewerPlatform` to what the personal procedures accept: the
 * personal router only serves github/gitlab (bitbucket is org-only by UI
 * construction). This must never alias bitbucket to github — a
 * personal+bitbucket argument is a programming error (the route validator
 * rejects it upstream), so it throws rather than silently read or mutate
 * another platform's config.
 */
export function toPersonalPlatform(platform: ReviewerPlatform): PersonalReviewPlatform {
  if (!isPersonalReviewPlatform(platform)) {
    throw new Error('Bitbucket is not available for personal code review');
  }
  return platform;
}

type RouterOutputs = inferRouterOutputs<MobileRouter>;

type PersonalReviewConfig = RouterOutputs['personalReviewAgent']['getReviewConfig'];
type OrgReviewConfig = RouterOutputs['organizations']['reviewAgent']['getReviewConfig'];

type PersonalToggleAgent = RouterOutputs['personalReviewAgent']['toggleReviewAgent'];

/** A GitLab project the server skipped while partially enabling Code Reviewer. */
export type SkippedRepository = NonNullable<PersonalToggleAgent['skippedRepositories']>[number];

const GITLAB_SKIPPED_REASON_KEYS = new Map([
  [
    'Missing Maintainer role or higher on this GitLab project.',
    'codeReviewer.partialEnable.reasons.maintainerRequired',
  ],
  [
    'Project Access Tokens are not allowed by this project or group settings.',
    'codeReviewer.partialEnable.reasons.accessTokensNotAllowed',
  ],
  [
    'Project was not found or Project Access Tokens are disabled for this project.',
    'codeReviewer.partialEnable.reasons.projectNotFound',
  ],
  [
    'GitLab rejected Project Access Token creation for this project (HTTP 400).',
    'codeReviewer.partialEnable.reasons.tokenCreationRejected',
  ],
  [
    'GitLab project access token creation failed.',
    'codeReviewer.partialEnable.reasons.tokenCreationFailed',
  ],
]);

const GITLAB_SERVER_ERROR_REASON =
  /^GitLab returned a server error \(HTTP (\d{3})\) while setting up this project\.$/;

/** Maps a known GitLab enrollment failure message to localized copy, or null for unknown server text. */
export function gitLabSkippedRepositoryReasonCopy(
  reason: string
): { key: string; options?: { status: string } } | null {
  const serverError = GITLAB_SERVER_ERROR_REASON.exec(reason);
  if (serverError) {
    return {
      key: 'codeReviewer.partialEnable.reasons.serverError',
      options: { status: serverError[1] ?? '' },
    };
  }
  const key = GITLAB_SKIPPED_REASON_KEYS.get(reason);
  return key ? { key } : null;
}

// The two getReviewConfig outputs differ only in their id-carrying fields:
// personal GitHub/GitLab ids are numeric, while org Bitbucket ids are UUID
// strings. Every other field is shared. The optimistic cache writes keep a
// single mixed `(number | string)[]` selection (and mixed-id model overrides)
// for both scopes, so derive the union from the router outputs and widen just
// those two fields to the form the cache already uses.
type ReviewConfigIdFields = {
  selectedRepositoryIds: (number | string)[];
  repositoryModelOverrides: RepositoryModelOverrideInput[];
};

export type ReviewConfigData =
  | (Omit<PersonalReviewConfig, keyof ReviewConfigIdFields | 'actionRequired'> &
      ReviewConfigIdFields & { actionRequired: CodeReviewActionRequiredState | null })
  | (Omit<OrgReviewConfig, keyof ReviewConfigIdFields | 'actionRequired'> &
      ReviewConfigIdFields & { actionRequired: CodeReviewActionRequiredState | null });

/** The council config a `getReviewConfig` read returns (organizations only). */
export type CouncilConfig = NonNullable<OrgReviewConfig['council']>;

// The save/optimistic-cache patch. The mobile patch fields come from the
// shared app-shared contract so the personal and org save paths cannot drift
// apart; the council fields are the org-only ones the org PATCH procedure
// accepts (its personal counterpart does not, so `useSaveReviewConfig` forwards
// them on the org branch only).
export type ConfigPatch = CodeReviewConfigPatch &
  Partial<{
    council: CouncilConfig | null;
    councilEnabledRepositoryIds: (number | string)[];
  }>;
