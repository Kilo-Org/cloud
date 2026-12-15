import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  stsAdditionalIssuers,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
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

/** Whether Vercel has set neither its runtime marker nor a deployment label. */
export function isOutsideVercel(runtime: StsDeploymentRuntime): boolean {
  return (
    runtime.VERCEL === undefined &&
    runtime.VERCEL_ENV === undefined &&
    runtime.VERCEL_TARGET_ENV === undefined
  );
}

/** Whether this is a confirmed Vercel production deployment: both labels `production`. */
export function isConfirmedVercelProductionSts(runtime: StsDeploymentRuntime): boolean {
  return runtime.VERCEL_ENV === 'production' && runtime.VERCEL_TARGET_ENV === 'production';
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

/** A bare loopback `http:` origin: an issuer `sts-local` serves on some port. */
const LOOPBACK_STS_URL = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/** Whether `url` is a bare loopback `http:` origin (any port). */
export function isLoopbackStsUrl(url: string): boolean {
  return LOOPBACK_STS_URL.test(url);
}

/** The production STS issuer before the step-3 primary flip, accepted while its tokens drain. */
export const PREVIOUS_PRODUCTION_STS_ISSUER = 'https://sts.kiloapps.io';

/**
 * The STS issuer this deployment presents its identity to. `STS_URL` must exactly match the
 * deployment's issuer: production on Vercel or `sts-local` outside Vercel. In confirmed Vercel
 * production the pre-flip production issuer maps to the current primary, so a rolling release
 * whose shared env still carries the old `STS_URL` resolves instead of failing closed.
 */
export function stsIssuerOfDeployment(
  runtime: StsDeploymentRuntime,
  stsUrl: string
): string | null {
  const environment = stsEnvironmentOfRuntime(runtime);
  if (environment === null) return null;
  if (stsUrl === STS_ISSUERS[environment]) return stsUrl;
  // Vercel rolling-release overlap (step 3): while the shared production env still carries the
  // pre-flip `STS_URL=https://sts.kiloapps.io` for old pods, new pods map it to the new primary.
  if (environment === 'production' && stsUrl === PREVIOUS_PRODUCTION_STS_ISSUER) {
    return STS_ISSUERS.production;
  }
  return null;
}

/**
 * The `sts.additionalIssuers` of this deployment's receivers: the secondary origin its
 * `STS_ISSUER_SECONDARY` names beside the already derived `issuer`, during the dedicated-zone
 * cutover. An unset or empty value accepts the primary alone; `null` fails closed.
 *
 * Vercel rolling-release overlap (step 3): the shared production env still carries the step-2
 * value `STS_ISSUER_SECONDARY=https://sts.kilo-sts.dev`, which is now the production primary.
 * Treating that equality as the step-2 var maps it to the previous production issuer, so new
 * pods accept the draining `https://sts.kiloapps.io` tokens beside old pods. Any other value
 * keeps the strict `cleanOriginBeside` check, so an unclean secondary still fails closed.
 */
export function stsAdditionalIssuersOfDeployment(
  runtime: StsDeploymentRuntime,
  environment: StsEnvironment,
  issuer: string
): readonly string[] | null {
  const secondary = runtime.STS_ISSUER_SECONDARY;
  if (
    environment === 'production' &&
    issuer === STS_ISSUERS.production &&
    secondary !== undefined &&
    secondary !== '' &&
    secondary.replace(/\/+$/, '') === issuer
  ) {
    return stsAdditionalIssuers(environment, issuer, PREVIOUS_PRODUCTION_STS_ISSUER);
  }
  return stsAdditionalIssuers(environment, issuer, secondary);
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
