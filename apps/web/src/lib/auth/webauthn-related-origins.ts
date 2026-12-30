import { PRODUCTION_APP_URL, UTS_ENDPOINTS } from '@kilocode/uts-contracts';

/**
 * The WebAuthn related-origins document that `/.well-known/webauthn` serves (design 5.14, Q37).
 *
 * Passkeys bind to the app host: `passkey.ts` takes the relying-party id from `NEXTAUTH_URL`,
 * which is `APP_URL`. The production UTS sign-in pages run on their own origin with that same
 * relying-party id (`WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGINS` in `services/uts/wrangler.jsonc`). A
 * browser lets those pages use the app host's passkeys only when this document, fetched from the
 * app host, lists the UTS origin. Staging UTS uses its own relying party and needs no list.
 *
 * Only the production deployment on the production app host serves the document. The entry is
 * fixed here and checked against the deployment's own configuration, never taken from the
 * request: the request host can only refuse. Staging, a preview, a development server, a
 * deployment URL or any other host gets no document. Callers gate on the deployment's Vercel
 * environment before calling this helper.
 */
export type RelatedOriginsInput = {
  /** `APP_URL`: the configured app origin, which names the passkey relying party. */
  appUrl: string;
  /** The request's `Host` header. */
  requestHost: string | null;
};

export type RelatedOriginsDocument = { origins: [string] };

export function webAuthnRelatedOrigins({
  appUrl,
  requestHost,
}: RelatedOriginsInput): RelatedOriginsDocument | null {
  if (appUrl !== PRODUCTION_APP_URL || requestHost !== new URL(PRODUCTION_APP_URL).host)
    return null;
  return { origins: [UTS_ENDPOINTS.production.issuer] };
}
