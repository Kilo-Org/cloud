import type { WorkspaceRepositoryScope } from '@kilocode/worker-utils/workspace-repository-access';
import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  CURRENT_CAPABILITY_PREFIX,
  GITHUB_TASK_CAPABILITY_PREFIX,
  GITHUB_WORKSPACE_CAPABILITY_PREFIX,
} from '@kilocode/worker-utils/scm-capability-contract';
import {
  githubTaskGrantSchema,
  type GitHubTaskGrant,
} from '@kilocode/worker-utils/github-task-grant';

const BOUND_CAPABILITY_PREFIX = CURRENT_CAPABILITY_PREFIX.github;
const TASK_CAPABILITY_PREFIX = GITHUB_TASK_CAPABILITY_PREFIX;
const CAPABILITY_PURPOSE = 'github_scm_session';
const MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS = 4 * 60 * 60 * 1000;

const GitHubPathPartSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9_.-]+$/)
  .refine(value => value === value.toLowerCase());

const GitAuthorSchema = z
  .object({
    name: z.string().min(1),
    email: z.string().min(1),
  })
  .strict();
const GitHubSessionIdentitySchema = z
  .object({
    installationId: z.string().min(1),
    accountLogin: z.string().min(1),
    appType: z.enum(['standard', 'lite']),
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
  outboundContainerId: z.string().min(1),
  permissionScope: z.literal('repository').optional(),
}).strict();
const GitHubTaskSessionCapabilityClaimsSchema = GitHubSessionCapabilityClaimsBaseSchema.extend({
  version: z.literal(3),
  outboundContainerId: z.string().min(1),
  taskGrant: githubTaskGrantSchema,
}).strict();
const GitHubWorkspaceSessionCapabilityClaimsSchema = z
  .object({
    purpose: z.literal(CAPABILITY_PURPOSE),
    version: z.literal(4),
    userId: z.string().min(1),
    orgId: z.string().uuid().optional(),
    sandboxId: z.string().min(1).max(256),
    scopeId: z.string().min(1).max(256),
    outboundContainerId: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
const GitHubSessionCapabilityClaimsSchema = z
  .discriminatedUnion('version', [
    GitHubBoundSessionCapabilityClaimsSchema,
    GitHubTaskSessionCapabilityClaimsSchema,
    GitHubWorkspaceSessionCapabilityClaimsSchema,
  ])
  .refine(
    claims =>
      claims.version !== 2 ||
      claims.permissionScope === undefined ||
      claims.source === 'installation'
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
export type GitHubSessionCapabilitySubject = {
  userId: string;
  outboundContainerId: string;
  permissionScope?: 'repository';
  taskGrant?: GitHubTaskGrant;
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

export function hasCanonicalEncryptedValueFormat(encrypted: string): boolean {
  const parts = encrypted.split(':');
  if (parts.length !== 3) return false;
  const [iv, authTag, ciphertext] = parts;
  if (!iv || !authTag || !ciphertext) return false;
  return [
    [iv, 16],
    [authTag, 16],
    [ciphertext, null],
  ].every(([encoded, expectedLength]) => {
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return false;
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.toString('base64') !== encoded) return false;
    return expectedLength === null || decoded.length === expectedLength;
  });
}

export function normalizeGitHubRepository(
  githubRepo: string
): { owner: string; repo: string } | null {
  const parts = githubRepo.split('/');
  if (parts.length !== 2) return null;
  const owner = parts[0]?.trim().toLowerCase();
  const repo = parts[1]?.trim().toLowerCase();
  const parsed = z.object({ owner: GitHubPathPartSchema, repo: GitHubPathPartSchema }).safeParse({
    owner,
    repo,
  });
  return parsed.success ? parsed.data : null;
}

export class GitHubSessionCapabilityCodec {
  constructor(private readonly encryptionKey: string) {}

  issueWorkspace(subject: WorkspaceRepositoryScope): string {
    const issuedAt = Date.now();
    const claims = GitHubWorkspaceSessionCapabilityClaimsSchema.parse({
      purpose: CAPABILITY_PURPOSE,
      version: 4,
      ...subject,
      issuedAt,
      expiresAt: issuedAt + MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
    });
    return `${GITHUB_WORKSPACE_CAPABILITY_PREFIX}${encryptWithSymmetricKey(JSON.stringify(claims), this.encryptionKey)}`;
  }

  issue(subject: GitHubSessionCapabilitySubject): string {
    if (subject.outboundContainerId.length === 0) {
      throw new GitHubSessionCapabilityError('capability_configuration_error');
    }
    const issuedAt = Date.now();
    const { taskGrant, ...boundSubject } = subject;
    const version = taskGrant ? 3 : 2;
    const parsed = GitHubSessionCapabilityClaimsSchema.safeParse({
      purpose: CAPABILITY_PURPOSE,
      version,
      ...boundSubject,
      ...(taskGrant ? { taskGrant } : {}),
      issuedAt,
      expiresAt: issuedAt + MAX_GITHUB_SCM_SESSION_CAPABILITY_LIFETIME_MS,
    });
    if (!parsed.success) throw new GitHubSessionCapabilityError('invalid_capability');

    try {
      const prefix = version === 3 ? TASK_CAPABILITY_PREFIX : BOUND_CAPABILITY_PREFIX;
      return `${prefix}${encryptWithSymmetricKey(JSON.stringify(parsed.data), this.encryptionKey)}`;
    } catch {
      throw new GitHubSessionCapabilityError('capability_configuration_error');
    }
  }

  decodePersistedIdentity(capability: string): GitHubSessionCapabilityClaims {
    const format = capability.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX)
      ? { prefix: GITHUB_WORKSPACE_CAPABILITY_PREFIX, version: 4 as const }
      : capability.startsWith(TASK_CAPABILITY_PREFIX)
        ? { prefix: TASK_CAPABILITY_PREFIX, version: 3 as const }
        : capability.startsWith(BOUND_CAPABILITY_PREFIX)
          ? { prefix: BOUND_CAPABILITY_PREFIX, version: 2 as const }
          : null;
    if (!format) throw new GitHubSessionCapabilityError('invalid_capability');

    const encrypted = capability.slice(format.prefix.length);
    if (!hasCanonicalEncryptedValueFormat(encrypted)) {
      throw new GitHubSessionCapabilityError('invalid_capability');
    }
    let serialized: string;
    try {
      serialized = decryptWithSymmetricKey(encrypted, this.encryptionKey);
    } catch {
      throw new GitHubSessionCapabilityError('invalid_capability');
    }

    let value: unknown;
    try {
      value = JSON.parse(serialized);
    } catch {
      throw new GitHubSessionCapabilityError('invalid_capability');
    }
    const parsed = GitHubSessionCapabilityClaimsSchema.safeParse(value);
    if (!parsed.success || parsed.data.version !== format.version) {
      throw new GitHubSessionCapabilityError('invalid_capability');
    }
    return parsed.data;
  }
  decode(capability: string): GitHubSessionCapabilityClaims {
    const claims = this.decodePersistedIdentity(capability);
    if (claims.expiresAt <= Date.now())
      throw new GitHubSessionCapabilityError('expired_capability');
    return claims;
  }
}
