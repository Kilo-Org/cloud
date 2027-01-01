import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { DeviceSessionLookupError } from '@kilocode/worker-utils/device-session-auth';
import { extractBearerToken } from '@kilocode/worker-utils';
import { verifyKiloBearerAgainstCurrentPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { readVerifiedControlTokenSsoOrganizationId } from '@kilocode/worker-utils/kilo-token-policy';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import { getWorkerDb } from '@kilocode/db/client';
import { decodeJwt } from 'jose';

export type RuntimeAdmissionSource = 'user' | 'automation';

export const ORGANIZATION_MEMBERSHIP_CACHE_MAX = 256;
export const ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS = 30_000;

type OrganizationMembershipCacheEntry = {
  member: boolean;
  expiresAt: number;
};

const organizationMembershipCache = new Map<string, OrganizationMembershipCacheEntry>();

function organizationMembershipCacheKey(
  connectionString: string,
  userId: string,
  organizationId: string
): string {
  return `${connectionString}\0${userId}\0${organizationId}`;
}

function readCachedOrganizationMembership(key: string, now: number): boolean | undefined {
  const entry = organizationMembershipCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= now) {
    organizationMembershipCache.delete(key);
    return undefined;
  }
  organizationMembershipCache.delete(key);
  organizationMembershipCache.set(key, entry);
  return entry.member;
}

function writeCachedOrganizationMembership(key: string, member: boolean, now: number): void {
  organizationMembershipCache.delete(key);
  while (organizationMembershipCache.size >= ORGANIZATION_MEMBERSHIP_CACHE_MAX) {
    const oldest = organizationMembershipCache.keys().next().value;
    if (oldest === undefined) break;
    organizationMembershipCache.delete(oldest);
  }
  organizationMembershipCache.set(key, {
    member,
    expiresAt: now + ORGANIZATION_MEMBERSHIP_CACHE_TTL_MS,
  });
}

export function clearOrganizationMembershipCache(): void {
  organizationMembershipCache.clear();
}

type LegacyCredentialClaims = {
  tokenPurpose?: string;
  internalApiUse?: boolean;
  tokenSource?: string;
  runtimeAdmissionSource?: RuntimeAdmissionSource;
  ssoOrganizationId?: string;
};

function readRuntimeAdmissionSource(value: unknown): RuntimeAdmissionSource | undefined {
  if (typeof value !== 'object' || value === null || !('source' in value)) return undefined;
  const { source } = value as { source?: unknown };
  return source === 'user' || source === 'automation' ? source : undefined;
}

/**
 * The verified signature's claims that classify a credential's origin. The authorization
 * verifier projects only user, organization and authority fields, so the remaining markers are
 * read from the decoded signed token after verification.
 */
function readLegacyCredentialClaims(token: string): LegacyCredentialClaims {
  const claims = decodeJwt(token);
  const runtimeAdmissionSource = readRuntimeAdmissionSource(claims.runtimeAdmission);
  const ssoOrganizationId = readVerifiedControlTokenSsoOrganizationId(
    claims,
    CLOUD_AGENT_NEXT_AUDIENCE
  );
  return {
    ...(typeof claims.tokenPurpose === 'string' ? { tokenPurpose: claims.tokenPurpose } : {}),
    ...(typeof claims.internalApiUse === 'boolean'
      ? { internalApiUse: claims.internalApiUse }
      : {}),
    ...(typeof claims.tokenSource === 'string' ? { tokenSource: claims.tokenSource } : {}),
    ...(runtimeAdmissionSource === undefined ? {} : { runtimeAdmissionSource }),
    ...(ssoOrganizationId === undefined ? {} : { ssoOrganizationId }),
  };
}

export async function validateKiloToken(
  authHeader: string | null,
  params: {
    secret: string | null | undefined;
    connectionString: string;
    workerEnv?: string;
    allowCloudAgentAuthority?: boolean;
  }
): Promise<
  | {
      success: true;
      userId: string;
      token: string;
      botId?: string;
      organizationId?: string;
      cloudAgentAuthority?: CloudAgentAuthority;
      tokenPurpose?: string;
      internalApiUse?: boolean;
      tokenSource?: string;
      runtimeAdmissionSource?: RuntimeAdmissionSource;
      ssoOrganizationId?: string;
    }
  | { success: false; error: string; unavailable?: true }
> {
  const { secret, connectionString, workerEnv } = params;
  if (!secret) {
    return { success: false, error: 'NEXTAUTH_SECRET is not configured on the worker' };
  }

  const token = extractBearerToken(authHeader);
  if (!token) {
    return { success: false, error: 'Missing or malformed Authorization header' };
  }

  let preLookupRefusal: 'cloud_agent_authority' | 'malformed_organization_id' | undefined;
  let auth;
  try {
    auth = await verifyKiloBearerAgainstCurrentPepper({
      token,
      nextAuthSecret: secret,
      connectionString,
      resourceAudience: { audience: CLOUD_AGENT_NEXT_AUDIENCE, mode: 'allow-legacy' },
      ...(workerEnv ? { workerEnv } : {}),
      onRefusal: reason => {
        if (reason === 'device_session_revoked')
          console.warn(
            JSON.stringify({ event: reason, receiver: 'cloud-agent-next', stage: 'legacy_auth' })
          );
      },
      allowVerifiedPayload: payload => {
        if (payload.cloudAgentAuthority !== undefined && !params.allowCloudAgentAuthority) {
          preLookupRefusal = 'cloud_agent_authority';
          return false;
        }
        if (
          payload.organizationId !== undefined &&
          !canonicalOrganizationIdSchema.safeParse(payload.organizationId).success
        ) {
          preLookupRefusal = 'malformed_organization_id';
          return false;
        }
        return true;
      },
    });
  } catch (error) {
    if (!(error instanceof DeviceSessionLookupError)) throw error;
    console.error(
      JSON.stringify({
        event: 'device_session_check_failed',
        receiver: 'cloud-agent-next',
        stage: 'legacy_auth',
      })
    );
    return {
      success: false,
      unavailable: true,
      error: 'Authentication is temporarily unavailable',
    };
  }

  if (!auth) {
    if (preLookupRefusal === 'cloud_agent_authority') {
      return { success: false, error: 'Cloud Agent authority only permits internal preparation' };
    }
    return { success: false, error: 'Invalid or expired token' };
  }

  const cloudAgentAuthority = auth.cloudAgentAuthority;
  if (cloudAgentAuthority && !params.allowCloudAgentAuthority) {
    return { success: false, error: 'Cloud Agent authority only permits internal preparation' };
  }
  let organizationId: string | undefined;
  if (auth.organizationId !== undefined) {
    organizationId = auth.organizationId.toLowerCase();
    const cacheKey = organizationMembershipCacheKey(connectionString, auth.userId, organizationId);
    const now = Date.now();
    let member = readCachedOrganizationMembership(cacheKey, now);
    if (member === undefined) {
      try {
        const db = getWorkerDb(connectionString, {
          connectionTimeoutMillis: 2_000,
          query_timeout: 2_000,
        });
        member = await hasEffectiveOrganizationAccess(db, {
          kiloUserId: auth.userId,
          organizationId,
        });
        writeCachedOrganizationMembership(cacheKey, member, Date.now());
      } catch {
        console.error(
          JSON.stringify({
            event: 'organization_membership_check_failed',
            receiver: 'cloud-agent-next',
            stage: 'legacy_auth',
          })
        );
        return {
          success: false,
          unavailable: true,
          error: 'Authentication is temporarily unavailable',
        };
      }
    }
    if (!member) {
      return { success: false, error: 'Invalid or expired token' };
    }
  }
  return {
    success: true,
    userId: auth.userId,
    token,
    botId: auth.botId,
    ...(organizationId === undefined ? {} : { organizationId }),
    ...(cloudAgentAuthority === undefined ? {} : { cloudAgentAuthority }),
    ...readLegacyCredentialClaims(token),
  };
}
