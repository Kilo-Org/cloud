import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_SECURE_PROXY_FORWARD,
  stsAdditionalIssuers,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  createVerifier,
  failureResponse,
  httpJwksSource,
  type Verifier,
  type WaitUntil,
} from '@kilocode/verify';

/**
 * Set to `1` only for a local fixture, off Vercel: the proxy then verifies against the local
 * issuer `sts-local` serves (`LOCAL_STS_ISSUER`) in development. On Vercel
 * its presence refuses every service token, so a deployment can never select the fixture's
 * environment.
 */
export const LOCAL_STS_FIXTURE_ENV = 'KILO_AI_GATEWAY_SECURE_PROXY_LOCAL_STS_FIXTURE';

/**
 * This proxy's canonical origin, such as `https://proxy.example.com`: exactly an `https:` origin,
 * with no credentials, path, query or fragment. It names the RFC 9728 metadata in every challenge
 * and is that document's `resource`. Never the request's Host or the per-deployment `VERCEL_URL`.
 */
export const ORIGIN_ENV = 'KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN';

type DeploymentEnv = Partial<
  Record<
    | 'VERCEL'
    | 'VERCEL_ENV'
    | 'VERCEL_TARGET_ENV'
    | 'STS_ISSUER_SECONDARY'
    | typeof ORIGIN_ENV
    | typeof LOCAL_STS_FIXTURE_ENV,
    string
  >
>;

/** The STS environment this deployment verifies against, its issuer, and its canonical origin. */
export type StsDeployment = {
  environment: StsEnvironment;
  issuer: string;
  origin: string;
  /** Further accepted STS issuers from `STS_ISSUER_SECONDARY`; empty accepts the primary alone. */
  additionalIssuers: readonly string[];
};

/** The `next dev` origin of this app (`package.json`): the fixture's origin when none is set. */
const LOCAL_ORIGIN = 'http://localhost:3020';

/** The protected-resource metadata path (RFC 9728 section 3), served by its own route. */
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

/** `value` when it is exactly its own `https:` origin, so nothing but scheme, host and port. */
function canonicalOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value ? value : null;
}

/** The production STS issuer before the step-3 primary flip, accepted while its tokens drain. */
const PREVIOUS_PRODUCTION_STS_ISSUER = 'https://sts.kiloapps.io';

/**
 * The accepted secondary issuers beside the production primary. Vercel rolling-release overlap
 * (step 3): the shared production env still carries the step-2 value
 * `STS_ISSUER_SECONDARY=https://sts.kilo-sts.dev`, now the primary itself; that equality maps to
 * the previous production issuer, so new pods accept its draining tokens beside old pods. Any
 * other value keeps the strict `cleanOriginBeside` check, so an unclean secondary fails closed.
 */
function productionAdditionalIssuers(
  secondary: string | undefined
): readonly string[] | null {
  const primary = STS_ISSUERS.production;
  if (
    secondary !== undefined &&
    secondary !== '' &&
    secondary.replace(/\/+$/, '') === primary
  ) {
    return stsAdditionalIssuers('production', primary, PREVIOUS_PRODUCTION_STS_ISSUER);
  }
  return stsAdditionalIssuers('production', primary, secondary);
}

/**
 * Only Vercel production has an STS environment, and both deployment labels must be `production`.
 */
function vercelEnvironment(env: DeploymentEnv): 'production' | null {
  if (env.VERCEL_ENV === 'production' && env.VERCEL_TARGET_ENV === 'production') {
    return 'production';
  }
  return null;
}

/**
 * From the platform's own deployment labels and the configured origin, never from a request's
 * Host, URL or token. Null: no STS environment or no valid origin, so every service token is
 * refused with 500 and the metadata route answers 404.
 */
export function stsDeployment(): StsDeployment | null {
  const env: DeploymentEnv = {
    VERCEL: process.env.VERCEL,
    VERCEL_ENV: process.env.VERCEL_ENV,
    VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
    STS_ISSUER_SECONDARY: process.env.STS_ISSUER_SECONDARY,
    [ORIGIN_ENV]: process.env[ORIGIN_ENV],
    [LOCAL_STS_FIXTURE_ENV]: process.env[LOCAL_STS_FIXTURE_ENV],
  };
  const onVercel =
    env.VERCEL !== undefined || env.VERCEL_ENV !== undefined || env.VERCEL_TARGET_ENV !== undefined;
  const configured = env[ORIGIN_ENV];
  const origin = configured === undefined ? null : canonicalOrigin(configured);
  if (env[LOCAL_STS_FIXTURE_ENV] !== undefined) {
    if (onVercel || env[LOCAL_STS_FIXTURE_ENV] !== '1') return null;
    const local = {
      environment: 'development' as const,
      issuer: LOCAL_STS_ISSUER,
      additionalIssuers: [] as readonly string[],
    };
    if (configured === undefined) return { ...local, origin: LOCAL_ORIGIN };
    return origin === null ? null : { ...local, origin };
  }
  const environment = vercelEnvironment(env);
  if (environment === null || origin === null) return null;
  const additionalIssuers = productionAdditionalIssuers(env.STS_ISSUER_SECONDARY);
  return additionalIssuers === null
    ? null
    : { environment, issuer: STS_ISSUERS[environment], origin, additionalIssuers };
}

/**
 * The RFC 9728 metadata of the relay, at `PROTECTED_RESOURCE_PATH` of the canonical origin: this
 * environment's STS issuer and the one forward scope. A plain 404 unless the deployment has an
 * STS environment and a valid origin.
 */
export function protectedResourceMetadata(): Response {
  const deployment = stsDeployment();
  if (deployment === null) return new Response(null, { status: 404 });
  return Response.json(
    {
      resource: deployment.origin,
      authorization_servers: [deployment.issuer],
      scopes_supported: [STS_SECURE_PROXY_FORWARD.scope],
      bearer_methods_supported: ['header'],
    },
    { headers: NO_STORE }
  );
}

/**
 * The one sender (coordination: P2's Secure Proxy contract). STS grants `STS_SECURE_PROXY_FORWARD`
 * only to this workload; the proxy repeats the check, so a policy change alone never opens the
 * relay to another caller.
 */
export const SECURE_PROXY_SENDER = 'ai-gateway';

const NO_STORE = { 'cache-control': 'no-store' };

/** A configuration error: logged by its fixed reason only, never a configured value. */
function misconfigured(reason: string): Response {
  console.error('[secure-proxy] Credential admission is misconfigured', { reason });
  return Response.json({ error: 'server_misconfigured' }, { status: 500, headers: NO_STORE });
}

/**
 * The STS check: a service token from this deployment's own STS issuer and environment, with the
 * audience and scope of `STS_SECURE_PROXY_FORWARD`, from `SECURE_PROXY_SENDER`. Resolves null when
 * it admits the request; otherwise the response, and that refusal is final. It reads only the
 * `Authorization` header, never the body. Create it at module scope: it holds one verifier per
 * environment, built on the first service token, so its key set serves every later request.
 */
export function createServiceTokenAdmission(
  waitUntil: WaitUntil
): (request: Request) => Promise<Response | null> {
  const verifiers = new Map<string, Verifier<false>>();

  function verifierFor({
    environment,
    issuer,
    origin,
    additionalIssuers,
  }: StsDeployment): Verifier<false> {
    const key = `${environment}|${issuer}|${origin}|${additionalIssuers.join(',')}`;
    const held = verifiers.get(key);
    if (held !== undefined) return held;
    const verifier = createVerifier({
      audience: STS_SECURE_PROXY_FORWARD.audience,
      environment,
      resourceMetadataUrl: `${origin}${PROTECTED_RESOURCE_PATH}`,
      sts: {
        issuer,
        ...(additionalIssuers.length === 0 ? {} : { additionalIssuers }),
        jwks: httpJwksSource(issuer),
      },
    });
    verifiers.set(key, verifier);
    return verifier;
  }

  return async request => {
    const deployment = stsDeployment();
    if (deployment === null) return misconfigured('no STS environment or origin');
    const { scope } = STS_SECURE_PROXY_FORWARD;
    const result = await verifierFor(deployment).verify(
      request,
      { issuer: 'sts', scope },
      { waitUntil }
    );
    if (!result.ok) {
      // The rule only; the credential never reaches a log.
      console.warn('[secure-proxy] Rejected service token', {
        status: result.status,
        reason: result.reason,
      });
      return failureResponse(result);
    }
    if (result.caller.kind !== 'service' || result.caller.workload !== SECURE_PROXY_SENDER) {
      console.warn('[secure-proxy] Rejected service token', { status: 403, reason: 'workload' });
      return Response.json(
        { error: 'insufficient_scope', scope },
        {
          status: 403,
          headers: {
            ...NO_STORE,
            'www-authenticate': `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${deployment.origin}${PROTECTED_RESOURCE_PATH}"`,
          },
        }
      );
    }
    return null;
  };
}
