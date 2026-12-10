import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { unstable_readConfig } from 'wrangler';

// Resolves the effective config Wrangler deploys, inheritance applied, rather
// than the raw file, so a key the environment silently inherits is caught too.
const config = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href);

const PRODUCTION_STORE = '342a86d9e3a94da698e82d0c6e2a36f0';
const PRODUCTION_HYPERDRIVE = '624ec80650dd414199349f4e217ddb10';
const STAGING_HYPERDRIVE = 'c9c9b6b68684471ba0fcc69fff3673cf';

// Stage 3a routes the channel name at the SQLite class and keeps the SQL name as
// a zero-cost alias for a Stage 2 isolate waking in the deferred cutover window.
const CHANNEL_DO = {
  bindings: [
    { name: 'NOTIFICATION_CHANNEL_DO', class_name: 'NotificationChannelSqlDO' },
    { name: 'NOTIFICATION_CHANNEL_SQL_DO', class_name: 'NotificationChannelSqlDO' },
    { name: 'LEGACY_NOTIFICATION_CHANNEL_DO', class_name: 'NotificationChannelDO' },
  ],
};
// v1 must stay: the KV class still holds the storage every deployed badge lives in.
const MIGRATIONS = [
  { tag: 'v1', new_classes: ['NotificationChannelDO'] },
  { tag: 'v2', new_sqlite_classes: ['NotificationChannelSqlDO'] },
];
const COMPATIBILITY = {
  date: '2026-06-03',
  // `unhandled_rejection_after_microtask_checkpoint` is the default from
  // 2026-03-03 on, and workerd refuses the listing there.
  flags: ['nodejs_compat'],
};

type Effective = ReturnType<typeof unstable_readConfig>;

// Every binding kind Wrangler can attach; a block may hold only the kinds it names.
const BINDING_KINDS = [
  'ai',
  'analytics',
  'analytics_engine_datasets',
  'assets',
  'browser',
  'containers',
  'd1_databases',
  'dispatch_namespaces',
  'durable_objects',
  'hyperdrive',
  'images',
  'k2',
  'kv_namespaces',
  'mtls_certificates',
  'oidc_tokens',
  'pipelines',
  'queues',
  'r2_buckets',
  'realtimekit',
  'secrets_store_secrets',
  'send_email',
  'services',
  'tail_consumers',
  'unsafe',
  'vectorize',
  'version_metadata',
  'workflows',
] as const satisfies readonly (keyof Effective)[];

function boundKinds(effective: Effective): string[] {
  return BINDING_KINDS.filter(kind => {
    const value: unknown = effective[kind];
    if (value === undefined || value === null) return false;
    if (Array.isArray(value)) return value.length > 0;
    if (kind === 'analytics')
      return effective.analytics !== undefined && effective.analytics.binding.length > 0;
    if (kind === 'durable_objects') return effective.durable_objects.bindings.length > 0;
    if (kind === 'queues') {
      return (
        (effective.queues.producers ?? []).length > 0 ||
        (effective.queues.consumers ?? []).length > 0
      );
    }
    return typeof value === 'object' ? Object.keys(value).length > 0 : true;
  });
}

describe('notifications wrangler.jsonc', () => {
  it('runs production as `production`, with STS and every binding but no source setting', () => {
    const production = unstable_readConfig({ config });

    expect(production.name).toBe('notifications');
    expect(production.targetEnvironment).toBeUndefined();
    expect(production.definedEnvironments).toEqual(['staging']);
    expect(production.compatibility_date).toBe(COMPATIBILITY.date);
    expect(production.compatibility_flags).toEqual(COMPATIBILITY.flags);
    expect(production.routes).toEqual([
      { pattern: 'notifications.kiloapps.io', zone_name: 'kiloapps.io', custom_domain: true },
    ]);
    expect(production.workers_dev).toBeUndefined();
    expect(production.preview_urls).toBeUndefined();
    expect(production.triggers).toEqual({ crons: ['41 3 * * *'] });
    expect(production.placement).toEqual({ mode: 'smart' });
    expect(production.observability).toEqual({ enabled: true, traces: { enabled: false } });
    expect(production.vars).not.toHaveProperty('SECRETS_SOURCE');
    expect(production.vars).not.toHaveProperty('GLANCEABLE_SNAPSHOT_SENDER_AUTH');
    // Stage 3a removed the rollout flag; the routed binding alone selects SQLite.
    expect(production.vars).not.toHaveProperty('NOTIFICATION_CHANNEL_BACKEND');
    expect(production.vars).toMatchObject({
      WORKER_ENV: 'production',
      KILO_WEB_API_BASE_URL: 'https://app.kilo.ai',
      INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
      LOW_BALANCE_DISPATCH_CREDENTIAL_ACCEPT: 'sts-only',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://notifications.kiloapps.io',
      APNS_TOPIC: 'com.kilocode.kiloapp',
      APNS_TEAM_ID: 'X96D76J65Z',
      APNS_KEY_ID: 'KRYMZL626P',
    });
    expect(boundKinds(production)).toEqual([
      'analytics_engine_datasets',
      'durable_objects',
      'hyperdrive',
      'queues',
      'services',
    ]);
    // The item-9 counter dataset: exactly one, shared with usage-ingest, read back by o11y.
    expect(production.analytics_engine_datasets).toEqual([
      { binding: 'INTERNAL_AUTH_COUNTER', dataset: 'kilo_internal_auth' },
    ]);
    expect(production.hyperdrive).toEqual([
      {
        binding: 'HYPERDRIVE',
        id: PRODUCTION_HYPERDRIVE,
        localConnectionString: 'postgres://postgres:postgres@localhost:5432/postgres',
      },
    ]);
    expect(production.durable_objects).toEqual(CHANNEL_DO);
    expect(production.migrations).toEqual(MIGRATIONS);
    expect(production.queues).toEqual({
      producers: [{ binding: 'RECEIPTS_QUEUE', queue: 'notifications-receipts' }],
      consumers: [
        {
          queue: 'notifications-receipts',
          max_retries: 3,
          dead_letter_queue: 'notifications-receipts-dlq',
          retry_delay: 60,
        },
      ],
    });
    expect(production.services).toEqual([
      { binding: 'EVENT_SERVICE', service: 'event-service' },
      {
        binding: 'STS',
        service: 'sts',
        entrypoint: 'SecretsBroker',
        props: { caller: 'notifications' },
      },
      {
        binding: 'UTS_FEED',
        service: 'uts-feed',
        entrypoint: 'FeedReader',
        props: { caller: 'notifications' },
      },
    ]);
    expect(production.secrets_store_secrets).toEqual([]);
  });

  it('closes staging: its own objects only, push off, no signer, route or schedule', () => {
    const staging = unstable_readConfig({ config, env: 'staging' });

    expect(staging.name).toBe('notifications-staging');
    expect(staging.targetEnvironment).toBe('staging');
    expect(staging.compatibility_date).toBe(COMPATIBILITY.date);
    expect(staging.compatibility_flags).toEqual(COMPATIBILITY.flags);
    expect(staging.vars).toEqual({
      WORKER_ENV: 'staging',
      NOTIFICATIONS_PUSH_ENABLED: 'false',
    });
    // The current `workers.dev` and preview URL settings, pinned so a deploy
    // neither re-enables nor adds ingress; no route and no custom domain.
    expect(staging.workers_dev).toBe(true);
    expect(staging.preview_urls).toBe(true);
    expect(staging.routes ?? []).toEqual([]);
    expect(staging.route).toBeUndefined();
    expect(staging.triggers).toEqual({ crons: [] });
    expect(staging.observability).toEqual({ enabled: true, traces: { enabled: false } });
    expect(staging.logpush).toBe(true);

    expect(boundKinds(staging)).toEqual(['durable_objects', 'hyperdrive']);
    expect(staging.analytics_engine_datasets).toEqual([]);
    expect(staging.hyperdrive).toEqual([{ binding: 'HYPERDRIVE', id: STAGING_HYPERDRIVE }]);
    expect(staging.durable_objects).toEqual(CHANNEL_DO);
    expect(staging.migrations).toEqual(MIGRATIONS);
    expect(JSON.stringify(staging)).not.toContain(PRODUCTION_HYPERDRIVE);
    expect(JSON.stringify(staging)).not.toContain(PRODUCTION_STORE);
    expect(JSON.stringify(staging)).not.toContain('kiloapps.io');
  });

  it('refuses an undeclared environment instead of rendering production', () => {
    expect(() => unstable_readConfig({ config, env: 'preview' })).toThrow();
  });
});
