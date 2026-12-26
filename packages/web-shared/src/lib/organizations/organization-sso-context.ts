import { TRPCError } from '@trpc/server';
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
  type InteractiveOrganizationSsoContext,
} from './organization-sso-policy';

/**
 * Derives the credential's SSO proof from the one context every interactive
 * surface shares. A UTS bearer never borrows browser-session proof: only an
 * interactive UTS bearer carries SSO provenance, and its absence is no proof
 * at all.
 */
export function ssoProofFromContext(ctx: InteractiveOrganizationSsoContext): SsoProof {
  if (ctx.userBearerFamily === 'uts') {
    if (ctx.utsInteractiveSso === undefined) return NO_SSO_PROOF;
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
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

/**
 * The organization ids whose live effective SSO policy admits the credential's
 * verified provenance. Lookups use deduplicated lowercase ids; the returned
 * ids keep the caller's original casing and order. Fails closed when policy
 * resolution is unavailable, and excludes any organization omitted from the
 * policy map.
 */
export async function filterOrganizationIdsBySsoPolicy(
  ctx: InteractiveOrganizationSsoContext,
  organizationIds: readonly string[]
): Promise<string[]> {
  if (organizationIds.length === 0) return [];
  const canonicalIds = [...new Set(organizationIds.map(id => id.toLowerCase()))];
  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPolicies(canonicalIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  const proof = ssoProofFromContext(ctx);
  return organizationIds.filter(organizationId => {
    const policy = policies.get(organizationId.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}
