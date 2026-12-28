import { LOCAL_STS_ISSUER, STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { isLoopbackHostname } from './loopback-host';

/**
 * Pure STS deployment classification for the web and AI-gateway apps. This module imports no STS
 * client, secret reader or Vercel OIDC exchange, so a caller that needs only the deployment's STS
 * environment or issuer never loads `sts-secret-transport.ts` or `sts-service-tokens.ts`.
 */

/** The Vercel deployment labels that identify a runtime's environment and target. */
export type VercelDeploymentLabels = { VERCEL_ENV?: string; VERCEL_TARGET_ENV?: string };

/** The deployment runtime variables; `process.env` itself in production. */
export type StsDeploymentRuntime = Readonly<Record<string, string | undefined>> &
  VercelDeploymentLabels;

/** Whether Vercel has set neither its runtime marker nor a deployment label. */
export function isOutsideVercel(runtime: StsDeploymentRuntime): boolean {
  return (
    runtime.VERCEL === undefined &&
    runtime.VERCEL_ENV === undefined &&
    runtime.VERCEL_TARGET_ENV === undefined
  );
}

/**
 * Whether this is a confirmed Vercel production deployment: both Vercel labels are `production`.
 * A preview, staging, or local runtime never has both, whatever its `NODE_ENV`.
 */
export function isConfirmedVercelProduction(
  runtime: VercelDeploymentLabels | object = process.env
): boolean {
  const labels = runtime as VercelDeploymentLabels;
  return labels.VERCEL_ENV === 'production' && labels.VERCEL_TARGET_ENV === 'production';
}

/** Whether this is a confirmed Vercel production deployment: both labels `production`. */
export function isConfirmedVercelProductionSts(runtime: StsDeploymentRuntime): boolean {
  return isConfirmedVercelProduction(runtime);
}

/**
 * The STS environment whose secrets this deployment may read, whose tokens its receivers verify,
 * and from which its senders mint: Vercel production is production, and a process outside Vercel
 * (local development) uses the local loopback environment. Previews, the `staging` custom
 * environment and any other pair have none (`null`), so the caller refuses rather than defaulting
 * to an environment. Production here requires both labels `production`, so production can never
 * resolve to the loopback issuer.
 */
export function stsEnvironmentOfRuntime(runtime: StsDeploymentRuntime): StsEnvironment | null {
  if (isConfirmedVercelProductionSts(runtime)) return 'production';
  if (isOutsideVercel(runtime)) return 'development';
  return null;
}

/** Whether `url` is exactly the loopback issuer `sts-local` serves. */
export function isLocalStsIssuer(url: string | undefined): boolean {
  return url === LOCAL_STS_ISSUER;
}

/** The loopback issuer `url` names, or `null` when it names another issuer. */
export function localStsIssuerOf(url: string | undefined): string | null {
  return isLocalStsIssuer(url) ? LOCAL_STS_ISSUER : null;
}

/**
 * A bare `http:` origin with a loopback hostname and an optional numeric port. The shape is
 * matched before hostname classification so userinfo, paths, queries, fragments and
 * non-canonical scheme spellings stay refused.
 */
const LOOPBACK_STS_URL = /^http:\/\/(\[[^\]]+\]|[^:/?#@]+)(?::\d+)?$/;

/** Whether `url` is a bare loopback `http:` origin (any port). */
export function isLoopbackStsUrl(url: string): boolean {
  const hostname = LOOPBACK_STS_URL.exec(url)?.[1];
  return hostname !== undefined && isLoopbackHostname(hostname);
}

/**
 * The STS issuer this deployment presents its identity to. `STS_URL` must exactly match the
 * deployment's issuer: production on Vercel or `sts-local` outside Vercel.
 */
export function stsIssuerOfDeployment(
  runtime: StsDeploymentRuntime,
  stsUrl: string
): string | null {
  const environment = stsEnvironmentOfRuntime(runtime);
  if (environment === null) return null;
  return stsUrl === STS_ISSUERS[environment] ? stsUrl : null;
}

const STS_TO_UTS_ENVIRONMENT = {
  development: 'development',
  production: 'production',
} satisfies Record<StsEnvironment, UtsEnvironment>;

/**
 * Whether an STS deployment serves UTS `environment`: both the environment and issuer must match.
 */
export function matchesUtsEnvironment(
  deployment: { environment: StsEnvironment; issuer: string },
  environment: UtsEnvironment
): boolean {
  return (
    STS_TO_UTS_ENVIRONMENT[deployment.environment] === environment &&
    deployment.issuer === STS_ISSUERS[environment]
  );
}
