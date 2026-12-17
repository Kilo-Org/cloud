import 'server-only';
import { z } from 'zod';
import {
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  patSsoProof,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';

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

const SsoProofSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('browser'),
    kiloSourceOrganizationId: z.string().min(1).optional(),
    workosOrganizationId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('interactive'),
    amr: z.array(z.string().min(1)).optional(),
    tokenOrganizationId: z.string().min(1).nullable().optional(),
    workosOrganizationId: z.string().min(1).optional(),
  }),
  z.strictObject({
    kind: z.literal('pat'),
    tokenOrganizationId: z.string().min(1).nullable(),
    workosOrganizationId: z.string().min(1).optional(),
  }),
]);

function parseSsoProof(value: unknown): SsoProof | null {
  const parsed = SsoProofSchema.safeParse(value);
  if (!parsed.success) return null;
  const proof = parsed.data;
  switch (proof.kind) {
    case 'none':
      return NO_SSO_PROOF;
    case 'browser':
      return browserSsoProof({
        ...(proof.kiloSourceOrganizationId === undefined
          ? {}
          : { kiloSourceOrganizationId: proof.kiloSourceOrganizationId }),
        ...(proof.workosOrganizationId === undefined
          ? {}
          : { workosOrganizationId: proof.workosOrganizationId }),
      });
    case 'interactive':
      return interactiveSsoProof({
        amr: proof.amr,
        ...(proof.tokenOrganizationId === undefined
          ? {}
          : { tokenOrganizationId: proof.tokenOrganizationId }),
        ...(proof.workosOrganizationId === undefined
          ? {}
          : { workosOrganizationId: proof.workosOrganizationId }),
      });
    case 'pat':
      return patSsoProof({
        tokenOrganizationId: proof.tokenOrganizationId,
        ...(proof.workosOrganizationId === undefined
          ? {}
          : { workosOrganizationId: proof.workosOrganizationId }),
      });
  }
}

export type PagesMemberSearchProof = {
  userId: string;
  audience: string;
  ssoProof: SsoProof;
};

function parseProof(payload: Record<string, unknown>): PagesMemberSearchProof | null {
  if (payload.purpose !== PROOF_PURPOSE) return null;
  if (typeof payload.userId !== 'string' || payload.userId.length === 0) return null;
  if (typeof payload.audience !== 'string' || payload.audience.length === 0) return null;
  const ssoProof = payload.ssoProof === undefined ? NO_SSO_PROOF : parseSsoProof(payload.ssoProof);
  if (ssoProof === null) return null;
  return { userId: payload.userId, audience: payload.audience, ssoProof };
}

/**
 * A proof that `userId` signed in to the Pages deployment `audience` names,
 * carrying the verified SSO provenance the exchange accepted for that sign-in.
 * Pages keeps it with the session and sends it with each member search, so the
 * deployment secret alone can't search on anyone's behalf.
 *
 * It vouches for identity and SSO provenance only. Membership and the target
 * organization's live SSO policy are checked on every search.
 */
export async function createPagesMemberSearchProof(proof: {
  userId: string;
  audience: string;
  ssoProof?: SsoProof;
}): Promise<string> {
  return await createSignedToken({
    purpose: PROOF_PURPOSE,
    userId: proof.userId,
    audience: proof.audience,
    ssoProof: proof.ssoProof ?? NO_SSO_PROOF,
  });
}

/**
 * The verified proof for `userId` on the deployment `audience` names, including
 * its SSO provenance, or null when it is missing, forged, stale, or minted for
 * another person or deployment. A pre-deploy proof without SSO fields parses
 * with no SSO provenance.
 */
export async function verifyPagesMemberSearchProof(
  proof: string,
  { userId, audience }: { userId: string; audience: string }
): Promise<PagesMemberSearchProof | null> {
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
  { userId, audience }: { userId: string; audience: string }
): Promise<boolean> {
  return (await verifyPagesMemberSearchProof(proof, { userId, audience })) !== null;
}
