/**
 * Pure Vercel deployment classification shared by the web and AI-gateway apps. This module
 * imports no server-only, secret, network or Vercel SDK code, so a caller that only classifies
 * the deployment never loads a heavier dependency.
 */

/** The deployment labels, `process.env` itself at call time or an explicit runtime record. */
export type VercelDeploymentEnvironment = Readonly<Record<string, string | undefined>> & {
  readonly VERCEL_ENV?: string | undefined;
  readonly VERCEL_TARGET_ENV?: string | undefined;
};

/**
 * Whether this is a confirmed Vercel production deployment: both labels exactly `production`.
 * Vercel sets both only on a production deployment of the production target; previews, staging,
 * single-label configurations and local runs are never confirmed production.
 */
export function isConfirmedVercelProduction(env: VercelDeploymentEnvironment): boolean {
  return env.VERCEL_ENV === 'production' && env.VERCEL_TARGET_ENV === 'production';
}
