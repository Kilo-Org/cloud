import 'server-only';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import type { OrganizationSsoProofContext } from '@/lib/organizations/organization-sso-admission';

/**
 * How long a proof is good for: the length of a Pages session, which starts at
 * the exchange that hands the proof out. OAuth refreshes on the Pages side
 * renew nothing here, so search stops this long after the person last signed
 * in.
 */
const PROOF_TTL_SECONDS = 8 * 60 * 60;

/**
 * Every signed token in this app shares one key, so the marker is what stops a
 * sign-in code, or a token minted for any other purpose, from passing as a
 * proof.
 */
const PROOF_PURPOSE = 'pages-member-search';

export type PagesMemberSearchBrowserSso = {
  ssoOrganizationId?: string;
  workosOrganizationId?: string;
  /**
   * The interactive credential's `amr`, carried as an SSO fallback when a UTS
   * access token predates the `sso_org` claim.
   */
  amr?: readonly string[];
};

/**
 * The SSO context carried by a Pages member-search proof, in the space
 * `ssoProofFromContext` and `assertOrganizationSso` read.
 */
export function pagesMemberSearchSsoContext(
  browserSso: PagesMemberSearchBrowserSso
): OrganizationSsoProofContext {
  if (browserSso.amr === undefined) return { browserSso };
  return {
    userBearerFamily: 'uts',
    utsInteractiveSso: {
      amr: browserSso.amr,
      ...(browserSso.workosOrganizationId === undefined
        ? {}
        : { ssoOrganizationId: browserSso.workosOrganizationId }),
    },
  };
}

export type PagesMemberSearchProof = {
  userId: string;
  audience: string;
  browserSso?: PagesMemberSearchBrowserSso;
};

export type VerifiedPagesMemberSearchProof = {
  userId: string;
  audience: string;
  browserSso: PagesMemberSearchBrowserSso;
};

function parseBrowserSso(value: unknown): PagesMemberSearchBrowserSso | null {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const field of ['ssoOrganizationId', 'workosOrganizationId'] as const) {
    const fieldValue = record[field];
    if (fieldValue !== undefined && (typeof fieldValue !== 'string' || fieldValue.length === 0)) {
      return null;
    }
  }
  const amr = record.amr;
  if (
    amr !== undefined &&
    (!Array.isArray(amr) ||
      amr.length === 0 ||
      !amr.every(method => typeof method === 'string' && method.length > 0))
  ) {
    return null;
  }
  return {
    ...(record.ssoOrganizationId === undefined
      ? {}
      : { ssoOrganizationId: record.ssoOrganizationId as string }),
    ...(record.workosOrganizationId === undefined
      ? {}
      : { workosOrganizationId: record.workosOrganizationId as string }),
    ...(amr === undefined ? {} : { amr: amr as string[] }),
  };
}

function parseProof(payload: Record<string, unknown>): VerifiedPagesMemberSearchProof | null {
  if (payload.purpose !== PROOF_PURPOSE) return null;
  if (typeof payload.userId !== 'string' || payload.userId.length === 0) return null;
  if (typeof payload.audience !== 'string' || payload.audience.length === 0) return null;
  const browserSso = parseBrowserSso(payload.browserSso);
  if (browserSso === null) return null;
  return { userId: payload.userId, audience: payload.audience, browserSso };
}

/**
 * A proof that `userId` signed in to the Pages deployment `audience` names.
 * Pages keeps it with the session and sends it with each member search, so the
 * deployment secret alone can't search on anyone's behalf.
 *
 * It vouches for identity only. Membership is checked live on every search.
 */
export async function createPagesMemberSearchProof(proof: PagesMemberSearchProof): Promise<string> {
  return await createSignedToken({
    purpose: PROOF_PURPOSE,
    userId: proof.userId,
    audience: proof.audience,
    browserSso: proof.browserSso ?? {},
  });
}

/**
 * The verified proof for `userId` on the deployment `audience` names, with any
 * SSO provenance it carries, or null when it is forged, stale, or minted for
 * someone else. Proofs minted before provenance existed answer with
 * `browserSso: {}`.
 */
export async function verifyPagesMemberSearchProof(
  proof: string,
  { userId, audience }: Pick<PagesMemberSearchProof, 'userId' | 'audience'>
): Promise<VerifiedPagesMemberSearchProof | null> {
  const verified = await verifySignedToken(proof, {
    ttlSeconds: PROOF_TTL_SECONDS,
    parse: parseProof,
  });
  if (verified === null || verified.userId !== userId || verified.audience !== audience) {
    return null;
  }
  return verified;
}

/**
 * Whether `proof` was minted for `userId` on the deployment `audience` names
 * and is still fresh.
 */
export async function isPagesMemberSearchProofFor(
  proof: string,
  subject: Pick<PagesMemberSearchProof, 'userId' | 'audience'>
): Promise<boolean> {
  return (await verifyPagesMemberSearchProof(proof, subject)) !== null;
}
