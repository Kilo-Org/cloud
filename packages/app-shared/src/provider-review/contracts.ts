/**
 * Provider-discriminated identity and DTO contracts for the PR/MR review
 * layer (GitHub, GitLab, Bitbucket).
 *
 * This module is pure vocabulary: the provider types plus the pure key
 * helpers (`providerPrRefKey`, `gitlabInstanceOrigin`, `providerPrLegacyKey`,
 * `providerPrScopedKey`, `providerPrIdentityKey`). The helpers only build and
 * fold strings; they perform no I/O and hold no state, so identity
 * normalization belongs here rather than in a mapper. The server mappers
 * (s2–s4), the router, and the mobile presentation all derive their shapes
 * from here, so a provider difference never leaks past its mapper.
 */

import * as z from 'zod';

import type { CodeReviewPlatform } from '../code-review/enums';

/**
 * The provider platforms the PR/MR review layer supports. Derived from the
 * package's canonical `CodeReviewPlatform` so one vocabulary cannot drift from
 * the other; the values are `github`, `gitlab`, `bitbucket`.
 */
export type ProviderPrPlatform = CodeReviewPlatform;

/** A GitHub pull request: the `owner/repo#number` triple the mobile tree already routes on. */
export type GitHubPrRef = {
  platform: 'github';
  owner: string;
  repo: string;
  number: number;
};

/**
 * A GitLab merge request. `projectPath` is the FULL nested path, e.g.
 * `group/sub/repo` — never just the last segment. `instanceHint` identifies
 * which GitLab instance the user connected; it is display/matching only and
 * MUST never be used as an API base.
 */
export type GitLabMrRef = {
  platform: 'gitlab';
  projectPath: string;
  mrIid: number;
  instanceHint?: string;
};

/** A Bitbucket Cloud pull request: `workspace/repoSlug` plus the numeric `prId`. */
export type BitbucketPrRef = {
  platform: 'bitbucket';
  workspace: string;
  repoSlug: string;
  prId: number;
};

export type ProviderPrRef = GitHubPrRef | GitLabMrRef | BitbucketPrRef;

/**
 * The canonical cache/draft/recents key for one ref.
 *
 * The key folds the platform tag, the GitLab instance origin, and the
 * Bitbucket workspace/repository identity into a JSON array, so two
 * same-named repositories on different providers (or on different GitLab
 * instances) can never collide: JSON escaping keeps each array element
 * unambiguous, and the leading platform tag keeps the namespaces apart.
 *
 * Identity fields are used as the provider returned them. Only the instance
 * origin is normalized (hostnames are case-insensitive per DNS); repository
 * paths are NOT case-folded, because a self-managed instance may treat two
 * casings as distinct and a miss is safe while a collision is not.
 */
export function providerPrRefKey(ref: ProviderPrRef): string {
  switch (ref.platform) {
    case 'github':
      return JSON.stringify(['github', ref.owner, ref.repo, ref.number]);
    case 'gitlab':
      return JSON.stringify([
        'gitlab',
        gitlabInstanceOrigin(ref.instanceHint),
        ref.projectPath,
        ref.mrIid,
      ]);
    case 'bitbucket':
      return JSON.stringify(['bitbucket', ref.workspace, ref.repoSlug, ref.prId]);
  }
}

/**
 * The normalized origin of a GitLab `instanceHint` for identity folding:
 * scheme, path, and query are dropped, the host is lowercased, and the port
 * is kept (an instance on another port is another instance). An absent hint
 * folds to `''` — deliberately NOT equal to `'gitlab.com'`, so a ref without
 * a hint can never collide with one pinned to the SaaS host.
 */
export function gitlabInstanceOrigin(instanceHint?: string): string {
  if (!instanceHint) return '';
  let rest = instanceHint.trim().toLowerCase();
  const scheme = rest.match(/^[a-z][a-z0-9+.-]*:\/\//);
  if (scheme) rest = rest.slice(scheme[0].length);
  return (rest.split('/')[0] ?? '').split('?')[0] ?? '';
}

/**
 * The normalized legacy `owner/repo#number` base every pre-provider
 * persistence surface (route slots, viewed files, recents) was
 * written against. Case folding lives here so the bytes cannot drift between
 * surfaces.
 */
export function providerPrLegacyKey(pr: { owner: string; repo: string; number: number }): string {
  return `${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}`;
}

/**
 * Fold an optional provider ref into a legacy persistence key. An absent ref
 * and a GitHub ref keep the legacy bytes unchanged, while GitLab and Bitbucket
 * refs append `@<providerPrRefKey>` exactly once so the same
 * repository/number on another provider or GitLab instance can never share a
 * key. The ONE implementation every persistence surface (viewed files, drafts,
 * route bridges) uses.
 */
export function providerPrScopedKey(ref: ProviderPrRef | undefined, legacyKey: string): string {
  return !ref || ref.platform === 'github' ? legacyKey : `${legacyKey}@${providerPrRefKey(ref)}`;
}

/**
 * The canonical provider-scoped persistence key for a GitHub-shaped triple
 * plus its optional provider ref: the normalized legacy base, with the
 * provider suffix when the ref names a non-GitHub provider.
 */
export function providerPrIdentityKey(
  pr: { owner: string; repo: string; number: number },
  ref?: ProviderPrRef
): string {
  return providerPrScopedKey(ref, providerPrLegacyKey(pr));
}

/**
 * The fingerprint input the server hashes into `resource_key`: the provider
 * identity fields (`platform`, project path/workspace, the number, and the
 * GitLab instance hint) plus the intent-defining fields. Field names, values
 * and insertion order are part of the ledger contract — mobile callers and the
 * server combine provider fields through this ONE builder so a same-key retry
 * on either side hashes the identical bytes.
 */
export function providerFingerprintInput(
  ref: GitLabMrRef | BitbucketPrRef,
  fields: Record<string, unknown>
): Record<string, unknown> {
  if (ref.platform === 'gitlab') {
    return {
      platform: 'gitlab',
      projectPath: ref.projectPath,
      instanceHint: ref.instanceHint,
      number: ref.mrIid,
      ...fields,
    };
  }
  return {
    platform: 'bitbucket',
    workspace: ref.workspace,
    repoSlug: ref.repoSlug,
    number: ref.prId,
    ...fields,
  };
}

/** Maximum length of a full GitLab project path (`group/sub/repo`). */
export const GITLAB_PROJECT_PATH_MAX_LENGTH = 1024;

/** Maximum length of a GitLab instance hint origin (`scheme://host[:port]`). */
export const GITLAB_INSTANCE_HINT_MAX_LENGTH = 2048;

/** Maximum length of a Bitbucket workspace or repository slug. */
export const BITBUCKET_SLUG_MAX_LENGTH = 255;

/** The character shape a single GitLab project path segment may take. */
export const GITLAB_SEGMENT_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** The character shape a full nested GitLab project path may take. */
export const GITLAB_PROJECT_PATH_PATTERN = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;

/** The character shape a Bitbucket workspace/repository slug may take. */
export const BITBUCKET_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * Whether one segment can name a GitLab project path component. The bare
 * `.`, `..`, and `-` segments are never project names; accepting them would
 * let `/repo/-/merge_requests/1` read as the project `repo/-`.
 */
export function isGitLabPathSegment(segment: string): boolean {
  return (
    segment !== '.' && segment !== '..' && segment !== '-' && GITLAB_SEGMENT_PATTERN.test(segment)
  );
}

/**
 * Whether a value is a valid full GitLab project path: a bounded, nested
 * (`group/.../repo`) path whose every segment passes `isGitLabPathSegment`.
 */
export function isGitLabProjectPath(projectPath: string): boolean {
  if (projectPath.length > GITLAB_PROJECT_PATH_MAX_LENGTH) {
    return false;
  }
  const segments = projectPath.split('/');
  return segments.length >= 2 && segments.every(segment => isGitLabPathSegment(segment));
}

/** Whether a value is a valid Bitbucket workspace/repository slug. */
export function isBitbucketSlug(segment: string): boolean {
  return segment.length <= BITBUCKET_SLUG_MAX_LENGTH && BITBUCKET_SLUG_PATTERN.test(segment);
}

/** The fields shared by every provider write identity, `.strict()` arms. */
export const gitlabWriteIdentityShape = {
  platform: z.literal('gitlab'),
  organizationId: z.uuid().optional(),
  projectPath: z
    .string()
    .max(GITLAB_PROJECT_PATH_MAX_LENGTH)
    .regex(GITLAB_PROJECT_PATH_PATTERN)
    .refine(isGitLabProjectPath, 'invalid GitLab project path'),
  mrIid: z.number().int().positive(),
  // Display/matching only — the authorization layer refuses a hint whose
  // origin differs from the connected instance; it is never an API base.
  instanceHint: z.string().min(1).max(GITLAB_INSTANCE_HINT_MAX_LENGTH).optional(),
};

export const bitbucketWriteIdentityShape = {
  platform: z.literal('bitbucket'),
  // Bitbucket Cloud is organization-context only: the id is required and the
  // org guard always runs.
  organizationId: z.uuid(),
  workspace: z
    .string()
    .max(BITBUCKET_SLUG_MAX_LENGTH)
    .regex(BITBUCKET_SLUG_PATTERN)
    .refine(isBitbucketSlug, 'invalid Bitbucket slug'),
  repoSlug: z
    .string()
    .max(BITBUCKET_SLUG_MAX_LENGTH)
    .regex(BITBUCKET_SLUG_PATTERN)
    .refine(isBitbucketSlug, 'invalid Bitbucket slug'),
  prId: z.number().int().positive(),
};

/** The provider write identity every mutation/read input carries. */
export const ProviderWriteIdentitySchema = z.discriminatedUnion('platform', [
  z.object(gitlabWriteIdentityShape).strict(),
  z.object(bitbucketWriteIdentityShape).strict(),
]);

export type ProviderWriteIdentity = z.infer<typeof ProviderWriteIdentitySchema>;

/** The fields shared by every provider capabilities identity, `.strict()` arms. */
export const gitlabCapabilitiesIdentityShape = {
  platform: z.literal('gitlab'),
  organizationId: z.uuid().optional(),
  instanceHint: z.string().min(1).max(GITLAB_INSTANCE_HINT_MAX_LENGTH).optional(),
};

export const bitbucketCapabilitiesIdentityShape = {
  platform: z.literal('bitbucket'),
  organizationId: z.uuid(),
};

/** The identity `providerReview.getCapabilities` takes: no repository to pin. */
export const ProviderCapabilitiesInputSchema = z.discriminatedUnion('platform', [
  z.object(gitlabCapabilitiesIdentityShape).strict(),
  z.object(bitbucketCapabilitiesIdentityShape).strict(),
]);

export type ProviderCapabilitiesInput = z.infer<typeof ProviderCapabilitiesInputSchema>;

/** An author or reviewer identity. `login` is the provider username. */
export type ProviderPrAuthor = {
  login: string;
  avatarUrl: string | null;
};

/** The lifecycle state every provider maps onto. */
export type ProviderPrState = 'open' | 'closed' | 'merged';

/** Which side of a diff a comment or thread anchors to. */
export type ProviderPrDiffSide = 'LEFT' | 'RIGHT';

/**
 * The diff position one inline review comment anchors to. `line` is the
 * anchor line on `side`; `startLine` marks the first line of a multi-line
 * range (GitHub parity: GitLab diff discussions and Bitbucket inline
 * comments both accept this shape).
 */
export type ProviderReviewInlineAnchor = {
  path: string;
  side: ProviderPrDiffSide;
  line: number;
  startLine?: number;
};

/** One inline comment inside a review submission batch. */
export type ProviderReviewInlineComment = ProviderReviewInlineAnchor & {
  body: string;
};

/**
 * One PR/MR as the review screen renders it. Field shapes mirror what the
 * mobile tree consumes today from `githubPrReview` (title, author, state,
 * head/target refs, headSha, changedFiles, additions, deletions, body,
 * webUrl); the ref is always carried so every surface keys by provider.
 */
export type ProviderPrSummary = {
  ref: ProviderPrRef;
  title: string;
  /** Markdown body, or null when the provider has none. */
  body: string | null;
  author: ProviderPrAuthor | null;
  state: ProviderPrState;
  draft: boolean;
  /** The source branch (head) the change comes from. */
  headRef: string;
  /** The target branch (base) the change merges into. */
  baseRef: string;
  /** The head commit sha — the fence every write intent compares against. */
  headSha: string;
  changedFiles: number;
  additions: number;
  deletions: number;
  /** The provider's canonical web URL for this PR/MR. */
  webUrl: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * One changed file in the files page.
 *
 * `status` is the provider's own change vocabulary, passed through rather than
 * normalized: GitHub sends its file status (`added`, `removed`, `modified`,
 * `renamed`, `copied`, `changed`), GitLab derives `added`, `deleted`,
 * `renamed` or `modified` from its per-file flags, and Bitbucket sends the
 * diffstat status it returned. The presentation maps the words it knows and
 * renders an unknown word verbatim.
 *
 * `patch` is the unified diff the provider returned for the file, or null
 * when it returned none.
 *
 * `patchMissing` is the presentation's "nothing to render" flag: true when
 * the file has no usable diff — the provider omitted the patch (GitHub drops
 * it for binary and oversized files), the diff is empty (a binary file), or
 * the read carries no patch at all (Bitbucket's diffstat). The rows then show
 * the "diff too large" copy and the provider's own diff instead of hunks.
 * Each mapper sets it from the patch it produced, so today `patchMissing` is
 * true exactly when `patch` is null; a consumer that only asks whether hunks
 * exist can test either.
 */
export type ProviderPrFile = {
  path: string;
  previousPath: string | null;
  status: string;
  additions: number;
  deletions: number;
  patch: string | null;
  patchMissing: boolean;
};

/**
 * One page of changed files. `nextCursor` is an opaque provider string
 * (GitLab pages tokens, Bitbucket page params, GitHub cursors all fold in);
 * null means the last page.
 */
export type ProviderPrFilesPage = {
  files: ProviderPrFile[];
  nextCursor: string | null;
};

/** One comment in a discussion thread. `commentId` is a string because provider ids are not all numeric. */
export type ProviderPrComment = {
  commentId: string;
  author: ProviderPrAuthor | null;
  body: string;
  createdAt: string;
};

/**
 * One inline discussion thread. Anchors (`path`, `line`, `side`) are null for
 * threads the provider does not pin to a diff position.
 */
export type ProviderPrThread = {
  threadId: string;
  resolved: boolean;
  path: string | null;
  line: number | null;
  side: ProviderPrDiffSide | null;
  comments: ProviderPrComment[];
};

export type ProviderPrThreadsPage = {
  threads: ProviderPrThread[];
  nextCursor: string | null;
};

/**
 * One CI check on the PR/MR. `status` is the provider's run state and
 * `conclusion` its final verdict — both kept as strings because every
 * provider has its own vocabulary the mapper passes through.
 */
export type ProviderPrCheck = {
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
};

export type ProviderPrChecksResult = {
  checks: ProviderPrCheck[];
};

/** GitLab pipeline statuses that are terminal and carry a conclusion. */
export const GITLAB_FINISHED_PIPELINE_STATUSES: ReadonlySet<string> = new Set([
  'success',
  'failed',
  'canceled',
]);

/** Bitbucket build states that are terminal, mapped to their conclusion. */
export const BITBUCKET_BUILD_STATE_CONCLUSIONS: ReadonlyMap<string, string> = new Map([
  ['SUCCESSFUL', 'success'],
  ['FAILED', 'failed'],
]);

// A provider's terminal run states. `conclusion` is only set for the verdicts
// the read layer maps, so GitLab's finished `skipped` and `manual` pipelines
// arrive with `conclusion: null` and would otherwise read as still running.
export const COMPLETED_PROVIDER_CHECK_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'success',
  'failed',
  'canceled',
  'cancelled',
  'skipped',
  'manual',
]);

/**
 * Fold a provider's verdict vocabulary onto GitHub's: GitLab reports `failed`
 * and Bitbucket `canceled`; every other verdict already spells the same as
 * GitHub's, or is provider-specific and counts only towards the total.
 */
export function normalizeProviderCheckConclusion(conclusion: string | null): string | null {
  if (conclusion === 'failed') {
    return 'failure';
  }
  return conclusion === 'canceled' ? 'cancelled' : conclusion;
}

/** The four rollup buckets every provider's checks are classified into. */
export type ProviderPrCheckRollupStatus = 'success' | 'failure' | 'pending' | 'skipped';

/**
 * Classify one check/status into exactly one rollup bucket. This is the sole
 * classifier shared by the web check mapper, the mobile checks section, and
 * the provider read-model normalizer, so rollup totals and rendered groups
 * can never drift apart.
 *
 * Anything that has not reached a terminal conclusion (non-completed status,
 * or completed with a null/unknown conclusion) counts as pending so no check
 * is dropped from the sum.
 */
export function providerPrCheckRollupStatus(
  status: string,
  conclusion: string | null
): ProviderPrCheckRollupStatus {
  if (status !== 'completed') {
    return 'pending';
  }
  const value = conclusion ?? '';
  if (/^success$/i.test(value)) {
    return 'success';
  }
  if (/failure|error|cancelled|timed_out|action_required|stale/i.test(value)) {
    return 'failure';
  }
  if (/skipped|neutral/i.test(value)) {
    return 'skipped';
  }
  return 'pending';
}

/**
 * Why a merge is blocked right now. `code` is the stable machine id the
 * presentation picks an icon and a layout from; `message` is the
 * human-readable provider text.
 */
export type ProviderPrMergeBlockedReason = {
  code:
    | 'conflicts'
    | 'required_approvals'
    | 'failing_pipeline'
    | 'pending_pipeline'
    | 'draft'
    | 'permission'
    | 'other';
  message: string;
};

/**
 * The merge gate for one PR/MR: the branch policy (`approvalsRequired`,
 * `pipelineMustSucceed`), the conflict flag, and the concrete list of what
 * blocks merging right now.
 */
export type ProviderPrMergeState = {
  canMerge: boolean;
  /** How many approvals the policy requires; 0 when the provider has no approval gate. */
  approvalsRequired: number;
  /** Whether a succeeding pipeline is required before merging. */
  pipelineMustSucceed: boolean;
  conflicts: boolean;
  blockedReasons: ProviderPrMergeBlockedReason[];
};

/**
 * One inbox row. It ALWAYS carries its `ProviderPrRef`, so the list, the
 * cache key, and the navigation target can never disagree about which
 * provider's repo the row points at.
 */
export type ProviderPrInboxItem = {
  ref: ProviderPrRef;
  title: string;
  author: ProviderPrAuthor | null;
  state: ProviderPrState;
  draft: boolean;
  updatedAt: string;
};

export type ProviderPrInboxPage = {
  items: ProviderPrInboxItem[];
  nextCursor: string | null;
};
