import { z } from 'zod';
import {
  createSessionCapabilityCache,
  decodeCapabilityEnvelope,
  deepFreeze,
  encodeCapabilityEnvelope,
  type SessionCapabilityCache,
  type SessionCapabilityCacheLookup,
  type SessionCapabilityCacheOptions,
} from './lib/session-capability-envelope.js';
import {
  CURRENT_CAPABILITY_PREFIX,
  GITHUB_TASK_CAPABILITY_PREFIX,
} from '@kilocode/worker-utils/scm-capability-contract';
import {
  githubRepositoryPathSegmentSchema,
  githubTaskGrantSchema,
  type GitHubTaskGrant,
} from '@kilocode/worker-utils/github-task-grant';
import { GitHubAppTypeSchema } from '@kilocode/worker-utils/github-authorization';

const BOUND_CAPABILITY_PREFIX = CURRENT_CAPABILITY_PREFIX.github;
const TASK_CAPABILITY_PREFIX = GITHUB_TASK_CAPABILITY_PREFIX;
const CAPABILITY_PURPOSE = 'github_scm_session';
const MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS = 4 * 60 * 60 * 1000;

// Capability claims historically trimmed surrounding whitespace before
// validating the repository path segment; keep that normalization so existing
// sealed capabilities decode unchanged while sharing the segment rules.
const GitHubPathPartSchema = z.string().trim().pipe(githubRepositoryPathSegmentSchema);

const GitAuthorSchema = z
  .object({
    name: z.string().min(1),
    email: z.string().min(1),
  })
  .strict();
/** The sealed commit-signing tuple. Only a personal, non-task-scoped `standard` grant carries it. */
const GitHubCommitSigningClaimSchema = z
  .object({
    authorizationId: z.string().uuid(),
    githubUserId: z.string().min(1),
    connectionGeneration: z.string().uuid(),
    signingKeyVersion: z.number().int().positive(),
  })
  .strict();
const GitHubSessionIdentitySchema = z
  .object({
    installationId: z.string().min(1),
    accountLogin: z.string().min(1),
    appType: GitHubAppTypeSchema,
    gitAuthor: GitAuthorSchema,
    commitCoAuthor: GitAuthorSchema.optional(),
  })
  .strict();
const GitHubSessionCapabilityClaimsBaseSchema = z.object({
  purpose: z.literal(CAPABILITY_PURPOSE),
  userId: z.string().min(1),
  orgId: z.string().uuid().optional(),
  integrationId: z.string().uuid().optional(),
  accessPurpose: z.enum(['workflow', 'agent']).optional(),
  owner: GitHubPathPartSchema,
  repo: GitHubPathPartSchema,
  /** Immutable repository ID; when present every redemption mints a token restricted to it. */
  repositoryId: z.number().int().positive().safe().optional(),
  source: z.enum(['user', 'installation']),
  identity: GitHubSessionIdentitySchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
const GitHubBoundSessionCapabilityClaimsSchema = GitHubSessionCapabilityClaimsBaseSchema.extend({
  version: z.literal(2),
  readOnly: z.never().optional(),
  outboundContainerId: z.string().min(1),
  permissionScope: z.literal('repository').optional(),
  signing: GitHubCommitSigningClaimSchema.optional(),
}).strict();
const GitHubTaskSessionCapabilityClaimsSchema = GitHubSessionCapabilityClaimsBaseSchema.extend({
  version: z.literal(3),
  outboundContainerId: z.string().min(1),
  taskGrant: githubTaskGrantSchema,
}).strict();
const GitHubReadOnlySessionCapabilityClaimsSchema = GitHubBoundSessionCapabilityClaimsSchema.extend(
  {
    readOnly: z.literal(true),
    orgId: z.string().uuid(),
    integrationId: z.string().uuid(),
    accessPurpose: z.literal('workflow'),
    repositoryId: z.number().int().positive().safe(),
    source: z.literal('installation'),
    identity: GitHubSessionIdentitySchema.omit({ commitCoAuthor: true }),
    signing: z.never().optional(),
  }
);
const GitHubSessionCapabilityClaimsSchema = z
  .union([
    GitHubBoundSessionCapabilityClaimsSchema,
    GitHubTaskSessionCapabilityClaimsSchema,
    GitHubReadOnlySessionCapabilityClaimsSchema,
  ])
  .refine(
    claims =>
      claims.version !== 2 ||
      claims.permissionScope === undefined ||
      claims.source === 'installation'
  )
  .refine(
    claims =>
      claims.version !== 2 ||
      claims.signing === undefined ||
      (claims.source === 'user' &&
        claims.permissionScope === undefined &&
        claims.identity.appType === 'standard')
  )
  .refine(
    claims =>
      claims.version !== 3 ||
      (claims.taskGrant.repository.owner === claims.owner &&
        claims.taskGrant.repository.name === claims.repo)
  )
  .refine(claims => claims.expiresAt > claims.issuedAt)
  .refine(
    claims => claims.expiresAt - claims.issuedAt <= MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS
  );

export type GitHubAuthSource = 'user' | 'installation';
export type GitHubSessionIdentity = z.infer<typeof GitHubSessionIdentitySchema>;
export type GitHubCommitSigningClaim = z.infer<typeof GitHubCommitSigningClaimSchema>;
export type GitHubSessionCapabilitySubject = {
  userId: string;
  outboundContainerId: string;
  readOnly?: true;
  permissionScope?: 'repository';
  taskGrant?: GitHubTaskGrant;
  /** Sealed only on a personal, non-task-scoped v2 capability. */
  signing?: GitHubCommitSigningClaim;
  orgId?: string;
  integrationId?: string;
  accessPurpose?: 'workflow' | 'agent';
  owner: string;
  repo: string;
  repositoryId?: number;
  source: GitHubAuthSource;
  identity: GitHubSessionIdentity;
};
export type GitHubSessionCapabilityClaims = z.infer<typeof GitHubSessionCapabilityClaimsSchema>;
export type GitHubSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';

export class GitHubSessionCapabilityError extends Error {
  constructor(readonly reason: GitHubSessionCapabilityFailureReason) {
    super(reason);
    this.name = 'GitHubSessionCapabilityError';
  }
}

export function normalizeGitHubRepository(
  githubRepo: string
): { owner: string; repo: string } | null {
  const parts = githubRepo.split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0]?.trim().toLowerCase();
  const repo = parts[1]?.trim().toLowerCase();
  const parsed = z
    .object({ owner: githubRepositoryPathSegmentSchema, repo: githubRepositoryPathSegmentSchema })
    .safeParse({
      owner,
      repo,
    });
  return parsed.success ? parsed.data : null;
}

export type GitHubSessionCapabilityCacheLookup =
  SessionCapabilityCacheLookup<GitHubSessionCapabilityClaims>;

export type GitHubSessionCapabilityCache = SessionCapabilityCache<GitHubSessionCapabilityClaims>;

export type GitHubSessionCapabilityCacheOptions = SessionCapabilityCacheOptions;

export function createGitHubSessionCapabilityCache(
  options: GitHubSessionCapabilityCacheOptions = {}
): GitHubSessionCapabilityCache {
  return createSessionCapabilityCache<GitHubSessionCapabilityClaims>(options);
}

const defaultGitHubSessionCapabilityCache = createGitHubSessionCapabilityCache();

export function invalidateGitHubSessionCapability(capability: string): void {
  defaultGitHubSessionCapabilityCache.invalidate(capability);
}

export function clearGitHubSessionCapabilityCache(): void {
  defaultGitHubSessionCapabilityCache.clear();
}

export class GitHubSessionCapabilityCodec {
  constructor(
    private readonly encryptionKey: string,
    private readonly capabilityCache: GitHubSessionCapabilityCache = defaultGitHubSessionCapabilityCache
  ) {}

  issue(subject: GitHubSessionCapabilitySubject): string {
    if (subject.outboundContainerId.length === 0) {
      throw new GitHubSessionCapabilityError('capability_configuration_error');
    }
    const issuedAt = Date.now();
    const { taskGrant, signing, ...boundSubject } = subject;
    const version = taskGrant ? 3 : 2;
    return encodeCapabilityEnvelope({
      prefix: version === 3 ? TASK_CAPABILITY_PREFIX : BOUND_CAPABILITY_PREFIX,
      claims: {
        purpose: CAPABILITY_PURPOSE,
        version,
        ...boundSubject,
        ...(taskGrant ? { taskGrant } : {}),
        ...(!taskGrant && signing !== undefined ? { signing } : {}),
        issuedAt,
        expiresAt: issuedAt + MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
      },
      claimsSchema: GitHubSessionCapabilityClaimsSchema,
      createError: reason => new GitHubSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }

  decode(capability: string): GitHubSessionCapabilityClaims {
    const format = capability.startsWith(TASK_CAPABILITY_PREFIX)
      ? { prefix: TASK_CAPABILITY_PREFIX, version: 3 as const }
      : capability.startsWith(BOUND_CAPABILITY_PREFIX)
        ? { prefix: BOUND_CAPABILITY_PREFIX, version: 2 as const }
        : null;
    if (!format) throw new GitHubSessionCapabilityError('invalid_capability');

    return decodeCapabilityEnvelope({
      capability,
      prefix: format.prefix,
      claimsSchema: GitHubSessionCapabilityClaimsSchema,
      createError: reason => new GitHubSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
      beforeDecrypt: () => {
        const cached = this.capabilityCache.get(capability, this.encryptionKey);
        if (cached.state === 'hit') return cached.claims;
        if (cached.state === 'expired') {
          throw new GitHubSessionCapabilityError('expired_capability');
        }
        return undefined;
      },
      validateClaims: claims => claims.version === format.version,
      onDecoded: claims => {
        const frozenClaims = deepFreeze(claims);
        this.capabilityCache.set(capability, this.encryptionKey, frozenClaims);
        return frozenClaims;
      },
    });
  }
}
