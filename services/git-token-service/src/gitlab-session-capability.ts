import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import { z } from 'zod';
import { hasCanonicalEncryptedValueFormat } from './github-session-capability.js';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import {
  GitLabProjectPathSchema,
  normalizeGitLabInstanceUrl,
} from '@kilocode/worker-utils/gitlab-url';

const BOUND_CAPABILITY_PREFIX = CURRENT_CAPABILITY_PREFIX.gitlab;
const CAPABILITY_PURPOSE = 'gitlab_scm_session';
const MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS = 4 * 60 * 60 * 1000;

/**
 * Operation policy for the first segment under a matching project. This is a
 * default-deny allowlist: only listed families answer, with the methods their
 * policy allows. Any unlisted family is refused for every method, so omitted
 * administrative, secret-bearing, and persistent-callback families (such as
 * terraform state, cluster agents, or pipeline schedules) stay closed.
 */
const GITLAB_PROJECT_FAMILY_POLICY: Record<string, 'read-only' | 'read-write'> = {
  access_requests: 'read-only',
  approval_rules: 'read-only',
  approval_settings: 'read-only',
  custom_attributes: 'read-only',
  hooks: 'read-only',
  invitations: 'read-only',
  members: 'read-only',
  protected_branches: 'read-only',
  protected_environments: 'read-only',
  protected_tags: 'read-only',
  push_rule: 'read-only',
  remote_mirrors: 'read-only',
  runners: 'read-only',
  share: 'read-only',
  archive: 'read-only',
  fork: 'read-only',
  housekeeping: 'read-only',
  restore: 'read-only',
  transfer: 'read-only',
  unarchive: 'read-only',
  issues: 'read-write',
  jobs: 'read-write',
  labels: 'read-write',
  merge_requests: 'read-write',
  milestones: 'read-write',
  pipelines: 'read-write',
  releases: 'read-write',
  repository: 'read-write',
  snippets: 'read-write',
  statuses: 'read-write',
  uploads: 'read-write',
  wikis: 'read-write',
};

const GITLAB_PROJECT_FAMILY_SEGMENT_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9]+)?$/;
const GITLAB_PROJECT_FAMILY_WITHOUT_FORMAT_PATTERN = /^[A-Za-z][A-Za-z0-9_]*$/;
const GITLAB_FORMAT_SUFFIX_SEGMENT_PATTERN = /^([A-Za-z][A-Za-z0-9_]*|[1-9]\d*)\.[A-Za-z0-9]+$/;
const GITLAB_NUMERIC_ID_PATTERN = /^[1-9]\d*$/;
const GITLAB_NUMERIC_ID_WITH_FORMAT_PATTERN = /^([1-9]\d*)\.[A-Za-z0-9]+$/;

const GITLAB_PROJECT_READ_METHODS: readonly string[] = ['GET', 'HEAD'];
const GITLAB_PROJECT_MUTATING_METHODS: readonly string[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

const GITLAB_PROJECT_KEYWORD_SEGMENTS = new Set([
  ...Object.keys(GITLAB_PROJECT_FAMILY_POLICY),
  'approval_rules',
  'approvals',
  'approval_settings',
  'approve',
  'unapprove',
  'reset_approvals',
  'status_check_responses',
  'merged_branches',
  'branches',
  'protect',
  'unprotect',
  'erase',
  'play',
  'move',
  'clone',
  'promote',
  'variables',
  'files',
  'tags',
  'commits',
  'retry',
  'cancel',
  'merge',
  'rebase',
  'notes',
  'discussions',
  'award_emoji',
  'links',
  'attachments',
  'raw',
  'blob',
]);

/**
 * Explicit per-family write allowlist. Each entry names the exact HTTP method
 * and decoded segment pattern that may mutate the project. Tokens:
 * - `:num` matches a positive base-10 integer (optionally format-suffixed when final)
 * - `:token` matches one non-slash identifier segment
 * - `:free` matches a percent-encoded single-segment identifier (may decode to a slash)
 */
const GITLAB_PROJECT_WRITE_RULES: ReadonlyArray<{
  method: string;
  pattern: readonly string[];
}> = [
  { method: 'POST', pattern: ['merge_requests'] },
  { method: 'PUT', pattern: ['merge_requests', ':num'] },
  { method: 'PATCH', pattern: ['merge_requests', ':num'] },
  { method: 'DELETE', pattern: ['merge_requests', ':num'] },
  { method: 'PUT', pattern: ['merge_requests', ':num', 'merge'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'merge'] },
  { method: 'PUT', pattern: ['merge_requests', ':num', 'rebase'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'rebase'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'notes'] },
  { method: 'PUT', pattern: ['merge_requests', ':num', 'notes', ':num'] },
  { method: 'PATCH', pattern: ['merge_requests', ':num', 'notes', ':num'] },
  { method: 'DELETE', pattern: ['merge_requests', ':num', 'notes', ':num'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'discussions'] },
  { method: 'PUT', pattern: ['merge_requests', ':num', 'discussions', ':token'] },
  { method: 'PATCH', pattern: ['merge_requests', ':num', 'discussions', ':token'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'discussions', ':token', 'notes'] },
  {
    method: 'PUT',
    pattern: ['merge_requests', ':num', 'discussions', ':token', 'notes', ':num'],
  },
  {
    method: 'PATCH',
    pattern: ['merge_requests', ':num', 'discussions', ':token', 'notes', ':num'],
  },
  {
    method: 'DELETE',
    pattern: ['merge_requests', ':num', 'discussions', ':token', 'notes', ':num'],
  },
  { method: 'POST', pattern: ['merge_requests', ':num', 'award_emoji'] },
  { method: 'DELETE', pattern: ['merge_requests', ':num', 'award_emoji', ':num'] },
  { method: 'POST', pattern: ['merge_requests', ':num', 'notes', ':num', 'award_emoji'] },
  {
    method: 'DELETE',
    pattern: ['merge_requests', ':num', 'notes', ':num', 'award_emoji', ':num'],
  },
  { method: 'POST', pattern: ['issues'] },
  { method: 'PUT', pattern: ['issues', ':num'] },
  { method: 'PATCH', pattern: ['issues', ':num'] },
  { method: 'DELETE', pattern: ['issues', ':num'] },
  { method: 'POST', pattern: ['issues', ':num', 'notes'] },
  { method: 'PUT', pattern: ['issues', ':num', 'notes', ':num'] },
  { method: 'PATCH', pattern: ['issues', ':num', 'notes', ':num'] },
  { method: 'DELETE', pattern: ['issues', ':num', 'notes', ':num'] },
  { method: 'POST', pattern: ['issues', ':num', 'discussions'] },
  { method: 'POST', pattern: ['issues', ':num', 'discussions', ':token', 'notes'] },
  { method: 'PUT', pattern: ['issues', ':num', 'discussions', ':token', 'notes', ':num'] },
  { method: 'PATCH', pattern: ['issues', ':num', 'discussions', ':token', 'notes', ':num'] },
  { method: 'DELETE', pattern: ['issues', ':num', 'discussions', ':token', 'notes', ':num'] },
  { method: 'POST', pattern: ['issues', ':num', 'award_emoji'] },
  { method: 'DELETE', pattern: ['issues', ':num', 'award_emoji', ':num'] },
  { method: 'POST', pattern: ['issues', ':num', 'notes', ':num', 'award_emoji'] },
  { method: 'DELETE', pattern: ['issues', ':num', 'notes', ':num', 'award_emoji', ':num'] },
  { method: 'POST', pattern: ['issues', ':num', 'links'] },
  { method: 'PUT', pattern: ['issues', ':num', 'links', ':num'] },
  { method: 'DELETE', pattern: ['issues', ':num', 'links', ':num'] },
  { method: 'POST', pattern: ['repository', 'files', ':free'] },
  { method: 'PUT', pattern: ['repository', 'files', ':free'] },
  { method: 'DELETE', pattern: ['repository', 'files', ':free'] },
  { method: 'POST', pattern: ['repository', 'commits'] },
  { method: 'POST', pattern: ['repository', 'branches'] },
  { method: 'DELETE', pattern: ['repository', 'branches', ':free'] },
  { method: 'POST', pattern: ['repository', 'tags'] },
  { method: 'DELETE', pattern: ['repository', 'tags', ':free'] },
  { method: 'POST', pattern: ['pipelines', ':num', 'retry'] },
  { method: 'POST', pattern: ['pipelines', ':num', 'cancel'] },
  { method: 'POST', pattern: ['jobs', ':num', 'retry'] },
  { method: 'POST', pattern: ['jobs', ':num', 'cancel'] },
  { method: 'POST', pattern: ['labels'] },
  { method: 'PUT', pattern: ['labels', ':free'] },
  { method: 'PATCH', pattern: ['labels', ':free'] },
  { method: 'DELETE', pattern: ['labels', ':free'] },
  { method: 'POST', pattern: ['milestones'] },
  { method: 'PUT', pattern: ['milestones', ':num'] },
  { method: 'PATCH', pattern: ['milestones', ':num'] },
  { method: 'DELETE', pattern: ['milestones', ':num'] },
  { method: 'POST', pattern: ['releases'] },
  { method: 'PUT', pattern: ['releases', ':free'] },
  { method: 'PATCH', pattern: ['releases', ':free'] },
  { method: 'DELETE', pattern: ['releases', ':free'] },
  { method: 'POST', pattern: ['snippets'] },
  { method: 'PUT', pattern: ['snippets', ':num'] },
  { method: 'PATCH', pattern: ['snippets', ':num'] },
  { method: 'DELETE', pattern: ['snippets', ':num'] },
  { method: 'POST', pattern: ['statuses', ':token'] },
  { method: 'POST', pattern: ['uploads'] },
  { method: 'POST', pattern: ['wikis'] },
  { method: 'POST', pattern: ['wikis', 'attachments'] },
  { method: 'PUT', pattern: ['wikis', ':free'] },
  { method: 'PATCH', pattern: ['wikis', ':free'] },
  { method: 'DELETE', pattern: ['wikis', ':free'] },
];

const GITLAB_PROJECT_SECRET_READ_PATTERNS: readonly (readonly string[])[] = [
  ['pipelines', ':num', 'variables'],
];

const GITLAB_PROJECT_DENIED_PATTERNS: readonly (readonly string[])[] = [
  ['merge_requests', ':any', 'approval_rules'],
  ['merge_requests', ':any', 'approval_rules', ':any'],
  ['merge_requests', ':any', 'approvals'],
  ['merge_requests', ':any', 'approval_settings'],
  ['merge_requests', ':any', 'approve'],
  ['merge_requests', ':any', 'unapprove'],
  ['merge_requests', ':any', 'reset_approvals'],
  ['merge_requests', ':any', 'status_check_responses'],
  ['merge_requests', ':any', 'pipelines'],
  ['pipelines', ':any', 'variables'],
  ['repository', 'merged_branches'],
  ['repository', 'branches', ':any', 'protect'],
  ['repository', 'branches', ':any', 'unprotect'],
  ['jobs', ':any', 'erase'],
  ['jobs', ':any', 'play'],
  ['issues', ':any', 'move'],
  ['issues', ':any', 'clone'],
  ['issues', ':any', 'promote'],
  ['labels', ':any', 'promote'],
  ['milestones', ':any', 'promote'],
];

const GITLAB_GIT_ENDPOINT_METHODS: ReadonlyArray<{
  pattern: RegExp;
  methods: readonly string[];
}> = [
  { pattern: /^info\/refs$/, methods: ['GET', 'HEAD'] },
  { pattern: /^git-upload-pack$/, methods: ['POST'] },
  { pattern: /^git-receive-pack$/, methods: ['POST'] },
  { pattern: /^info\/lfs\/objects\/batch$/, methods: ['POST'] },
  { pattern: /^info\/lfs\/locks$/, methods: ['GET', 'POST'] },
  { pattern: /^info\/lfs\/locks\/verify$/, methods: ['POST'] },
  { pattern: /^info\/lfs\/locks\/[^/]+\/unlock$/, methods: ['POST'] },
];

const GITLAB_GIT_ENDPOINT_PATH_PATTERN =
  /\.git\/(?:info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/(?:objects\/batch|locks(?:\/verify|\/[^/]+\/unlock)?))$/;

const GitLabSessionIdentitySchema = z
  .object({
    accountId: z.string().min(1).nullable(),
    accountLogin: z.string().min(1).nullable(),
  })
  .strict()
  .refine(identity => identity.accountId !== null || identity.accountLogin !== null);
const GitLabProjectTokenDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const GitLabCredentialIdSchema = z.object({ credentialId: z.uuid() });
const GitLabCredentialFenceSchema = GitLabCredentialIdSchema.extend({
  credentialVersion: z.number().int().positive(),
});
const GitLabCapabilityCredentialSourceSchema = z.union([
  z.object({ type: z.literal('integration') }).strict(),
  GitLabCredentialIdSchema.extend({ type: z.literal('integration') }).strict(),
  GitLabCredentialFenceSchema.extend({ type: z.literal('integration') }).strict(),
  z
    .object({
      type: z.literal('project'),
      projectId: z.number().int().positive(),
      tokenDigest: GitLabProjectTokenDigestSchema,
    })
    .strict(),
  GitLabCredentialFenceSchema.extend({
    type: z.literal('project'),
    projectId: z.number().int().positive(),
  }).strict(),
]);
const GitLabSessionCapabilityClaimsBaseSchema = z.object({
  purpose: z.literal(CAPABILITY_PURPOSE),
  userId: z.string().min(1),
  orgId: z.string().uuid().optional(),
  integrationId: z.string().uuid(),
  instanceOrigin: z.string().url().refine(isCanonicalGitLabInstanceUrl),
  projectPath: GitLabProjectPathSchema,
  authType: z.enum(['oauth', 'pat']),
  identity: GitLabSessionIdentitySchema,
  source: GitLabCapabilityCredentialSourceSchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
const GitLabSessionCapabilityClaimsSchema = GitLabSessionCapabilityClaimsBaseSchema.extend({
  version: z.literal(2),
  outboundContainerId: z.string().min(1),
})
  .strict()
  .refine(claims => claims.expiresAt > claims.issuedAt)
  .refine(
    claims => claims.expiresAt - claims.issuedAt <= MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS
  );

export type GitLabAuthType = 'oauth' | 'pat';
export type GitLabSessionIdentity = z.infer<typeof GitLabSessionIdentitySchema>;
export type GitLabCapabilityCredentialSource = z.infer<
  typeof GitLabCapabilityCredentialSourceSchema
>;
export type GitLabSessionCapabilitySubject = {
  userId: string;
  outboundContainerId: string;
  orgId?: string;
  integrationId: string;
  instanceOrigin: string;
  projectPath: string;
  authType: GitLabAuthType;
  identity: GitLabSessionIdentity;
  source: GitLabCapabilityCredentialSource;
};
export type GitLabSessionCapabilityClaims = z.infer<typeof GitLabSessionCapabilityClaimsSchema>;

function decodeGitLabPathSegment(
  segment: string
):
  | { value: string; failure: null }
  | { value: null; failure: 'invalid_upstream_url' | 'invalid_upstream_request' } {
  if (segment.length === 0) {
    return { value: null, failure: 'invalid_upstream_request' };
  }
  let current: string;
  try {
    current = decodeURIComponent(segment);
  } catch {
    return { value: null, failure: 'invalid_upstream_url' };
  }
  while (current.includes('%')) {
    // Keep lone percent signs literal so a trailing `%` (for example from an
    // encoded `%25`) does not stop nested decoding of the other sequences.
    const escaped = current.replace(/%(?![0-9A-Fa-f]{2})/g, '%25');
    let next: string;
    try {
      next = decodeURIComponent(escaped);
    } catch {
      return { value: null, failure: 'invalid_upstream_url' };
    }
    if (next === current) break;
    current = next;
  }
  if (current.includes('\\')) {
    return { value: null, failure: 'invalid_upstream_request' };
  }
  for (let index = 0; index < current.length; index += 1) {
    const code = current.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return { value: null, failure: 'invalid_upstream_request' };
    }
  }
  if (current.split('/').some(part => part.length === 0 || part === '.' || part === '..')) {
    return { value: null, failure: 'invalid_upstream_request' };
  }
  return { value: current, failure: null };
}

function gitLabSegmentHasFormatSuffix(segment: string): boolean {
  if (!GITLAB_FORMAT_SUFFIX_SEGMENT_PATTERN.test(segment)) return false;
  const base = segment.split('.')[0] ?? '';
  return GITLAB_PROJECT_KEYWORD_SEGMENTS.has(base.toLowerCase()) || /^[1-9]\d*$/.test(base);
}

function gitLabSegmentIsFreeIdentifier(segments: readonly string[], index: number): boolean {
  if (index === 0) return false;
  const family = segments[0].toLowerCase();
  if (family === 'repository') {
    if (index !== 2) return false;
    const collection = segments[1].toLowerCase();
    return (
      collection === 'files' ||
      collection === 'branches' ||
      collection === 'tags' ||
      collection === 'commits'
    );
  }
  if (family === 'jobs') {
    if (index === 2 && segments[1].toLowerCase() === 'artifacts') {
      return true;
    }
    if (
      index >= 4 &&
      segments[1].toLowerCase() === 'artifacts' &&
      segments[3].toLowerCase() === 'raw'
    ) {
      return true;
    }
    return (
      index >= 3 &&
      segments[2].toLowerCase() === 'artifacts' &&
      GITLAB_NUMERIC_ID_PATTERN.test(segments[1])
    );
  }
  if (family === 'labels' || family === 'releases' || family === 'wikis') {
    return index === 1;
  }
  return false;
}

function gitLabSegmentIsPipelinesLatest(segments: readonly string[]): boolean {
  if (segments.length !== 2 || segments[0].toLowerCase() !== 'pipelines') return false;
  return /^latest(?:\.[A-Za-z0-9]+)?$/i.test(segments[1]);
}

function gitLabSegmentsAreJobsArtifactsReadEndpoint(segments: readonly string[]): boolean {
  if (
    segments.length < 4 ||
    segments[0].toLowerCase() !== 'jobs' ||
    segments[1].toLowerCase() !== 'artifacts'
  ) {
    return false;
  }
  const action = segments[3].toLowerCase();
  if (action === 'download' || action === 'browse') {
    return segments.length === 4;
  }
  return action === 'raw' && segments.length >= 5;
}

function gitLabSegmentIsNumericId(
  segments: readonly string[],
  index: number,
  isRead: boolean
): boolean {
  if (index === 0) return false;
  const family = segments[0].toLowerCase();
  if (index === 1 && isRead) {
    if (gitLabSegmentIsPipelinesLatest(segments)) return false;
    if (gitLabSegmentsAreJobsArtifactsReadEndpoint(segments)) return false;
  }
  if (
    index === 1 &&
    (family === 'merge_requests' ||
      family === 'issues' ||
      family === 'pipelines' ||
      family === 'jobs' ||
      family === 'milestones' ||
      family === 'snippets')
  ) {
    return true;
  }
  if (family === 'merge_requests' || family === 'issues') {
    const previous = segments[index - 1]?.toLowerCase();
    return previous === 'notes' || previous === 'award_emoji' || previous === 'links';
  }
  return false;
}

function gitLabSegmentsMatchAnyPattern(
  segments: readonly string[],
  patterns: readonly (readonly string[])[]
): boolean {
  const explodedSegments = segments.flatMap(segment => segment.split('/'));
  const variants = [
    segments,
    explodedSegments,
    segments.map(segment => segment.replace(/%/g, '')),
    explodedSegments.map(segment => segment.replace(/%/g, '')),
  ];
  return patterns.some(pattern =>
    variants.some(variant => gitLabSegmentsMatchPattern(variant, pattern))
  );
}

function gitLabTokenMatches(token: string, value: string, isFinal: boolean): boolean {
  if (token === ':num') {
    const candidate = isFinal
      ? (GITLAB_NUMERIC_ID_WITH_FORMAT_PATTERN.exec(value)?.[1] ?? value)
      : value;
    return GITLAB_NUMERIC_ID_PATTERN.test(candidate);
  }
  if (token === ':token' || token === ':any') {
    return value.length > 0 && !value.includes('/');
  }
  if (token === ':free') {
    return value.length > 0;
  }
  const normalizedToken = token.toLowerCase();
  const normalizedValue = value.toLowerCase();
  if (isFinal) {
    return (
      normalizedValue === normalizedToken ||
      (normalizedValue.startsWith(`${normalizedToken}.`) &&
        /^[A-Za-z0-9]+$/.test(value.slice(normalizedToken.length + 1)))
    );
  }
  return normalizedValue === normalizedToken;
}

function gitLabSegmentsMatchPattern(
  segments: readonly string[],
  pattern: readonly string[]
): boolean {
  if (segments.length !== pattern.length) return false;
  return pattern.every((token, index) =>
    gitLabTokenMatches(token, segments[index], index === pattern.length - 1)
  );
}

export function validateGitLabSessionCapabilityPath(
  requestMethod: string,
  pathname: string,
  session: Pick<GitLabSessionCapabilitySubject, 'projectPath' | 'source'>,
  basePath: string
): {
  failure: 'invalid_upstream_url' | 'invalid_upstream_request' | 'repository_mismatch' | null;
  authSurface: 'git' | 'api';
} {
  const method = requestMethod.toUpperCase();
  const repositoryPath = `${basePath}/${session.projectPath}.git`;
  if (pathname.startsWith(`${repositoryPath}/`)) {
    const gitRest = pathname.slice(repositoryPath.length + 1);
    const endpointRule = GITLAB_GIT_ENDPOINT_METHODS.find(rule => rule.pattern.test(gitRest));
    if (endpointRule) {
      return {
        failure: endpointRule.methods.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'git',
      };
    }
  }
  if (GITLAB_GIT_ENDPOINT_PATH_PATTERN.test(pathname)) {
    return { failure: 'repository_mismatch', authSurface: 'git' };
  }

  const projectApiPrefix = `${basePath}/api/v4/projects/`;
  if (pathname.startsWith(projectApiPrefix)) {
    const [projectSelector, ...remainingSegments] = pathname
      .slice(projectApiPrefix.length)
      .split('/');
    if (!projectSelector) return { failure: 'invalid_upstream_url', authSurface: 'api' };
    let decodedProjectSelector: string;
    try {
      decodedProjectSelector = decodeURIComponent(projectSelector);
    } catch {
      return { failure: 'invalid_upstream_url', authSurface: 'api' };
    }
    const selectorMatches =
      decodedProjectSelector === session.projectPath ||
      (session.source.type === 'project' &&
        decodedProjectSelector === String(session.source.projectId));
    if (!selectorMatches) return { failure: 'repository_mismatch', authSurface: 'api' };
    if (remainingSegments.length === 0) {
      return {
        failure: GITLAB_PROJECT_READ_METHODS.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    const decodedSegments: string[] = [];
    for (const segment of remainingSegments) {
      const decoded = decodeGitLabPathSegment(segment);
      if (decoded.failure) return { failure: decoded.failure, authSurface: 'api' };
      decodedSegments.push(decoded.value);
    }
    const isFinalOnly = decodedSegments.length === 1;
    const familySegment = decodedSegments[0];
    const familyPattern = isFinalOnly
      ? GITLAB_PROJECT_FAMILY_SEGMENT_PATTERN
      : GITLAB_PROJECT_FAMILY_WITHOUT_FORMAT_PATTERN;
    if (!familyPattern.test(familySegment)) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    const normalizedSegments = [familySegment.toLowerCase(), ...decodedSegments.slice(1)];
    const isRead = GITLAB_PROJECT_READ_METHODS.includes(method);
    for (let index = 1; index < normalizedSegments.length; index += 1) {
      const segment = normalizedSegments[index];
      if (gitLabSegmentIsFreeIdentifier(normalizedSegments, index)) continue;
      const isFinal = index === normalizedSegments.length - 1;
      if (gitLabSegmentIsNumericId(normalizedSegments, index, isRead)) {
        const candidate = isFinal
          ? (GITLAB_NUMERIC_ID_WITH_FORMAT_PATTERN.exec(segment)?.[1] ?? segment)
          : segment;
        if (!GITLAB_NUMERIC_ID_PATTERN.test(candidate)) {
          return { failure: 'invalid_upstream_request', authSurface: 'api' };
        }
        continue;
      }
      if (!isFinal && gitLabSegmentHasFormatSuffix(segment)) {
        return { failure: 'invalid_upstream_request', authSurface: 'api' };
      }
    }
    const family = isFinalOnly
      ? (normalizedSegments[0].split('.')[0] ?? '')
      : normalizedSegments[0];
    const policy = Object.hasOwn(GITLAB_PROJECT_FAMILY_POLICY, family)
      ? GITLAB_PROJECT_FAMILY_POLICY[family]
      : 'refused';
    const isMutating = GITLAB_PROJECT_MUTATING_METHODS.includes(method);
    if (!isRead && !isMutating) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (policy === 'refused') {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (isRead) {
      const secretRead = gitLabSegmentsMatchAnyPattern(
        normalizedSegments,
        GITLAB_PROJECT_SECRET_READ_PATTERNS
      );
      return {
        failure: secretRead ? 'invalid_upstream_request' : null,
        authSurface: 'api',
      };
    }
    const denied = gitLabSegmentsMatchAnyPattern(
      normalizedSegments,
      GITLAB_PROJECT_DENIED_PATTERNS
    );
    if (denied) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    const allowedWrite =
      policy === 'read-write' &&
      GITLAB_PROJECT_WRITE_RULES.some(
        rule =>
          rule.method === method && gitLabSegmentsMatchPattern(normalizedSegments, rule.pattern)
      );
    return {
      failure: allowedWrite ? null : 'invalid_upstream_request',
      authSurface: 'api',
    };
  }
  const apiPrefix = `${basePath}/api/v4`;
  return {
    failure: 'invalid_upstream_request',
    authSurface:
      pathname === apiPrefix ||
      pathname.startsWith(`${apiPrefix}/`) ||
      pathname === `${basePath}/api/graphql`
        ? 'api'
        : 'git',
  };
}
export type GitLabSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';
export class GitLabSessionCapabilityError extends Error {
  constructor(readonly reason: GitLabSessionCapabilityFailureReason) {
    super(reason);
    this.name = 'GitLabSessionCapabilityError';
  }
}

function isCanonicalGitLabInstanceUrl(instanceUrl: string): boolean {
  return normalizeGitLabInstanceUrl(instanceUrl) === instanceUrl;
}

export class GitLabSessionCapabilityCodec {
  constructor(private readonly encryptionKey: string) {}

  issue(subject: GitLabSessionCapabilitySubject): string {
    if (subject.outboundContainerId.length === 0) {
      throw new GitLabSessionCapabilityError('capability_configuration_error');
    }
    const issuedAt = Date.now();
    const parsed = GitLabSessionCapabilityClaimsSchema.safeParse({
      purpose: CAPABILITY_PURPOSE,
      version: 2,
      ...subject,
      issuedAt,
      expiresAt: issuedAt + MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
    });
    if (!parsed.success) throw new GitLabSessionCapabilityError('invalid_capability');
    try {
      return `${BOUND_CAPABILITY_PREFIX}${encryptWithSymmetricKey(JSON.stringify(parsed.data), this.encryptionKey)}`;
    } catch {
      throw new GitLabSessionCapabilityError('capability_configuration_error');
    }
  }

  decode(capability: string): GitLabSessionCapabilityClaims {
    if (!capability.startsWith(BOUND_CAPABILITY_PREFIX)) {
      throw new GitLabSessionCapabilityError('invalid_capability');
    }

    const encrypted = capability.slice(BOUND_CAPABILITY_PREFIX.length);
    if (!hasCanonicalEncryptedValueFormat(encrypted)) {
      throw new GitLabSessionCapabilityError('invalid_capability');
    }
    let serialized: string;
    try {
      serialized = decryptWithSymmetricKey(encrypted, this.encryptionKey);
    } catch {
      throw new GitLabSessionCapabilityError('invalid_capability');
    }
    let value: unknown;
    try {
      value = JSON.parse(serialized);
    } catch {
      throw new GitLabSessionCapabilityError('invalid_capability');
    }
    const parsed = GitLabSessionCapabilityClaimsSchema.safeParse(value);
    if (!parsed.success) {
      throw new GitLabSessionCapabilityError('invalid_capability');
    }
    if (parsed.data.expiresAt <= Date.now()) {
      throw new GitLabSessionCapabilityError('expired_capability');
    }
    return parsed.data;
  }
}
