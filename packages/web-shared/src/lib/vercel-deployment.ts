/**
 * Pure Vercel deployment classification shared by STS, KMS, gateway, UTS, and app configuration.
 */

export type VercelDeploymentRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

/**
 * Whether this is a confirmed Vercel production deployment: Vercel sets both `VERCEL_ENV` and
 * `VERCEL_TARGET_ENV` to `production` only on a deployment of the production target. Previews,
 * staging, local runtimes, and mismatched or missing labels are not production.
 */
export function isConfirmedVercelProductionDeployment(runtime: VercelDeploymentRuntime): boolean {
  return runtime.VERCEL_ENV === 'production' && runtime.VERCEL_TARGET_ENV === 'production';
}
