import 'server-only';

import { USAGE_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { USAGE_INGEST_USAGE_PATH } from '@kilocode/usage-contracts';
import type { VercelRuntime } from '@kilocode/web-shared/lib/service-sender-auth';
import { isConfirmedVercelProductionDeployment } from '@kilocode/web-shared/lib/vercel-deployment';

export type PublishEnvironment = 'production';

/**
 * The Usage Ingest script's `workers.dev` origin, the same fixed origin its publish routes name
 * in their challenges and metadata. STS mode sends only here; the script also serves
 * `usage-ingest.kiloapps.io`.
 */
export const USAGE_INGEST_STS_ORIGINS: Readonly<Record<PublishEnvironment, string>> = {
  production: USAGE_INGEST_PRODUCTION_ORIGIN,
};

/**
 * Only Vercel production publishes over STS. Previews and processes outside Vercel have no STS
 * destination.
 */
export function usagePublishEnvironment(runtime: VercelRuntime): PublishEnvironment | null {
  return isConfirmedVercelProductionDeployment(runtime) ? 'production' : null;
}

export type StsPublishTarget = { origin: string; environment: PublishEnvironment };

/**
 * STS mode's origin and STS environment, both from the deployment's own environment.
 * `usageIngestUrl` must be exactly that environment's `/usage` URL, character for character: a URL
 * of the other environment, another host, a port, credentials, a query, a fragment or any other
 * spelling publishes nothing.
 */
export function stsPublishTarget(
  runtime: VercelRuntime,
  usageIngestUrl: string | undefined
): StsPublishTarget | null {
  const environment = usagePublishEnvironment(runtime);
  if (environment === null) return null;
  const origin = USAGE_INGEST_STS_ORIGINS[environment];
  if (usageIngestUrl !== `${origin}${USAGE_INGEST_USAGE_PATH}`) return null;
  return { origin, environment };
}
