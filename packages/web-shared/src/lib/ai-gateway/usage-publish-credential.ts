import 'server-only';

import { USAGE_INGEST_PRODUCTION_ORIGIN } from '@kilocode/sts-contracts';
import { usageIngestPublishUrl } from '@kilocode/usage-contracts';
import type { VercelRuntime } from '@kilocode/web-shared/lib/service-sender-auth';

export type PublishEnvironment = 'production';

/**
 * The Usage Ingest script's `workers.dev` origin, the same fixed origin its publish routes name
 * in their challenges and metadata. STS mode sends only here; the script also serves
 * `usage-ingest.kiloapps.io`.
 */
export const USAGE_INGEST_STS_ORIGINS: Readonly<Record<PublishEnvironment, string>> = {
  production: USAGE_INGEST_PRODUCTION_ORIGIN,
};

/** The canonical publish targets derived from the shared origins and usage path. */
export const USAGE_INGEST_STS_URLS: Readonly<Record<PublishEnvironment, string>> = {
  production: usageIngestPublishUrl(USAGE_INGEST_STS_ORIGINS.production),
};

/**
 * Only Vercel production publishes over STS. Previews and processes outside Vercel have no STS
 * destination.
 */
export function usagePublishEnvironment(runtime: VercelRuntime): PublishEnvironment | null {
  const { VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = runtime;
  if (environment === 'production' && target === 'production') return 'production';
  return null;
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
  if (usageIngestUrl !== USAGE_INGEST_STS_URLS[environment]) return null;
  return { origin, environment };
}
