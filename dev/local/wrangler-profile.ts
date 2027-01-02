// Wrangler environments do not inherit these bindings from the deployed profile.
const nonInherited = new Set([
  'vars',
  'services',
  'durable_objects',
  'kv_namespaces',
  'queues',
  'r2_buckets',
  'd1_databases',
  'hyperdrive',
  'analytics_engine_datasets',
  'ai',
  'vectorize',
  'workflows',
  'containers',
  'secrets_store_secrets',
  'federated_credentials',
  'version_metadata',
  'ratelimits',
  'pipelines',
  'mtls_certificates',
  'dispatch_namespaces',
  'browser',
  'images',
  'unsafe',
]);

export function mergeWorkerProfile(
  base: Record<string, unknown>,
  profile: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (profile === undefined) return base;
  return {
    ...Object.fromEntries(Object.entries(base).filter(([key]) => !nonInherited.has(key))),
    ...profile,
  };
}
