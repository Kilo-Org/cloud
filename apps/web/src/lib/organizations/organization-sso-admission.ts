import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  resolveEffectiveOrganizationSsoPolicies,
  resolveEffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { resolveCachedOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';

export const ORGANIZATION_SSO_UNAVAILABLE_MESSAGE = 'Organization SSO policy is unavailable';

const refusal = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: { 'cache-control': 'no-store' } });

/** Credential fields that carry verified SSO provenance. */
export type OrganizationSsoProofContext = {
  userBearerFamily?: 'uts';
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
  signedOrganizationId?: string;
  utsSignedOrganizationId?: string;
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
};

/** Auth provenance fields available to browser-session routes. */
export type BrowserSessionSsoAuth = {
  userBearerFamily?: 'uts';
  webSessionId?: string;
  browserSessionFamily?: string;
  ssoSourceOrganizationId?: string;
  browserSessionSsoOrganization?: string;
};

/**
 * Browser-session SSO proof derived from verified auth provenance. A UTS bearer
 * never borrows browser-session proof, and credentials without any browser-session
 * provenance (legacy bearers) fail closed.
 */
export function browserSsoProofFromAuth(auth: BrowserSessionSsoAuth): SsoProof {
  if (auth.userBearerFamily === 'uts') return NO_SSO_PROOF;
  const isBrowserSession =
    auth.webSessionId !== undefined ||
    auth.browserSessionFamily !== undefined ||
    auth.ssoSourceOrganizationId !== undefined ||
    auth.browserSessionSsoOrganization !== undefined;
  if (!isBrowserSession) return NO_SSO_PROOF;
  return browserSsoProof({
    kiloSourceOrganizationId: auth.ssoSourceOrganizationId,
    workosOrganizationId: auth.browserSessionSsoOrganization,
  });
}

/** Sign-in facts needed to identify a legacy human API credential. */
export type LegacyHumanBearerContext = {
  user: { is_bot: boolean };
  credential?: string;
  userBearerFamily?: 'uts';
  browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string };
  botId?: string;
  cloudAgentAuthority?: unknown;
  cloudAgentRuntimeProxied?: boolean;
  internalApiUse?: boolean;
};

/**
 * Whether the request authenticated with a legacy human Kilo API credential. Such credentials
 * carry neither browser-session SSO provenance nor a UTS grant, so organization admission
 * skips their live SSO policy unless the route enforces it explicitly. Only verified
 * provenance — a bot account or credential, a scoped authority, a runtime-proxied Cloud Agent
 * bearer, an internal service assertion — stays exempt; a derived `delegated_workload` kind can
 * come from a user-mintable token source and remains subject to the live policy.
 */
export function isLegacyHumanBearerCredential(ctx: LegacyHumanBearerContext): boolean {
  if (ctx.credential === 'session' || ctx.credential === 'uts_session') return false;
  return (
    ctx.browserSso === undefined &&
    ctx.userBearerFamily !== 'uts' &&
    ctx.credential !== 'service_assertion' &&
    !ctx.user.is_bot &&
    ctx.botId === undefined &&
    ctx.cloudAgentAuthority === undefined &&
    ctx.cloudAgentRuntimeProxied !== true &&
    ctx.internalApiUse !== true
  );
}

/**
 * Applies the organization's live SSO policy to a legacy human API credential. Fails closed
 * when the policy cannot be read.
 */
export async function enforceLegacyHumanBearerOrganizationSso(
  organizationId: string
): Promise<void> {
  let policy: EffectiveOrganizationSsoPolicy;
  try {
    policy = await resolveCachedOrganizationSsoPolicy(organizationId);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
    });
  }
  if (!admitsSsoPolicy(policy, NO_SSO_PROOF)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This organization requires SSO sign-in',
    });
  }
}

/** The caller's verified SSO provenance, as the SSO policy admits it. */
export function ssoProofFromContext(ctx: OrganizationSsoProofContext): SsoProof {
  if (ctx.userBearerFamily === 'uts') {
    // A UTS bearer never borrows browser-session proof; only an interactive UTS
    // bearer carries SSO provenance, and its absence is no proof at all.
    if (ctx.utsInteractiveSso === undefined) return NO_SSO_PROOF;
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
}

export async function resolveEffectiveOrganizationSsoPoliciesOrThrow(
  organizationIds: readonly string[]
): Promise<Map<string, EffectiveOrganizationSsoPolicy>> {
  const canonicalIds = [...new Set(organizationIds.map(id => id.toLowerCase()))];
  if (canonicalIds.length === 0) return new Map<string, EffectiveOrganizationSsoPolicy>();
  try {
    return await resolveEffectiveOrganizationSsoPolicies(canonicalIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: ORGANIZATION_SSO_UNAVAILABLE_MESSAGE,
    });
  }
}

/**
 * The subset of `organizationIds` whose effective SSO policy admits the
 * caller's verified SSO provenance. Returns IDs in the caller's original casing;
 * fails closed when policy lookup fails.
 */
export async function filterOrganizationIdsBySso(
  ctx: OrganizationSsoProofContext,
  organizationIds: readonly string[]
): Promise<string[]> {
  if (organizationIds.length === 0) return [];
  const policies = await resolveEffectiveOrganizationSsoPoliciesOrThrow(organizationIds);
  const proof = ssoProofFromContext(ctx);
  return organizationIds.filter(organizationId => {
    const policy = policies.get(organizationId.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}

export async function enforceOrganizationSsoPolicy(args: {
  organizationId: string;
  proof: SsoProof;
  deniedError: string;
  onPolicyError?: (error: unknown) => void;
  /** Override policy resolution; the default reads the live primary policy. */
  resolvePolicy?: (organizationId: string) => Promise<EffectiveOrganizationSsoPolicy>;
}): Promise<NextResponse<{ error: string }> | null> {
  let policy: EffectiveOrganizationSsoPolicy;
  try {
    const resolvePolicy = args.resolvePolicy ?? resolveEffectiveOrganizationSsoPolicy;
    policy = await resolvePolicy(args.organizationId.toLowerCase());
  } catch (error) {
    args.onPolicyError?.(error);
    return refusal(ORGANIZATION_SSO_UNAVAILABLE_MESSAGE, 503);
  }
  return admitsSsoPolicy(policy, args.proof) ? null : refusal(args.deniedError, 403);
}
