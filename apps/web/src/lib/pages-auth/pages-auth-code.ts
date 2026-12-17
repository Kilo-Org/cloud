import 'server-only';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';

/**
 * How long a sign-in code is good for. It only has to survive one redirect to
 * Pages and Pages' call back here.
 */
const CODE_TTL_SECONDS = 60;

/**
 * Marks a signed token as a Pages sign-in code. Every signed token in this app
 * shares one key, so the marker is what stops a token minted for another
 * purpose from being accepted here.
 */
const CODE_PURPOSE = 'pages-auth';

/**
 * The `state` a Pages deployment sends: an unguessable value it keeps with the
 * browser that started the sign-in. The shape is checked so it is safe to echo
 * in a redirect.
 */
export const PAGES_AUTH_STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * Pages' binding of a sign-in code to the browser that started it: base64url(SHA-256(verifier)),
 * the `challenge` its scoped callback sends.
 */
export const PAGES_AUTH_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * What a code stands for: this person, signing in to the deployment this
 * `audience` names, in the sign-in this `state` names.
 */
export type PagesAuthGrant = {
  userId: string;
  audience: string;
  state: string;
  /** base64url(SHA-256(verifier)) the exchange must see, when the deployment sent one. */
  challenge?: string;
  /** WorkOS organization a UTS browser session verified, when it signed in through SSO. */
  ssoWorkosOrganizationId?: string;
  /** Kilo source organization a legacy NextAuth session signed through, when it did so. */
  ssoSourceOrganizationId?: string;
};

function isValidOptionalSsoOrganizationId(value: unknown): value is string | undefined {
  return (
    value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 255)
  );
}

function parsePagesAuthGrant(payload: Record<string, unknown>): PagesAuthGrant | null {
  if (payload.purpose !== CODE_PURPOSE) return null;
  if (typeof payload.userId !== 'string' || payload.userId.length === 0) return null;
  if (typeof payload.audience !== 'string' || payload.audience.length === 0) return null;
  if (typeof payload.state !== 'string' || !PAGES_AUTH_STATE_PATTERN.test(payload.state)) {
    return null;
  }
  if (
    payload.challenge !== undefined &&
    (typeof payload.challenge !== 'string' || !PAGES_AUTH_CHALLENGE_PATTERN.test(payload.challenge))
  ) {
    return null;
  }
  if (
    !isValidOptionalSsoOrganizationId(payload.ssoWorkosOrganizationId) ||
    !isValidOptionalSsoOrganizationId(payload.ssoSourceOrganizationId)
  ) {
    return null;
  }
  return {
    userId: payload.userId,
    audience: payload.audience,
    state: payload.state,
    ...(payload.challenge === undefined ? {} : { challenge: payload.challenge }),
    ...(payload.ssoWorkosOrganizationId === undefined
      ? {}
      : { ssoWorkosOrganizationId: payload.ssoWorkosOrganizationId }),
    ...(payload.ssoSourceOrganizationId === undefined
      ? {}
      : { ssoSourceOrganizationId: payload.ssoSourceOrganizationId }),
  };
}

/**
 * A code Pages can trade for the person who signed in.
 *
 * A code is not stored, so it is not single use. It is bound instead: it is
 * good for a minute, only for the deployment and the `state` it was minted
 * for, and only when presented by that deployment. So nobody but Pages can
 * trade a code, and Pages trades it only for the sign-in it names.
 *
 * The rest is Pages' side of the contract: a `state` is good for one callback,
 * and a session follows only in the browser that started it. A callback that
 * reaches another browser ends that sign-in, so the code it carried can't be
 * taken back to the browser that started.
 */
export async function createPagesAuthCode(grant: PagesAuthGrant): Promise<string> {
  return await createSignedToken({ purpose: CODE_PURPOSE, ...grant });
}

/**
 * The grant a code stands for, or null when it is missing, forged, stale or not
 * a Pages code.
 */
export async function verifyPagesAuthCode(code: string | null): Promise<PagesAuthGrant | null> {
  return await verifySignedToken(code, {
    ttlSeconds: CODE_TTL_SECONDS,
    parse: parsePagesAuthGrant,
  });
}
