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

const GITLAB_PROJECT_READ_METHODS: readonly string[] = ['GET', 'HEAD'];

type GitLabRouteSegmentMatcher = (segment: string) => boolean;

type GitLabMutationRoute = {
  methods: readonly string[];
  segments: readonly (string | GitLabRouteSegmentMatcher)[];
};

const MAX_GITLAB_ROUTE_SEGMENT_DECODE_DEPTH = 4;

const stripGitLabFormatSuffix = (segment: string): string => segment.replace(/\.[A-Za-z0-9]+$/, '');

const normalizeGitLabRouteSegment = (segment: string): string =>
  stripGitLabFormatSuffix(segment).toLowerCase();

// Decode repeatedly so route matching observes the same segment value through
// multiple decoding layers before the allowlists evaluate it.
function decodeGitLabRouteSegment(segment: string): string | null {
  let decoded = segment;
  for (let depth = 0; depth < MAX_GITLAB_ROUTE_SEGMENT_DECODE_DEPTH; depth++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) return decoded;
    decoded = next;
  }
  return null;
}

const numericRouteSegment: GitLabRouteSegmentMatcher = segment =>
  /^\d+$/.test(stripGitLabFormatSuffix(segment));

const anyRouteSegment: GitLabRouteSegmentMatcher = () => true;

const mutationRoute = (
  methods: readonly string[],
  ...segments: (string | GitLabRouteSegmentMatcher)[]
): GitLabMutationRoute => ({ methods, segments });

const GITLAB_PROJECT_MUTATION_ROUTES: Record<string, readonly GitLabMutationRoute[]> = {
  issues: [
    mutationRoute(['POST'], 'issues'),
    mutationRoute(['PUT', 'PATCH'], 'issues', numericRouteSegment),
    mutationRoute(['DELETE'], 'issues', numericRouteSegment),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'notes'),
    mutationRoute(
      ['PUT', 'PATCH', 'DELETE'],
      'issues',
      numericRouteSegment,
      'notes',
      numericRouteSegment
    ),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'discussions'),
    mutationRoute(['PUT', 'PATCH'], 'issues', numericRouteSegment, 'discussions', anyRouteSegment),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'discussions', anyRouteSegment, 'notes'),
    mutationRoute(
      ['PUT', 'PATCH', 'DELETE'],
      'issues',
      numericRouteSegment,
      'discussions',
      anyRouteSegment,
      'notes',
      numericRouteSegment
    ),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'time_estimate'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'reset_time_estimate'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'add_spent_time'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'reset_spent_time'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'subscribe'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'unsubscribe'),
    mutationRoute(['POST'], 'issues', numericRouteSegment, 'todo'),
  ],
  jobs: [
    mutationRoute(['POST'], 'jobs', numericRouteSegment, 'retry'),
    mutationRoute(['POST'], 'jobs', numericRouteSegment, 'cancel'),
  ],
  labels: [
    mutationRoute(['POST'], 'labels'),
    mutationRoute(['PUT', 'PATCH'], 'labels', anyRouteSegment),
    mutationRoute(['DELETE'], 'labels', anyRouteSegment),
  ],
  merge_requests: [
    mutationRoute(['POST'], 'merge_requests'),
    mutationRoute(['PUT', 'PATCH'], 'merge_requests', numericRouteSegment),
    mutationRoute(['DELETE'], 'merge_requests', numericRouteSegment),
    mutationRoute(['POST'], 'merge_requests', numericRouteSegment, 'notes'),
    mutationRoute(
      ['PUT', 'PATCH', 'DELETE'],
      'merge_requests',
      numericRouteSegment,
      'notes',
      numericRouteSegment
    ),
    mutationRoute(['POST'], 'merge_requests', numericRouteSegment, 'discussions'),
    mutationRoute(
      ['PUT', 'PATCH'],
      'merge_requests',
      numericRouteSegment,
      'discussions',
      anyRouteSegment
    ),
    mutationRoute(
      ['POST'],
      'merge_requests',
      numericRouteSegment,
      'discussions',
      anyRouteSegment,
      'notes'
    ),
    mutationRoute(
      ['PUT', 'PATCH', 'DELETE'],
      'merge_requests',
      numericRouteSegment,
      'discussions',
      anyRouteSegment,
      'notes',
      numericRouteSegment
    ),
    mutationRoute(['POST'], 'merge_requests', numericRouteSegment, 'draft_notes'),
    mutationRoute(
      ['PUT', 'PATCH', 'DELETE'],
      'merge_requests',
      numericRouteSegment,
      'draft_notes',
      numericRouteSegment
    ),
    mutationRoute(
      ['POST'],
      'merge_requests',
      numericRouteSegment,
      'draft_notes',
      numericRouteSegment,
      'publish'
    ),
  ],
  milestones: [
    mutationRoute(['POST'], 'milestones'),
    mutationRoute(['PUT', 'PATCH'], 'milestones', numericRouteSegment),
    mutationRoute(['DELETE'], 'milestones', numericRouteSegment),
  ],
  pipelines: [
    mutationRoute(['POST'], 'pipelines', numericRouteSegment, 'retry'),
    mutationRoute(['POST'], 'pipelines', numericRouteSegment, 'cancel'),
  ],
  releases: [
    mutationRoute(['POST'], 'releases'),
    mutationRoute(['PUT', 'PATCH'], 'releases', anyRouteSegment),
    mutationRoute(['DELETE'], 'releases', anyRouteSegment),
  ],
  repository: [
    mutationRoute(['POST'], 'repository', 'commits'),
    mutationRoute(['POST'], 'repository', 'commits', anyRouteSegment, 'cherry_pick'),
    mutationRoute(['POST'], 'repository', 'commits', anyRouteSegment, 'revert'),
    mutationRoute(['POST'], 'repository', 'branches'),
    mutationRoute(['DELETE'], 'repository', 'branches', anyRouteSegment),
    mutationRoute(['POST'], 'repository', 'tags'),
    mutationRoute(['DELETE'], 'repository', 'tags', anyRouteSegment),
    mutationRoute(['POST'], 'repository', 'files', anyRouteSegment),
    mutationRoute(['PUT', 'PATCH'], 'repository', 'files', anyRouteSegment),
    mutationRoute(['DELETE'], 'repository', 'files', anyRouteSegment),
  ],
  snippets: [
    mutationRoute(['POST'], 'snippets'),
    mutationRoute(['PUT', 'PATCH'], 'snippets', numericRouteSegment),
    mutationRoute(['DELETE'], 'snippets', numericRouteSegment),
  ],
  statuses: [mutationRoute(['POST'], 'statuses', anyRouteSegment)],
  uploads: [mutationRoute(['POST'], 'uploads')],
  wikis: [
    mutationRoute(['POST'], 'wikis'),
    mutationRoute(['POST'], 'wikis', 'attachments'),
    mutationRoute(['PUT', 'PATCH'], 'wikis', anyRouteSegment),
    mutationRoute(['DELETE'], 'wikis', anyRouteSegment),
  ],
};

const GITLAB_MERGE_REQUEST_DENIED_SUBPATHS = new Set([
  'approval_rules',
  'approvals',
  'approve',
  'unapprove',
  'reset_approvals',
  'merge',
  'cancel_merge_when_pipeline_succeeds',
  'rebase',
]);

const GITLAB_ISSUE_DENIED_SUBPATHS = new Set(['move', 'clone', 'promote_to_epic', 'links']);

function isDeniedGitLabProjectSubpath(
  family: string,
  subSegments: readonly string[],
  method: string
): boolean {
  const normalizedTokens = subSegments
    .flatMap(segment => segment.split('/'))
    .map(normalizeGitLabRouteSegment);
  switch (family) {
    case 'merge_requests':
      return normalizedTokens.some(token => GITLAB_MERGE_REQUEST_DENIED_SUBPATHS.has(token));
    case 'issues':
      return normalizedTokens.some(token => GITLAB_ISSUE_DENIED_SUBPATHS.has(token));
    case 'jobs':
      return (
        normalizedTokens.includes('erase') ||
        (method === 'DELETE' && normalizedTokens.includes('artifacts'))
      );
    case 'labels':
    case 'milestones':
      return normalizedTokens.includes('promote');
    case 'repository':
      return (
        (normalizedTokens[0] === 'branches' &&
          (normalizedTokens[2] === 'protect' || normalizedTokens[2] === 'unprotect')) ||
        (normalizedTokens[0] === 'merged_branches' && method === 'DELETE')
      );
    case 'pipelines':
      return normalizedTokens.includes('variables');
    default:
      return false;
  }
}

function matchesGitLabMutationRoute(
  segments: readonly string[],
  route: GitLabMutationRoute
): boolean {
  if (segments.length !== route.segments.length) return false;
  return route.segments.every((expected, index) => {
    const segment = segments[index] ?? '';
    return typeof expected === 'string'
      ? normalizeGitLabRouteSegment(segment) === expected
      : expected(segment);
  });
}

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
  const gitEndpoint =
    /^(?:info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/(?:objects\/batch|locks(?:\/verify|\/[^/]+\/unlock)?))$/;
  if (
    pathname.startsWith(`${repositoryPath}/`) &&
    gitEndpoint.test(pathname.slice(repositoryPath.length + 1))
  ) {
    return { failure: null, authSurface: 'git' };
  }
  if (
    /\.git\/(?:info\/refs|git-upload-pack|git-receive-pack|info\/lfs\/(?:objects\/batch|locks(?:\/verify|\/[^/]+\/unlock)?))$/.test(
      pathname
    )
  ) {
    return { failure: 'repository_mismatch', authSurface: 'git' };
  }

  const projectApiPrefix = `${basePath}/api/v4/projects/`;
  if (pathname.startsWith(projectApiPrefix)) {
    const [rawProjectSelector, ...rawSegments] = pathname.slice(projectApiPrefix.length).split('/');
    if (!rawProjectSelector) return { failure: 'invalid_upstream_url', authSurface: 'api' };
    let decodedProjectSelector: string;
    try {
      decodedProjectSelector = decodeURIComponent(rawProjectSelector);
    } catch {
      return { failure: 'invalid_upstream_url', authSurface: 'api' };
    }
    const decodedSegments: string[] = [];
    for (const rawSegment of rawSegments) {
      const decodedSegment = decodeGitLabRouteSegment(rawSegment);
      if (decodedSegment === null) {
        return { failure: 'invalid_upstream_url', authSurface: 'api' };
      }
      decodedSegments.push(decodedSegment);
    }
    const selectorMatches =
      decodedProjectSelector === session.projectPath ||
      (session.source.type === 'project' &&
        decodedProjectSelector === String(session.source.projectId));
    if (!selectorMatches) return { failure: 'repository_mismatch', authSurface: 'api' };
    // Decode and validate every segment after the project selector before any
    // family or route matching. Empty segments (e.g. `//variables` or a
    // trailing slash), backslashes, and dot-segment traversal are refused, and
    // the family segment must be a single identifier with an optional format
    // suffix (rejecting decoded slashes/backslashes and leading dots).
    if (
      decodedSegments.some(segment => {
        if (segment === '' || segment.includes('\\')) return true;
        return segment.split('/').some(part => part === '' || part === '.' || part === '..');
      })
    ) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    // Only the exact project root (no following segments) answers reads only.
    if (decodedSegments.length === 0) {
      return {
        failure: GITLAB_PROJECT_READ_METHODS.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    const decodedFamilySegment = decodedSegments[0] ?? '';
    if (!GITLAB_PROJECT_FAMILY_SEGMENT_PATTERN.test(decodedFamilySegment)) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    // Strip the optional format suffix, which the upstream router strips
    // before it selects a resource.
    const family = normalizeGitLabRouteSegment(decodedFamilySegment);
    const policy = Object.hasOwn(GITLAB_PROJECT_FAMILY_POLICY, family)
      ? GITLAB_PROJECT_FAMILY_POLICY[family]
      : 'refused';
    if (policy === 'refused') {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (policy === 'read-only') {
      return {
        failure: GITLAB_PROJECT_READ_METHODS.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    if (isDeniedGitLabProjectSubpath(family, decodedSegments.slice(1), method)) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (GITLAB_PROJECT_READ_METHODS.includes(method)) {
      return { failure: null, authSurface: 'api' };
    }
    // Mutating requests under read-write families are default-deny: both the
    // HTTP method and the full decoded subpath must match an explicit route.
    const routes = GITLAB_PROJECT_MUTATION_ROUTES[family] ?? [];
    const permitted = routes.some(
      route => route.methods.includes(method) && matchesGitLabMutationRoute(decodedSegments, route)
    );
    return {
      failure: permitted ? null : 'invalid_upstream_request',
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
