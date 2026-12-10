import { LOCAL_STS_ISSUER, STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';

/**
 * Pure STS deployment classification for the web and AI-gateway apps. This module imports no STS
 * client, secret reader or Vercel OIDC exchange, so a caller that needs only the deployment's STS
 * environment or issuer never loads `sts-secret-transport.ts` or `sts-service-tokens.ts`.
 */

/** The deployment runtime variables; `process.env` itself in production. */
export type StsDeploymentRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

/** Whether both Vercel labels are unset: a process outside Vercel (local development). */
export function isOutsideVercel(runtime: StsDeploymentRuntime): boolean {
  return runtime.VERCEL_ENV === undefined && runtime.VERCEL_TARGET_ENV === undefined;
}

/** Whether this is a confirmed Vercel production deployment: both labels `production`. */
export function isConfirmedVercelProductionSts(runtime: StsDeploymentRuntime): boolean {
  return runtime.VERCEL_ENV === 'production' && runtime.VERCEL_TARGET_ENV === 'production';
}

/**
 * The STS environment whose secrets this deployment may read and whose tokens its receivers
 * verify: Vercel production is production, and the `staging` custom environment, a preview and a
 * process outside Vercel all read staging. Any other pair has none (`null`), so the caller refuses
 * rather than defaulting to an environment. Production here requires both labels `production`, so
 * production can never resolve to the loopback issuer.
 */
export function stsEnvironmentOfRuntime(runtime: StsDeploymentRuntime): StsEnvironment | null {
  if (isConfirmedVercelProductionSts(runtime)) return 'production';
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'preview' && (target === 'staging' || target === 'preview')) {
    return 'staging';
  }
  if (environment === undefined && target === undefined) return 'staging';
  return null;
}

/**
 * The STS environment a sender mints from: Vercel production is production, and a process outside
 * Vercel is development (the loopback `sts-local`). Every other deployment, the `staging` custom
 * environment and previews included, has none: no receiver there verifies a sender's token.
 */
export function senderStsEnvironmentOf(
  runtime: StsDeploymentRuntime
): 'production' | 'development' | null {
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

/** A bare loopback `http:` origin: an issuer `sts-local` serves on some port. */
const LOOPBACK_STS_URL = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/** Whether `url` is a bare loopback `http:` origin (any port). */
export function isLoopbackStsUrl(url: string): boolean {
  return LOOPBACK_STS_URL.test(url);
}

/**
 * The STS issuer this deployment presents its identity to, named by its own `STS_URL`: `STS_ISSUERS`
 * of the deployment's environment, or, outside Vercel, the loopback issuer `sts-local` serves
 * (`LOCAL_STS_ISSUER`, which no deployed environment names). `null`: `STS_URL` is empty or names an
 * issuer this deployment may not use, so its reads and token checks refuse instead of reaching the
 * wrong STS. A production deployment can never resolve the loopback issuer.
 */
export function stsIssuerOfDeployment(
  runtime: StsDeploymentRuntime,
  stsUrl: string
): string | null {
  const environment = stsEnvironmentOfRuntime(runtime);
  if (environment === null) return null;
  if (stsUrl === STS_ISSUERS[environment]) return stsUrl;
  return isOutsideVercel(runtime) && stsUrl === LOCAL_STS_ISSUER ? LOCAL_STS_ISSUER : null;
}

/** The issuer a sender of `environment` mints from: production/staging hosted, development loopback. */
export function stsIssuerForEnvironment(environment: StsEnvironment | 'development'): string {
  return environment === 'development' ? LOCAL_STS_ISSUER : STS_ISSUERS[environment];
}

/**
 * Whether an STS deployment serves UTS `environment`: a development serving environment requires
 * the loopback issuer its local deployment names, and every other environment requires the STS
 * environment of the same name. A loopback issuer never matches a deployed environment, so
 * production can never resolve loopback.
 */
export function matchesUtsEnvironment(
  deployment: { environment: StsEnvironment; issuer: string },
  environment: UtsEnvironment
): boolean {
  if (environment === 'development') return deployment.issuer === LOCAL_STS_ISSUER;
  if (deployment.issuer === LOCAL_STS_ISSUER) return false;
  return deployment.environment === environment;
}
