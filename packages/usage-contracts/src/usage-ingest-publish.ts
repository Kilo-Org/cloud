/**
 * Canonical publish paths served by the usage-ingest Worker and targeted by its publishers. Every
 * route table, auth workload map and sibling-URL builder derives its paths from these constants.
 */
export const USAGE_INGEST_USAGE_PATH = '/usage';

/** The full publish target URL for a given usage-ingest origin and path. */
export function usageIngestPublishUrl(origin: string): string {
  return `${origin}${USAGE_INGEST_USAGE_PATH}`;
}
export const USAGE_INGEST_ENKRYPT_USAGE_PATH = '/enkrypt-usage';
export const USAGE_INGEST_EXA_USAGE_PATH = '/exa-usage';

export const USAGE_INGEST_PUBLISH_PATHS = [
  USAGE_INGEST_USAGE_PATH,
  USAGE_INGEST_ENKRYPT_USAGE_PATH,
  USAGE_INGEST_EXA_USAGE_PATH,
] as const;

export type UsageIngestPublishPath = (typeof USAGE_INGEST_PUBLISH_PATHS)[number];

export function isUsageIngestPublishPath(pathname: string): pathname is UsageIngestPublishPath {
  return (USAGE_INGEST_PUBLISH_PATHS as readonly string[]).includes(pathname);
}
