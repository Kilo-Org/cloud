import 'server-only';

import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { createVerifier, httpJwksSource, type Verifier, type VerifyResult } from '@kilocode/verify';
import {
  internalCredentialAcceptance,
  type InternalCredentialAcceptance,
} from '@kilocode/worker-utils/internal-service-receiver';
import { stsAdditionalIssuersOfDeployment } from '../../sts-deployment';
import { waitUntil } from '@vercel/functions';

/**
 * The gateway routes whose STS deployment is production only (the Auto Routing Worker's policy
 * read, the Benchmark Worker's case inference). Each one keeps one verifier per instance, so its
 * key set serves every later request, and one RFC 9728 discovery document.
 *
 * A Vercel production deployment is pinned to `sts-only` whatever its acceptance switch says: the
 * caller has sent only its scoped token since the sender switch, so a stale, missing or invalid
 * value must not re-open the shared secret. Staging, previews, local development and tests keep the
 * configured value, so they still exercise the rollback.
 */
const AI_GATEWAY_ORIGIN = 'https://ai-gateway.kilo.ai';
const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

/** A bare JWS bearer: three base64url segments. A value with a comma is refused before this. */
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;

export type ProductionStsRoute = {
  /** The scope STS grants the calling Worker for this route. */
  readonly scope: string;
  /** The RFC 9728 `resource`: this route's URL on the gateway origin. */
  readonly resource: string;
  /** The discovery document the route's STS challenge names. */
  readonly metadataUrl: string;
  /** True only in a confirmed Vercel production deployment, which alone has a verifier. */
  isProduction(): boolean;
  /** Whether an `Authorization` value is a bare JWS bearer this route verifies. */
  isJwsBearer(authorization: string): boolean;
  /** The credential families the acceptance switch selects; null for an invalid value. */
  credentialAcceptance(): InternalCredentialAcceptance | null;
  /** The route's RFC 9728 metadata, or a 404 outside confirmed production. */
  metadata(): Response;
  /** Verifies a bearer against the route's production key set; null outside production. */
  verify(authorization: string | null): Promise<VerifyResult | null>;
};

export function productionStsRoute(config: {
  scopeContract: ServiceTokenRequest;
  /** The route's path on the gateway origin, which names its resource and metadata document. */
  path: string;
  /** The acceptance switch; its value is read only outside confirmed production. */
  acceptModeVariable: string;
}): ProductionStsRoute {
  const { audience, scope } = config.scopeContract;
  const issuer = STS_ISSUERS.production;
  const resource = `${AI_GATEWAY_ORIGIN}${config.path}`;
  const metadataUrl = `${AI_GATEWAY_ORIGIN}${PROTECTED_RESOURCE_PATH}${config.path}`;
  let verifier: Verifier<false> | undefined;
  const isProduction = () => process.env.VERCEL_ENV === 'production';
  return {
    scope,
    resource,
    metadataUrl,
    isProduction,
    isJwsBearer: authorization => JWS_BEARER.test(authorization),
    credentialAcceptance: () =>
      internalCredentialAcceptance(
        isProduction() ? 'sts-only' : process.env[config.acceptModeVariable]
      ),
    metadata() {
      if (!this.credentialAcceptance()?.sts || !isProduction()) {
        return new Response(null, { status: 404 });
      }
      return Response.json(
        {
          resource,
          authorization_servers: [issuer],
          bearer_methods_supported: ['header'],
          scopes_supported: [scope],
        },
        { headers: { 'cache-control': 'public, max-age=300' } }
      );
    },
    async verify(authorization) {
      if (!isProduction()) return null;
      if (verifier === undefined) {
        const additionalIssuers = stsAdditionalIssuersOfDeployment(
          process.env,
          'production',
          issuer
        );
        // A misconfigured secondary fails closed: production is pinned to `sts-only`, so no
        // verifier here means the caller refuses the request instead of using a shared secret.
        if (additionalIssuers === null) return null;
        verifier = createVerifier({
          audience,
          environment: 'production',
          sts: {
            issuer,
            ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
            jwks: httpJwksSource(issuer),
          },
          resourceMetadataUrl: metadataUrl,
        });
      }
      return await verifier.verify(authorization, { issuer: 'sts', scope }, { waitUntil });
    },
  };
}
