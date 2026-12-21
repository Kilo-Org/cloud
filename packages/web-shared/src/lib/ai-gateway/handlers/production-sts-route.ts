import 'server-only';

import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  createVerifier,
  httpJwksSource,
  type Verifier,
  type VerifyFailure,
  type VerifyResult,
} from '@kilocode/verify';
import { observeInternalAuth } from '@kilocode/worker-utils/internal-auth-observation';
import {
  internalCredentialAcceptance,
  type InternalCredentialAcceptance,
} from '@kilocode/worker-utils/internal-service-receiver';
import { waitUntil } from '@vercel/functions';

/**
 * The gateway routes whose STS deployment is production only (the Auto Routing Worker's policy
 * read, the Benchmark Worker's case inference). Each one keeps one verifier per instance, so its
 * key set serves every later request, and one RFC 9728 discovery document.
 *
 * Vercel production accepts only scoped STS tokens. Other environments retain legacy admission.
 */
const AI_GATEWAY_ORIGIN = 'https://ai-gateway.kilo.ai';
const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

/** A bare JWS bearer: three base64url segments. A value with a comma is refused before this. */
const JWS_BEARER = /^Bearer +[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+ *$/i;

/** Shared refusal; each route renders it in its own response shape. */
export type InternalAuthFailure =
  | { reason: 'misconfigured' | 'no_credentials' | 'mixed' | 'unavailable' | 'workload' }
  | { reason: 'refused'; result: VerifyFailure };

export type InternalAuthPolicy<T> = {
  /** The exact STS workload this route accepts. */
  workload: string;
  /** The route's legacy shared-secret check; the shared flow never reads the secret itself. */
  legacy(authorization: string | null, mode: InternalCredentialAcceptance): Promise<T | Response>;
  /** The route's refusal response for a failure the shared flow detects. */
  refuse(failure: InternalAuthFailure): Response | Promise<Response>;
  /** The route's post-verification acceptance check; STS acceptance is observed only if it admits. */
  accept(workload: string): T | Response | Promise<T | Response>;
};

export type ProductionStsRoute = {
  /** The scope STS grants the calling Worker for this route. */
  readonly scope: string;
  /** The RFC 9728 `resource`: this route's URL on the gateway origin. */
  readonly resource: string;
  /** The discovery document the route's STS challenge names. */
  readonly metadataUrl: string;
  /** The route's RFC 9728 metadata, or a 404 outside confirmed production. */
  metadata(): Response;
  /** Verifies a bearer against the route's production key set; null outside production. */
  verify(authorization: string | null): Promise<VerifyResult | null>;
  /** Selects the credential family, verifies STS, enforces the workload, and observes acceptance. */
  authenticate<T>(request: Request, policy: InternalAuthPolicy<T>): Promise<T | Response>;
};

export function productionStsRoute(config: {
  scopeContract: ServiceTokenRequest;
  /** The route's path on the gateway origin, which names its resource and metadata document. */
  path: string;
  /** The observation label written when the route accepts an STS caller. */
  observationLabel: string;
}): ProductionStsRoute {
  const { audience, scope } = config.scopeContract;
  const issuer = STS_ISSUERS.production;
  const resource = `${AI_GATEWAY_ORIGIN}${config.path}`;
  const metadataUrl = `${AI_GATEWAY_ORIGIN}${PROTECTED_RESOURCE_PATH}${config.path}`;
  let verifier: Verifier<false> | undefined;
  const isProduction = () => process.env.VERCEL_ENV === 'production';
  const acceptance = () =>
    internalCredentialAcceptance(isProduction() ? 'sts-only' : 'legacy-only');
  return {
    scope,
    resource,
    metadataUrl,
    metadata() {
      if (!acceptance()?.sts || !isProduction()) return new Response(null, { status: 404 });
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
    async authenticate<T>(request: Request, policy: InternalAuthPolicy<T>): Promise<T | Response> {
      const mode = acceptance();
      if (mode === null) return policy.refuse({ reason: 'misconfigured' });
      if (!mode.legacy && !mode.sts) return policy.refuse({ reason: 'no_credentials' });
      const authorization = request.headers.get('authorization');
      if (mode.sts && authorization?.includes(',')) return policy.refuse({ reason: 'mixed' });
      if (mode.legacy && (!mode.sts || !authorization || !JWS_BEARER.test(authorization))) {
        return await policy.legacy(authorization, mode);
      }
      const result = await this.verify(authorization);
      if (result === null) return policy.refuse({ reason: 'unavailable' });
      if (!result.ok) return policy.refuse({ reason: 'refused', result });
      if (result.caller.kind !== 'service' || result.caller.workload !== policy.workload) {
        return policy.refuse({ reason: 'workload' });
      }
      const accepted = await policy.accept(result.caller.workload);
      if (accepted instanceof Response) return accepted;
      observeInternalAuth('ai-gateway', config.observationLabel, 'sts', result.caller.workload);
      return accepted;
    },
    async verify(authorization) {
      if (!isProduction()) return null;
      if (verifier === undefined) {
        verifier = createVerifier({
          audience,
          environment: 'production',
          sts: {
            issuer,
            jwks: httpJwksSource(issuer),
          },
          resourceMetadataUrl: metadataUrl,
        });
      }
      return await verifier.verify(authorization, { issuer: 'sts', scope }, { waitUntil });
    },
  };
}
