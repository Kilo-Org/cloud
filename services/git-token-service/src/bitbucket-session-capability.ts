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
import { BitbucketWorkspaceSlugSchema } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';

// Bitbucket session capabilities are always container-bound (there is no legacy
// unbound form to carry forward), so a single versioned, prefixed format is
// enough. The opaque capability replaces the raw workspace access token inside
// the sandbox; the outbound interceptor redeems it for the real credential.
const BITBUCKET_CAPABILITY_PREFIX = CURRENT_CAPABILITY_PREFIX.bitbucket;
const CAPABILITY_PURPOSE = 'bitbucket_scm_session';
const MAX_BITBUCKET_SCM_SESSION_CAPABILITY_LIFETIME_MS = 4 * 60 * 60 * 1000;

const WorkspaceSlugSchema = BitbucketWorkspaceSlugSchema;
const RepositoryFullNameSchema = z
  .string()
  .min(3)
  .max(511)
  .refine(name => /^[^/\s]+\/[^/\s]+$/.test(name));
const TokenDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const BitbucketReviewScopeSchema = z
  .object({
    pullRequestId: z.number().int().positive().safe().optional(),
  })
  .strict();
export type BitbucketReviewScope = z.infer<typeof BitbucketReviewScopeSchema>;

const BitbucketSessionCapabilityClaimsSchema = z
  .object({
    purpose: z.literal(CAPABILITY_PURPOSE),
    version: z.literal(1),
    userId: z.string().min(1),
    orgId: z.uuid(),
    integrationId: z.uuid(),
    workspaceUuid: z.uuid(),
    workspaceSlug: WorkspaceSlugSchema,
    repositoryUuid: z.uuid(),
    repositoryFullName: RepositoryFullNameSchema,
    tokenDigest: TokenDigestSchema,
    oauthCredentialId: z.string().min(1).optional(),
    reviewScope: BitbucketReviewScopeSchema.optional(),
    outboundContainerId: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict()
  .refine(claims => claims.expiresAt > claims.issuedAt)
  .refine(
    claims => claims.expiresAt - claims.issuedAt <= MAX_BITBUCKET_SCM_SESSION_CAPABILITY_LIFETIME_MS
  );

export type BitbucketSessionCapabilityClaims = z.infer<
  typeof BitbucketSessionCapabilityClaimsSchema
>;
export type BitbucketSessionCapabilitySubject = Omit<
  BitbucketSessionCapabilityClaims,
  'purpose' | 'version' | 'issuedAt' | 'expiresAt'
>;

export type BitbucketSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';

export class BitbucketSessionCapabilityError extends Error {
  constructor(readonly reason: BitbucketSessionCapabilityFailureReason) {
    super(reason);
    this.name = 'BitbucketSessionCapabilityError';
  }
}

export function isBitbucketSessionCapability(value: string): boolean {
  return value.startsWith(BITBUCKET_CAPABILITY_PREFIX);
}

export type BitbucketSessionCapabilityCacheLookup =
  SessionCapabilityCacheLookup<BitbucketSessionCapabilityClaims>;

export type BitbucketSessionCapabilityCache =
  SessionCapabilityCache<BitbucketSessionCapabilityClaims>;

export type BitbucketSessionCapabilityCacheOptions = SessionCapabilityCacheOptions;

export function createBitbucketSessionCapabilityCache(
  options: BitbucketSessionCapabilityCacheOptions = {}
): BitbucketSessionCapabilityCache {
  return createSessionCapabilityCache<BitbucketSessionCapabilityClaims>(options);
}

const defaultBitbucketSessionCapabilityCache = createBitbucketSessionCapabilityCache();

export function invalidateBitbucketSessionCapability(capability: string): void {
  defaultBitbucketSessionCapabilityCache.invalidate(capability);
}

export function clearBitbucketSessionCapabilityCache(): void {
  defaultBitbucketSessionCapabilityCache.clear();
}

export class BitbucketSessionCapabilityCodec {
  constructor(
    private readonly encryptionKey: string,
    private readonly capabilityCache: BitbucketSessionCapabilityCache = defaultBitbucketSessionCapabilityCache
  ) {}

  issue(subject: BitbucketSessionCapabilitySubject): string {
    const issuedAt = Date.now();
    return encodeCapabilityEnvelope({
      prefix: BITBUCKET_CAPABILITY_PREFIX,
      claims: {
        purpose: CAPABILITY_PURPOSE,
        version: 1,
        ...subject,
        issuedAt,
        expiresAt: issuedAt + MAX_BITBUCKET_SCM_SESSION_CAPABILITY_LIFETIME_MS,
      },
      claimsSchema: BitbucketSessionCapabilityClaimsSchema,
      createError: reason => new BitbucketSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
    });
  }

  decode(capability: string): BitbucketSessionCapabilityClaims {
    return decodeCapabilityEnvelope({
      capability,
      prefix: BITBUCKET_CAPABILITY_PREFIX,
      claimsSchema: BitbucketSessionCapabilityClaimsSchema,
      createError: reason => new BitbucketSessionCapabilityError(reason),
      encryptionKey: this.encryptionKey,
      beforeDecrypt: () => {
        const cached = this.capabilityCache.get(capability, this.encryptionKey);
        if (cached.state === 'hit') return cached.claims;
        if (cached.state === 'expired') {
          throw new BitbucketSessionCapabilityError('expired_capability');
        }
        return undefined;
      },
      onDecoded: claims => {
        const frozenClaims = deepFreeze(claims);
        this.capabilityCache.set(capability, this.encryptionKey, frozenClaims);
        return frozenClaims;
      },
    });
  }
}
