import { z } from 'zod';
import {
  decodeCapabilityEnvelope,
  encodeCapabilityEnvelope,
} from './lib/session-capability-envelope.js';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import {
  GitLabCapabilityCredentialSourceSchema,
  GitLabSessionIdentitySchema,
  type GitLabCapabilityCredentialSource,
  type GitLabSessionCapabilityFailureReason,
  type GitLabSessionIdentity,
} from '@kilocode/worker-utils/github-authorization';
import {
  GitLabProjectPathSchema,
  normalizeGitLabInstanceUrl,
} from '@kilocode/worker-utils/gitlab-url';

export type {
  GitLabCapabilityCredentialSource,
  GitLabSessionCapabilityFailureReason,
  GitLabSessionIdentity,
} from '@kilocode/worker-utils/github-authorization';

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
    const [projectSelector, ...remainingSegments] = pathname
      .slice(projectApiPrefix.length)
      .split('/');
    if (!projectSelector) return { failure: 'invalid_upstream_url', authSurface: 'api' };
    let decodedProjectSelector: string;
    let decodedFamilySegment: string;
    try {
      decodedProjectSelector = decodeURIComponent(projectSelector);
      decodedFamilySegment = decodeURIComponent(remainingSegments[0] ?? '');
    } catch {
      return { failure: 'invalid_upstream_url', authSurface: 'api' };
    }
    const selectorMatches =
      decodedProjectSelector === session.projectPath ||
      (session.source.type === 'project' &&
        decodedProjectSelector === String(session.source.projectId));
    if (!selectorMatches) return { failure: 'repository_mismatch', authSurface: 'api' };
    // Only the exact project root (no following segments) answers reads only.
    // Any empty segment (e.g. `//variables` or a trailing slash) or a family
    // segment that is not a single identifier with an optional format suffix
    // (rejecting decoded slashes/backslashes, nested percent-encoding, and
    // leading dots) is refused rather than falling back to the root policy.
    if (remainingSegments.some(segment => segment === '')) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    if (remainingSegments.length === 0) {
      return {
        failure: GITLAB_PROJECT_READ_METHODS.includes(method) ? null : 'invalid_upstream_request',
        authSurface: 'api',
      };
    }
    if (!GITLAB_PROJECT_FAMILY_SEGMENT_PATTERN.test(decodedFamilySegment)) {
      return { failure: 'invalid_upstream_request', authSurface: 'api' };
    }
    // Strip the optional format suffix, which the upstream router strips
    // before it selects a resource.
    const family = (decodedFamilySegment.split('.')[0] ?? '').toLowerCase();
    const policy = Object.hasOwn(GITLAB_PROJECT_FAMILY_POLICY, family)
      ? GITLAB_PROJECT_FAMILY_POLICY[family]
      : 'refused';
    return {
      failure:
        policy === 'refused' ||
        (policy === 'read-only' && !GITLAB_PROJECT_READ_METHODS.includes(method))
          ? 'invalid_upstream_request'
          : null,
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
    return encodeCapabilityEnvelope({
      prefix: BOUND_CAPABILITY_PREFIX,
      claims: {
        purpose: CAPABILITY_PURPOSE,
        version: 2,
        ...subject,
        issuedAt,
        expiresAt: issuedAt + MAX_GITLAB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
      },
      claimsSchema: GitLabSessionCapabilityClaimsSchema,
      createError: reason => new GitLabSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }

  decode(capability: string): GitLabSessionCapabilityClaims {
    return decodeCapabilityEnvelope({
      capability,
      prefix: BOUND_CAPABILITY_PREFIX,
      claimsSchema: GitLabSessionCapabilityClaimsSchema,
      createError: reason => new GitLabSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }
}
