import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AUDIT_QUEUES,
  CREDENTIAL_ISSUANCE_QUEUE_PREFIX,
  CREDENTIAL_ISSUANCE_QUEUES,
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_SCOPE_WORKLOADS,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
  auditDeadLetterQueue,
  isAuditDeadLetterQueue,
  isAuditQueueName,
  isInternalReadProxyAuditQueueName,
  managerLoginAudience,
  normalizeManagerBaseUrl,
  normalizeManagerIdentityId,
  stsGithubAppRelayUrl,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { z } from 'zod';
import { resolveMigrationClientEndpoint } from '../../src/db-migration-leases/postgres';
import { DbMigrationLeaseTargetsSchema, EnvVarsSchema } from '../../src/env';
import type { Policy } from '../../src/policy/schema';
import externalWorkloads from './external-workloads.json';
import { repoRoot } from './repo';
import { localWorkloads } from '../../../../dev/local/auth/local-workloads';
import productionMigrationTarget from '../../../../services/uts/production-migration-target.json';
import githubAppRelayConfig from '../../../../services/github-app-relay/deploy/config.json';

/** The one production GitHub App relay URL STS calls, derived from the relay's deploy config. */
export const GITHUB_APP_RELAY_PRODUCTION_URL = stsGithubAppRelayUrl(
  githubAppRelayConfig.publicOrigin
);

/**
 * Every deployed name of the STS Worker and the STS environment it serves. A consumer's top-level
 * (production) block binds `sts`; its `<env>` block binds `sts-<env>`.
 */
export const STS_DEPLOYMENTS: ReadonlyMap<string, StsEnvironment> = new Map<string, StsEnvironment>(
  [
    ['sts', 'production'],
    ['sts-local', 'development'],
  ]
);

/** Every deployed name of the audit relay. No other Worker binds it. */
export const AUDIT_RELAY_DEPLOYMENTS: readonly string[] = ['audit-relay', 'audit-relay-local'];

/** [deployed Worker name, resource]: one right on an audit queue or archive bucket. */
type Grant = readonly [worker: string, resource: string];

/**
 * Each STS deployment produces only to its own environment's STS audit queue, and each UTS mint
 * deployment (its audit outbox relay) only to its environment's UTS audit queue. The relay trusts
 * the queue a batch arrives on to name its producer, so no producer shares a queue with another.
 */
export const AUDIT_QUEUE_PRODUCERS: readonly Grant[] = [
  ['sts', AUDIT_QUEUES.sts.production],
  ['sts-local', AUDIT_QUEUES.sts.development],
  // services/sts/wrangler.test.jsonc, which only the Workers test pool runs.
  ['sts-test', AUDIT_QUEUES.sts.development],
  ['uts', AUDIT_QUEUES.uts.production],
  ['uts-local', AUDIT_QUEUES.uts.development],
  // services/uts/wrangler.test.jsonc, which only the Workers test pool runs.
  ['uts-test', AUDIT_QUEUES.uts.development],
  ['internal-read-proxy', AUDIT_QUEUES['internal-read-proxy'].production],
  ['internal-read-proxy-local', AUDIT_QUEUES['internal-read-proxy'].development],
  ['internal-read-proxy-test', AUDIT_QUEUES['internal-read-proxy'].development],
];

const relayEnvironment = (worker: string): 'production' | 'development' =>
  worker.endsWith('-local') ? 'development' : 'production';

const relayQueueEnvironments = [
  AUDIT_QUEUES.sts,
  AUDIT_QUEUES.uts,
  AUDIT_QUEUES['internal-read-proxy'],
];

/**
 * Each relay deployment consumes its own environment's audit queues and dead-letter queues. Nothing
 * produces to a dead-letter queue: only the relay's own consumer moves messages there.
 */
export const AUDIT_QUEUE_CONSUMERS: readonly Grant[] = AUDIT_RELAY_DEPLOYMENTS.flatMap(worker => {
  const environment = relayEnvironment(worker);
  return relayQueueEnvironments.flatMap(queues => [
    [worker, queues[environment]] as const,
    [worker, auditDeadLetterQueue(queues[environment])] as const,
  ]);
});

export const AUDIT_QUEUE_DEAD_LETTERS: readonly Grant[] = AUDIT_RELAY_DEPLOYMENTS.flatMap(
  worker => {
    const environment = relayEnvironment(worker);
    return relayQueueEnvironments.map(
      queues => [worker, auditDeadLetterQueue(queues[environment])] as const
    );
  }
);

// No UTS sender is enrolled yet. The only producer binding is the authenticated relay's Web ingress.
const C4_PREFIX = CREDENTIAL_ISSUANCE_QUEUE_PREFIX;
const C4_WEB_BINDING = 'CREDENTIAL_ISSUANCE_WEB_QUEUE';
const C4_WEB_PRODUCERS: readonly Grant[] = AUDIT_RELAY_DEPLOYMENTS.map(worker => [
  worker,
  CREDENTIAL_ISSUANCE_QUEUES[relayEnvironment(worker)].web,
]);
const C4_PRIMARY_CONSUMERS: readonly Grant[] = AUDIT_RELAY_DEPLOYMENTS.flatMap(worker => {
  const queues = CREDENTIAL_ISSUANCE_QUEUES[relayEnvironment(worker)];
  return [[worker, queues.web] as const, [worker, queues.uts] as const];
});
const C4_DEAD_LETTERS: readonly Grant[] = C4_PRIMARY_CONSUMERS.map(([worker, queue]) => [
  worker,
  auditDeadLetterQueue(queue),
]);
const C4_CONSUMERS = [...C4_PRIMARY_CONSUMERS, ...C4_DEAD_LETTERS];

/**
 * Each relay deployment binds only its own environment's archive bucket. A foreign writer could
 * pre-write an archive key, which the 400-day object lock then keeps: a permanent stream stall or
 * a forged newest checkpoint.
 */
export const AUDIT_ARCHIVE_BUCKETS: readonly Grant[] = [
  ['audit-relay', 'kilo-audit-archive'],
  ['audit-relay-local', 'kilo-audit-archive-local'],
  // services/audit-relay/wrangler.test.jsonc, which only the Workers test pool runs.
  ['audit-relay-test', 'kilo-audit-archive-test'],
];

/**
 * Archive buckets created in the EU jurisdiction. A binding without `jurisdiction: "eu"` names a
 * different, default-jurisdiction bucket that has none of the lock rules. The local and test
 * buckets are simulated and have no jurisdiction.
 */
export const EU_ARCHIVE_BUCKETS: readonly string[] = ['kilo-audit-archive'];

/** Hostnames the STS and relay configs serve, with the config (by top-level name) that owns each. */
const INTERNAL_HOSTS: ReadonlyMap<string, string> = new Map([
  ['sts.kilo-sts.dev', 'sts'],
  ['audit-relay.kiloapps.io', 'audit-relay'],
]);

/**
 * The config (by top-level name) that alone may deploy each name the lists above grant rights to;
 * any other config deploying under one of these names would replace that Worker.
 */
const DEPLOYMENT_OWNERS: ReadonlyMap<string, string> = new Map<string, string>([
  ...[...STS_DEPLOYMENTS.keys()].map((name): [string, string] => [name, 'sts']),
  ...AUDIT_RELAY_DEPLOYMENTS.map((name): [string, string] => [name, 'audit-relay']),
  ['sts-test', 'sts-test'],
  ['audit-relay-test', 'audit-relay-test'],
  // The UTS mint Worker holds an audit queue producer grant under these names, so only its own
  // configs may deploy as them (services/uts/test/repo pins the rest of the UTS names):
  // services/uts/wrangler.dev.jsonc is the `uts-local` config.
  ['uts', 'uts'],
  ['uts-local', 'uts-local'],
  ['uts-test', 'uts-test'],
  ['internal-read-proxy', 'internal-read-proxy'],
  ['internal-read-proxy-local', 'internal-read-proxy'],
  ['internal-read-proxy-test', 'internal-read-proxy-test'],
]);

/**
 * Workloads with a worker-binding policy whose Worker config lives in another repository, which
 * this check cannot read; that repository's review covers the config's STS binding. No config here
 * may deploy under one of these names: it would replace that Worker and, with `props.caller` set to
 * its own top-level name, read that workload's bundle. `bouncer-watch` is Kilo-Org/bouncer's watch
 * Worker, which binds `sts` from its top-level (production) block once bouncer's step 2 lands.
 * The list lives in external-workloads.json so the deployment-wiring suite reads the same data.
 */
export const EXTERNAL_WORKLOADS: ReadonlyMap<string, string> = new Map(
  Object.entries(externalWorkloads.workloads)
);

/**
 * Deployment names reserved for Workers whose config lives in another repository even though this
 * repository holds no `worker-binding` policy for them. `EXTERNAL_WORKLOADS` covers the names a
 * policy still backs; a name moves here when its policy is retired, so an in-repo config still
 * cannot deploy over that Worker.
 */
const EXTERNAL_DEPLOYMENT_NAMES: ReadonlyMap<string, string> = new Map(
  Object.entries(externalWorkloads.deploymentNames)
);

const STS_ENTRYPOINT = 'SecretsBroker';

/**
 * Durable Object classes only STS defines (design 5.7: only STS binds its own objects). A config
 * outside `services/sts/` that binds a class by one of these names fails. `SignerDO` is left out:
 * the audit relay defines a class of its own by that name.
 */
export const STS_CLASS_NAMES: readonly string[] = [
  'BundleDO',
  'RefresherDO',
  'DenialDO',
  'TokenSignerDO',
  'TokenKeySetDO',
  'DeployTokenDO',
  'GithubAppTokenDO',
  'DbMigrationLeaseDO',
];

// Prefix matches, wider than the deployment lists on purpose: a binding to a name that only looks
// like STS or the relay fails here instead of slipping past an exact-name list.
const isStsName = (name: string) => name === 'sts' || name.startsWith('sts-');
const isUtsName = (name: string) => name === 'uts' || name.startsWith('uts-');
const isInternalReadProxyName = (name: string) =>
  name === 'internal-read-proxy' || name.startsWith('internal-read-proxy-');
const isAuditRelayName = (name: string) =>
  name === 'audit-relay' || name.startsWith('audit-relay-');
const isInternalName = (name: string) =>
  isStsName(name) || isAuditRelayName(name) || isInternalReadProxyName(name);
const RESERVED_HYPERDRIVE_IDS: Readonly<Record<string, string>> = {
  '001d353b5f8241fa888b66056e674db1': 'internal-read-proxy',
};
const isArchiveBucket = (bucket: string) =>
  bucket === 'kilo-audit-archive' || bucket.startsWith('kilo-audit-archive-');

/**
 * Keys of a Wrangler environment that name no other Worker, queue, bucket or route: build and
 * runtime settings of the Worker itself, and bindings by id to resource kinds STS and the relay do
 * not use. Every other key Wrangler accepts is modelled below and checked; a key in neither list is
 * reported, and `worker-configs.test.ts` fails when Wrangler's schema gains a key nobody classified.
 */
export const INERT_ENVIRONMENT_KEYS: readonly string[] = [
  'access',
  'account_id',
  'agent_memory',
  'ai',
  'ai_search',
  'ai_search_namespaces',
  'analytics',
  'analytics_engine_datasets',
  'artifacts',
  'assets',
  'base_dir',
  'browser',
  'build',
  'cache',
  'cloudchamber',
  'compatibility_date',
  'compatibility_flags',
  'compliance_region',
  'connect',
  'containers',
  'd1_databases',
  'define',
  'find_additional_modules',
  'first_party_worker',
  'flagship',
  'images',
  'jsx_factory',
  'jsx_fragment',
  'k2',
  'keep_names',
  'kv_namespaces',
  'limits',
  'logfwdr',
  'logpush',
  'main',
  'media',
  'minify',
  'mtls_certificates',
  'no_bundle',
  'otlp',
  'pipelines',
  'placement',
  'preserve_file_names',
  'preview_urls',
  'python_modules',
  'ratelimits',
  'realtimekit',
  'rules',
  'secrets',
  'send_email',
  'stream',
  'tsconfig',
  'unsafe_hello_world',
  'upload_source_maps',
  'vectorize',
  'version_metadata',
  'vpc_networks',
  'vpc_services',
  'worker_loaders',
  'workers_dev',
];

/** Top-level keys that are not environment keys; none of them binds or routes anything. */
export const INERT_TOP_LEVEL_KEYS: readonly string[] = [
  '$schema',
  'addresses',
  'alias',
  'data_blobs',
  'dependencies_instrumentation',
  'dev',
  'keep_vars',
  'pages_build_output_dir',
  'send_metrics',
  'site',
  'text_blobs',
  'wasm_modules',
];

/** Keys of a Durable Object export entry; `transfer_from` is the only one that names a script. */
export const EXPORT_KEYS: readonly string[] = [
  'cache',
  'container',
  'renamed_to',
  'state',
  'storage',
  'transfer_from',
  'transferred_to',
  'type',
];

const ServiceBindingSchema = z.strictObject({
  binding: z.string(),
  service: z.string(),
  entrypoint: z.string().optional(),
  environment: z.string().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
  remote: z.boolean().optional(),
});

const DurableObjectBindingSchema = z.strictObject({
  name: z.string(),
  class_name: z.string(),
  script_name: z.string().optional(),
  environment: z.string().optional(),
});

const QueueProducerSchema = z.strictObject({
  binding: z.string(),
  queue: z.string(),
  delivery_delay: z.number().optional(),
  remote: z.boolean().optional(),
});

const QueueConsumerSchema = z.strictObject({
  queue: z.string(),
  type: z.string().optional(),
  max_batch_size: z.number().optional(),
  max_batch_timeout: z.number().optional(),
  max_retries: z.number().optional(),
  dead_letter_queue: z.string().optional(),
  max_concurrency: z.number().nullable().optional(),
  visibility_timeout_ms: z.number().optional(),
  retry_delay: z.number().optional(),
});

const QueuesSchema = z.strictObject({
  producers: z.array(QueueProducerSchema).optional(),
  consumers: z.array(QueueConsumerSchema).optional(),
});

const R2BucketSchema = z.strictObject({
  binding: z.string(),
  bucket_name: z.string().optional(),
  preview_bucket_name: z.string().optional(),
  jurisdiction: z.string().optional(),
  local_dev: z.unknown().optional(),
  remote: z.boolean().optional(),
});

const WorkflowSchema = z.strictObject({
  binding: z.string(),
  name: z.string(),
  class_name: z.string(),
  script_name: z.string().optional(),
  concurrency: z.unknown().optional(),
  jurisdiction: z.string().optional(),
  default_retention: z.unknown().optional(),
  limits: z.unknown().optional(),
  schedules: z.unknown().optional(),
});

const TailConsumerSchema = z.strictObject({
  service: z.string(),
  environment: z.string().optional(),
});

const StreamingTailConsumerSchema = z.strictObject({ service: z.string() });

const DispatchOutboundSchema = z.strictObject({
  service: z.string(),
  environment: z.string().optional(),
  parameters: z.array(z.string()).optional(),
});

const DispatchNamespaceSchema = z.strictObject({
  binding: z.string(),
  namespace: z.string(),
  outbound: DispatchOutboundSchema.optional(),
  remote: z.boolean().optional(),
});

const ObservabilitySchema = z.looseObject({
  logs: z
    .looseObject({
      enabled: z.boolean().optional(),
      invocation_logs: z.boolean().optional(),
    })
    .optional(),
  traces: z.looseObject({ enabled: z.boolean().optional() }).optional(),
});

const TriggersSchema = z.looseObject({ crons: z.array(z.string()).optional() });

const SecretsStoreSecretSchema = z.strictObject({
  binding: z.string(),
  store_id: z.string(),
  secret_name: z.string(),
});

/** A Hyperdrive binding: the DB migration lease objects connect through the named ones. */
const HyperdriveBindingSchema = z.strictObject({
  binding: z.string(),
  id: z.string(),
  localConnectionString: z.string().optional(),
  remote: z.boolean().optional(),
});

/** A federated credential: the Worker's own Cloudflare identity exchanged for a provider role. */
const FederatedCredentialSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    binding: z.string(),
    provider: z.literal('aws'),
    role_arn: z.string(),
    region: z.string(),
    audience: z.string().optional(),
  }),
  z.strictObject({
    binding: z.string(),
    provider: z.literal('gcp'),
    workload_identity_provider: z.string(),
    service_account: z.string().optional(),
    scopes: z.array(z.string()).optional(),
    subject: z.string().optional(),
    target_url: z.string().optional(),
    audience: z.string().optional(),
  }),
  z.strictObject({
    binding: z.string(),
    provider: z.literal('anthropic'),
    federation_rule_id: z.string(),
    organization_id: z.string(),
    service_account_id: z.string().optional(),
    workspace_id: z.string().optional(),
    audience: z.string().optional(),
  }),
  z.strictObject({
    binding: z.string(),
    provider: z.literal('openai'),
    identity_provider_id: z.string(),
    service_account_id: z.string(),
    audience: z.string().optional(),
  }),
]);

/** An OIDC token binding: the Worker mints ID tokens for its own identity. */
const OidcTokenSchema = z.strictObject({
  binding: z.string(),
  audience: z.string(),
  alg: z.string().optional(),
});

const RouteObjectSchema = z.strictObject({
  pattern: z.string(),
  zone_id: z.string().optional(),
  zone_name: z.string().optional(),
  custom_domain: z.boolean().optional(),
  enabled: z.boolean().optional(),
  previews_enabled: z.boolean().optional(),
});

const RouteSchema = z.union([z.string().transform(pattern => ({ pattern })), RouteObjectSchema]);

const ExportSchema = z.looseObject({ transfer_from: z.string().optional() });

const TransferredClassSchema = z.strictObject({
  from: z.string(),
  from_script: z.string(),
  to: z.string(),
});

const MigrationSchema = z.strictObject({
  tag: z.string(),
  new_classes: z.array(z.string()).optional(),
  new_sqlite_classes: z.array(z.string()).optional(),
  renamed_classes: z.array(z.strictObject({ from: z.string(), to: z.string() })).optional(),
  transferred_classes: z.array(TransferredClassSchema).optional(),
  deleted_classes: z.array(z.string()).optional(),
});

/** Keys that bind another Worker, queue or bucket; the same set applies inside `previews`. */
const BINDING_SHAPE = {
  vars: z.record(z.string(), z.unknown()).optional(),
  services: z.array(ServiceBindingSchema).optional(),
  durable_objects: z.strictObject({ bindings: z.array(DurableObjectBindingSchema) }).optional(),
  queues: QueuesSchema.optional(),
  r2_buckets: z.array(R2BucketSchema).optional(),
  workflows: z.array(WorkflowSchema).optional(),
  tail_consumers: z.array(TailConsumerSchema).optional(),
  streaming_tail_consumers: z.array(StreamingTailConsumerSchema).optional(),
  dispatch_namespaces: z.array(DispatchNamespaceSchema).optional(),
  unsafe: z.unknown().optional(),
  observability: ObservabilitySchema.optional(),
  secrets_store_secrets: z.array(SecretsStoreSecretSchema).optional(),
  hyperdrive: z.array(HyperdriveBindingSchema).optional(),
  federated_credentials: z.array(FederatedCredentialSchema).optional(),
  oidc_tokens: z.array(OidcTokenSchema).optional(),
};

const ENVIRONMENT_SHAPE = {
  ...BINDING_SHAPE,
  name: z.string().optional(),
  route: RouteSchema.optional(),
  routes: z.array(RouteSchema).optional(),
  migrations: z.array(MigrationSchema).optional(),
  exports: z.record(z.string(), ExportSchema).optional(),
  triggers: TriggersSchema.optional(),
  previews: z.looseObject(BINDING_SHAPE).optional(),
};

// Loose at the block level so an unclassified key reaches the rules as a problem with its path;
// every modelled value is strict, so an unknown field inside a binding fails the parse.
const EnvironmentSchema = z.looseObject(ENVIRONMENT_SHAPE);

const WorkerConfigSchema = z.looseObject({
  ...ENVIRONMENT_SHAPE,
  env: z.record(z.string(), EnvironmentSchema).optional(),
});

const PREVIEW_KEYS = new Set([...Object.keys(BINDING_SHAPE), ...INERT_ENVIRONMENT_KEYS]);
const ENVIRONMENT_KEYS = new Set([...Object.keys(ENVIRONMENT_SHAPE), ...INERT_ENVIRONMENT_KEYS]);
const TOP_LEVEL_KEYS = new Set([...ENVIRONMENT_KEYS, ...INERT_TOP_LEVEL_KEYS, 'env']);

/**
 * The keys this module accepts at each level of a config, for the test that compares them with
 * the keys Wrangler's own schema accepts.
 */
export const CLASSIFIED_KEYS: Readonly<Record<string, readonly string[]>> = {
  environment: [...ENVIRONMENT_KEYS],
  topLevel: [...TOP_LEVEL_KEYS],
  previews: [...PREVIEW_KEYS],
  'services[]': Object.keys(ServiceBindingSchema.shape),
  'durable_objects.bindings[]': Object.keys(DurableObjectBindingSchema.shape),
  queues: Object.keys(QueuesSchema.shape),
  'queues.producers[]': Object.keys(QueueProducerSchema.shape),
  'queues.consumers[]': Object.keys(QueueConsumerSchema.shape),
  'r2_buckets[]': Object.keys(R2BucketSchema.shape),
  'workflows[]': Object.keys(WorkflowSchema.shape),
  'tail_consumers[]': Object.keys(TailConsumerSchema.shape),
  'streaming_tail_consumers[]': Object.keys(StreamingTailConsumerSchema.shape),
  'dispatch_namespaces[]': Object.keys(DispatchNamespaceSchema.shape),
  'dispatch_namespaces[].outbound': Object.keys(DispatchOutboundSchema.shape),
  'routes[]': Object.keys(RouteObjectSchema.shape),
  'migrations[]': Object.keys(MigrationSchema.shape),
  'migrations[].transferred_classes[]': Object.keys(TransferredClassSchema.shape),
  'exports.*': EXPORT_KEYS,
  'secrets_store_secrets[]': Object.keys(SecretsStoreSecretSchema.shape),
  'hyperdrive[]': Object.keys(HyperdriveBindingSchema.shape),
  'federated_credentials[]': [
    ...new Set(FederatedCredentialSchema.options.flatMap(option => Object.keys(option.shape))),
  ],
  'oidc_tokens[]': Object.keys(OidcTokenSchema.shape),
};

export type WorkerConfig = { path: string; config: z.infer<typeof WorkerConfigSchema> };

type Bindings = z.infer<z.ZodObject<typeof BINDING_SHAPE>>;
type ServiceBinding = z.infer<typeof ServiceBindingSchema>;
type Environment = z.infer<typeof EnvironmentSchema>;

type Block = {
  /** `null` for the top level, which is the production deployment. */
  env: string | null;
  /** A `previews` block: the bindings of unreviewed preview deployments of this block. */
  preview: boolean;
  where: string;
  /** The block's own `name`, as written. */
  name: string | undefined;
  /** The name the block deploys as; undefined for a preview or a config with no top-level name. */
  deployedName: string | undefined;
  unknownKeys: string[];
  bindings: Bindings;
  routes: Array<z.infer<typeof RouteSchema>>;
  migrations: Array<z.infer<typeof MigrationSchema>>;
  exports: Record<string, z.infer<typeof ExportSchema>>;
  /**
   * The observability settings the block deploys with. Wrangler inherits `observability` whole
   * into a named environment that leaves it out, so this is the block's own or the top level's.
   */
  observability: z.infer<typeof ObservabilitySchema> | undefined;
  /** The block's own `triggers`; a named environment that leaves it out inherits the top level's. */
  triggers: z.infer<typeof TriggersSchema> | undefined;
};

export function parseWorkerConfig(path: string, raw: unknown): WorkerConfig {
  const parsed = WorkerConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return { path, config: parsed.data };
}

/**
 * Every Wrangler config in the checkout that a deploy can read, tracked or untracked, test
 * fixtures included (`test/e2e/deploy/deploy-e2e-worker.sh` deploys
 * `test/e2e/wrangler.fake-llm.jsonc`).
 * Ignored files stay out: they are configs a script renders at deploy time from a tracked config
 * this scan already reads (`wrangler.runtime-generated.json`, `.wrangler/wrangler.e2e-test.jsonc`).
 */
export function workerConfigPaths(root: string): string[] {
  const listed = execFileSync(
    'git',
    [
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
      '--',
      ':(glob)**/wrangler*.json',
      ':(glob)**/wrangler*.jsonc',
      ':(glob)**/wrangler*.toml',
    ],
    { cwd: root, encoding: 'utf8' }
  );
  return [...new Set(listed.split('\0').filter(Boolean))]
    .filter(path => existsSync(join(root, path)))
    .sort();
}

/** A `wrangler.json` or `wrangler.jsonc` entry, of any file type, that the deploy job can reach. */
export type DeployConfigEntry = { path: string; directory: boolean };

/**
 * Every entry named `wrangler.json` or `wrangler.jsonc` under `services/`, by `lstat` (a broken
 * symlink and a directory count, symlinked directories are not followed), ignored or not, skipping
 * `node_modules` as the deploy job's `find` does, plus a `wrangler.json` at the repository root.
 * The deploy runs Wrangler in `services/<svc>/` with no `--config`, and Wrangler takes the first
 * `wrangler.json` there or in any parent before it looks for `wrangler.jsonc`.
 */
export function deployConfigEntries(root: string): DeployConfigEntry[] {
  const entries: DeployConfigEntry[] = [];
  const rootConfig = lstatSync(join(root, 'wrangler.json'), { throwIfNoEntry: false });
  if (rootConfig) entries.push({ path: 'wrangler.json', directory: rootConfig.isDirectory() });
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const path = `${dir}/${entry.name}`;
      if (/^wrangler\.jsonc?$/.test(entry.name)) {
        entries.push({ path, directory: entry.isDirectory() });
      }
      if (entry.isDirectory()) walk(path);
    }
  };
  walk('services');
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** An entry the deploy job's `find` lists: a `wrangler.jsonc` file outside `test/fixtures`. */
export function isDeployedWorkerConfig({ path, directory }: DeployConfigEntry): boolean {
  return !directory && /(^|\/)wrangler\.jsonc$/.test(path) && !/(^|\/)test\/fixtures\//.test(path);
}

export function deployedWorkerConfigPaths(root: string): string[] {
  return deployConfigEntries(root)
    .filter(isDeployedWorkerConfig)
    .map(entry => entry.path);
}

/** Deploy configs whose top level may leave Logpush off, by exact path, with date and item. */
export const LOGPUSH_EXCEPTIONS: ReadonlyMap<string, string> = new Map([
  [
    'services/uts/wrangler.jsonc',
    '2026-12-11, B4-43: Workers Trace Events Logpush ignores redact_query_string and exports raw OAuth callback codes',
  ],
]);

/**
 * Wrangler inherits a top-level `logpush` into a named environment that leaves it out, so each raw
 * block sets `true` itself. An exception waives only its top level.
 */
export function logpushProblems({ path, config }: WorkerConfig): string[] {
  const blocks = Object.entries(config.env ?? {}).map(([env, block]) => ({
    where: `env.${env}`,
    logpush: block.logpush,
  }));
  if (!LOGPUSH_EXCEPTIONS.has(path)) {
    blocks.unshift({ where: 'top level', logpush: config.logpush });
  }
  return blocks
    .filter(({ logpush }) => logpush !== true)
    .map(({ where, logpush }) => {
      const value = logpush === undefined ? 'missing' : JSON.stringify(logpush);
      return `${path} ${where} logpush: ${value}, must be true`;
    });
}

/** Every path the index tracks: a symlink is one entry, whatever it points at. */
export function trackedPaths(root: string): string[] {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return [...new Set(listed.split('\0').filter(Boolean))].sort();
}

function blockOf(
  where: string,
  env: string | null,
  block: Environment,
  allowed: ReadonlySet<string>,
  deployedName: string | undefined,
  inheritedObservability: z.infer<typeof ObservabilitySchema> | undefined
): Block[] {
  const observability = block.observability ?? inheritedObservability;
  const own: Block = {
    env,
    preview: false,
    where,
    name: block.name,
    deployedName,
    unknownKeys: Object.keys(block).filter(key => !allowed.has(key)),
    bindings: block,
    routes: [...(block.route === undefined ? [] : [block.route]), ...(block.routes ?? [])],
    migrations: block.migrations ?? [],
    exports: block.exports ?? {},
    observability,
    triggers: block.triggers,
  };
  if (block.previews === undefined) return [own];
  const preview: Block = {
    env,
    preview: true,
    where: `${where} previews`,
    name: undefined,
    deployedName: undefined,
    unknownKeys: Object.keys(block.previews).filter(key => !PREVIEW_KEYS.has(key)),
    bindings: block.previews,
    routes: [],
    migrations: [],
    exports: {},
    observability: block.previews.observability ?? observability,
    triggers: undefined,
  };
  return [own, preview];
}

function blocksOf({ path, config }: WorkerConfig): Block[] {
  // Wrangler inherits neither bindings nor vars into a named environment, so each block stands on
  // its own; an absent `name` deploys as `<top-level name>-<env>`.
  return [
    ...blockOf(
      `${path} (top level)`,
      null,
      config,
      TOP_LEVEL_KEYS,
      config.name,
      config.observability
    ),
    ...Object.entries(config.env ?? {}).flatMap(([env, block]) =>
      blockOf(
        `${path} (env.${env})`,
        env,
        block,
        ENVIRONMENT_KEYS,
        block.name ?? (config.name === undefined ? undefined : `${config.name}-${env}`),
        config.observability
      )
    ),
  ];
}

type BindingCallersByEntrypoint = Readonly<Record<string, readonly string[]>>;

const WEBHOOK_RUNTIME_ADMISSION_WORKLOADS =
  STS_SCOPE_WORKLOADS[STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION.scope];

const BINDING_PROP_RECEIVERS: Readonly<Record<string, BindingCallersByEntrypoint>> = {
  'cloudflare-webhook-agent-ingest': {
    WebhookRuntimeAdmission: WEBHOOK_RUNTIME_ADMISSION_WORKLOADS,
  },
  'security-auto-analysis': { '': ['cloud-agent-next'] },
  'session-ingest': { SessionIngestRPC: ['cloud-agent-next'] },
  'cloud-agent-next': {
    '': ['cloudflare-webhook-agent-ingest', 'security-auto-analysis'],
  },
};

type BindingEdge = {
  caller: string;
  binding: string;
  service: string;
  entrypoint?: string;
  envs: readonly (string | null)[];
};

const BINDING_EDGES: readonly BindingEdge[] = [
  ...WEBHOOK_RUNTIME_ADMISSION_WORKLOADS.map((caller): BindingEdge => ({
    caller,
    binding: 'WEBHOOK_RUNTIME_ADMISSION',
    service: 'cloudflare-webhook-agent-ingest',
    entrypoint: 'WebhookRuntimeAdmission',
    envs: [null],
  })),
  {
    caller: 'cloud-agent-next',
    binding: 'SECURITY_AUTO_ANALYSIS',
    service: 'security-auto-analysis',
    envs: [null],
  },
  {
    caller: 'cloud-agent-next',
    binding: 'SESSION_INGEST',
    service: 'session-ingest',
    entrypoint: 'SessionIngestRPC',
    envs: [null, 'dev'],
  },
];

const BindingPropsSchema = z.strictObject({ caller: z.string() });

const DEPLOYED_CONFIG = /^services\/[^/]+\/wrangler\.jsonc$/;

/** Every deployed name of a scoped receiver, each mapped to the receiver's top-level name. */
function bindingReceivers(configs: readonly WorkerConfig[]): ReadonlyMap<string, string> {
  const receivers = new Map(Object.keys(BINDING_PROP_RECEIVERS).map(name => [name, name]));
  for (const worker of configs) {
    const receiver = worker.config.name;
    if (!DEPLOYED_CONFIG.test(worker.path) || receiver === undefined) continue;
    if (!Object.hasOwn(BINDING_PROP_RECEIVERS, receiver)) continue;
    for (const block of blocksOf(worker)) {
      if (block.deployedName !== undefined) receivers.set(block.deployedName, receiver);
    }
  }
  return receivers;
}

function serviceBindingCallerProblems(
  worker: WorkerConfig,
  blocks: readonly Block[],
  receivers: ReadonlyMap<string, string>
): string[] {
  if (!DEPLOYED_CONFIG.test(worker.path)) return [];
  const caller = worker.config.name;
  const problems: string[] = [];
  for (const block of blocks) {
    for (const binding of block.bindings.services ?? []) {
      const receiver = receivers.get(binding.service);
      if (receiver === undefined || binding.props === undefined) continue;
      const entrypoints = BINDING_PROP_RECEIVERS[receiver];
      const entrypoint = binding.entrypoint ?? '';
      const allowed =
        entrypoints && Object.hasOwn(entrypoints, entrypoint) ? entrypoints[entrypoint] : undefined;
      const where = `${block.where}: ${binding.binding}`;
      const props = BindingPropsSchema.safeParse(binding.props);
      if (block.preview) {
        problems.push(`${where}: a preview may not set service binding caller props`);
      } else if (!props.success) {
        problems.push(`${where}: props must contain exactly caller`);
      } else if (binding.service !== receiver) {
        problems.push(`${where}: caller props may bind only ${receiver}, not ${binding.service}`);
      } else if (props.data.caller !== caller) {
        problems.push(`${where}: props.caller must match its top-level name ${caller}`);
      } else if (!allowed?.includes(props.data.caller)) {
        problems.push(`${where}: caller ${props.data.caller} is not allowed by ${binding.service}`);
      }
    }
  }

  for (const edge of BINDING_EDGES) {
    if (edge.caller !== caller) continue;
    const matchesEdge = (binding: ServiceBinding) =>
      binding.binding === edge.binding ||
      (receivers.get(binding.service) === edge.service &&
        (binding.entrypoint === edge.entrypoint ||
          !BINDING_EDGES.some(
            candidate =>
              candidate.service === edge.service && candidate.entrypoint === binding.entrypoint
          )));
    for (const env of edge.envs) {
      const block = blocks.find(candidate => !candidate.preview && candidate.env === env);
      const matching = block?.bindings.services?.filter(matchesEdge);
      const binding = matching?.[0];
      if (
        matching?.length !== 1 ||
        binding?.binding !== edge.binding ||
        binding.service !== edge.service ||
        binding.entrypoint !== edge.entrypoint ||
        binding.environment !== undefined ||
        binding.props?.caller !== caller
      ) {
        const where = block?.where ?? `${worker.path} (env.${env})`;
        problems.push(`${where}: ${edge.binding} must bind ${edge.service} as ${caller}`);
      }
    }
    for (const block of blocks) {
      if (!block.preview && edge.envs.includes(block.env)) continue;
      if (block.bindings.services?.some(matchesEdge)) {
        problems.push(`${block.where}: ${edge.binding} is not required or permitted in this block`);
      }
    }
  }
  return problems;
}

function stsBindingProblems(
  caller: string | undefined,
  block: Block,
  binding: ServiceBinding,
  workerBindingPolicies: ReadonlyMap<string, Policy>
): string[] {
  const where = `${block.where}: ${binding.binding}`;
  if (block.preview) {
    return [`${where} binds ${binding.service}; a preview runs unreviewed code and binds no STS`];
  }
  const problems: string[] = [];
  // Cloud Agent's dev block runs against the local issuer and its separate policy.
  const localCloudAgent =
    caller === 'cloud-agent-next' &&
    block.env === 'dev' &&
    block.bindings.vars?.STS_ISSUER === LOCAL_STS_ISSUER;
  const expected = localCloudAgent ? 'sts-local' : block.env === null ? 'sts' : `sts-${block.env}`;
  if (binding.entrypoint !== STS_ENTRYPOINT) {
    problems.push(
      `${where} binds ${binding.service} at entrypoint ${binding.entrypoint ?? '(default)'}; only ${STS_ENTRYPOINT} is public`
    );
  }
  if (binding.environment !== undefined) {
    problems.push(
      `${where} names service environment ${binding.environment}; bind the deployed name ${expected}`
    );
  }
  if (binding.service !== expected) {
    problems.push(`${where} binds ${binding.service}; this block must bind ${expected}`);
  }
  if (!STS_DEPLOYMENTS.has(expected)) {
    problems.push(
      `${block.where}: STS does not deploy ${expected}, so env ${block.env} cannot bind it`
    );
  }
  if (caller === undefined) {
    problems.push(`${block.where}: a config with no top-level name binds STS`);
    return problems;
  }
  if (binding.props?.caller !== caller) {
    problems.push(
      `${where} sets props.caller ${JSON.stringify(binding.props?.caller)}; expected the top-level name ${caller}`
    );
  }
  const policy = workerBindingPolicies.get(caller);
  const served = STS_DEPLOYMENTS.get(binding.service);
  if (localCloudAgent) {
    if (!localWorkloads['cloud-agent-next']?.scopes.includes('uts:pats.lookup')) {
      problems.push(`${where}: the local policy must allow unified PAT lookup`);
    }
  } else if (policy === undefined) {
    problems.push(`${block.where}: caller ${caller} has no worker-binding policy`);
  } else if (
    served !== undefined &&
    served !== 'development' &&
    !policy.environments.includes(served)
  ) {
    problems.push(
      `${block.where}: policy ${caller} does not list ${served}, which ${binding.service} serves`
    );
  }
  return problems;
}

/** The account's one Secrets Store; production and non-production secrets share it by suffix. */
const PRODUCTION_SECRETS_STORE = '342a86d9e3a94da698e82d0c6e2a36f0';
const NON_PRODUCTION_SECRET = /_(DEV|DEVELOPMENT|LOCAL|TEST)$/;

/**
 * Settings that keep a secret-holding Worker's material out of places STS does not control: the
 * Worker that holds secrets (STS, the relay, or any config that binds STS) records no traces,
 * since a trace keeps outbound URLs (a Slack webhook URL is a secret) and Durable Object SQL
 * bindings (STS writes its webhook secret through one). A non-production block of a config that
 * binds STS reads no production secret from the shared Secrets Store and runs no production
 * schedule, so an accidental `wrangler deploy --env local` cannot act as production.
 */
function secretHolderProblems(
  blocks: readonly Block[],
  bindsSts: boolean,
  productionCrons: readonly string[]
): string[] {
  const problems: string[] = [];
  for (const block of blocks) {
    const traces = block.observability?.traces?.enabled;
    if (traces !== false) {
      problems.push(
        `${block.where}: observability.traces.enabled resolves to ${String(traces)}; it must be false, as a trace records outbound URLs and Durable Object SQL bindings`
      );
    }
    if (!bindsSts || (block.env === null && !block.preview)) continue;
    for (const secret of block.bindings.secrets_store_secrets ?? []) {
      if (
        secret.store_id === PRODUCTION_SECRETS_STORE &&
        !NON_PRODUCTION_SECRET.test(secret.secret_name)
      ) {
        problems.push(
          `${block.where}: ${secret.binding} reads ${secret.secret_name} from the production Secrets Store; a non-production block reads only a _DEV, _DEVELOPMENT, _LOCAL or _TEST secret there`
        );
      }
    }
    if (block.preview || productionCrons.length === 0) continue;
    const crons = block.triggers?.crons;
    if (crons === undefined) {
      problems.push(
        `${block.where} inherits the production crons ${JSON.stringify(productionCrons)}; set triggers.crons to []`
      );
    } else if (crons.length > 0) {
      problems.push(
        `${block.where} sets triggers.crons ${JSON.stringify(crons)}; only production may run schedules, so set []`
      );
    }
  }
  return problems;
}

function grantProblem(
  grants: readonly Grant[],
  worker: string | undefined,
  resource: string,
  what: string
): string[] {
  if (
    grants.some(([granted, grantedResource]) => granted === worker && grantedResource === resource)
  ) {
    return [];
  }
  const allowed = grants.filter(([, granted]) => granted === resource).map(([name]) => name);
  return [`${what}; ${allowed.length > 0 ? `only ${allowed.join(', ')} may` : 'no Worker may'}`];
}

/**
 * A queue message carries no producer identity, so the audit relay takes the producer from the
 * queue a batch arrives on: an STS queue may carry only `sts:<env>:` streams with STS sources, and
 * a UTS queue only the 8 `uts:<env>:` shard streams with UTS sources. That holds only while each
 * audit queue has exactly one producer per environment, which these grants enforce. A foreign
 * consumer (or dead-letter target) would take batches from the relay.
 */
function auditQueueProblems(block: Block): string[] {
  const worker = block.deployedName;
  const { producers = [], consumers = [] } = block.bindings.queues ?? {};
  const problems: string[] = [];
  for (const { binding, queue } of producers) {
    if (binding === C4_WEB_BINDING || queue.startsWith(C4_PREFIX)) {
      const what = `${block.where}: ${binding} produces to ${queue}`;
      if (binding !== C4_WEB_BINDING) problems.push(`${what}; must bind as ${C4_WEB_BINDING}`);
      problems.push(...grantProblem(C4_WEB_PRODUCERS, worker, queue, what));
      continue;
    }
    if (!isAuditQueueName(queue)) continue;
    problems.push(
      ...grantProblem(
        AUDIT_QUEUE_PRODUCERS,
        worker,
        queue,
        `${block.where}: ${binding} produces to ${queue}`
      )
    );
  }
  for (const { queue, dead_letter_queue: deadLetter } of consumers) {
    if (queue.startsWith(C4_PREFIX) || deadLetter?.startsWith(C4_PREFIX)) {
      problems.push(
        ...grantProblem(C4_CONSUMERS, worker, queue, `${block.where} consumes ${queue}`)
      );
      const expected = isAuditDeadLetterQueue(queue) ? undefined : auditDeadLetterQueue(queue);
      if (deadLetter !== expected || !queue.startsWith(C4_PREFIX)) {
        problems.push(`${block.where}: ${queue} must use only its own C4 dead-letter queue`);
      }
      continue;
    }
    if (isAuditQueueName(queue)) {
      problems.push(
        ...grantProblem(AUDIT_QUEUE_CONSUMERS, worker, queue, `${block.where} consumes ${queue}`)
      );
    }
    if (deadLetter !== undefined && isAuditQueueName(deadLetter)) {
      problems.push(
        ...grantProblem(
          AUDIT_QUEUE_DEAD_LETTERS,
          worker,
          deadLetter,
          `${block.where} dead-letters ${queue} into ${deadLetter}`
        )
      );
    }
    if (
      isInternalReadProxyAuditQueueName(queue) ||
      (deadLetter !== undefined && isInternalReadProxyAuditQueueName(deadLetter))
    ) {
      const expectedDlq = isAuditDeadLetterQueue(queue) ? undefined : auditDeadLetterQueue(queue);
      if (!isInternalReadProxyAuditQueueName(queue) || deadLetter !== expectedDlq) {
        problems.push(
          `${block.where}: ${queue} must use only its own internal-read-proxy dead-letter queue`
        );
      }
    }
  }
  return problems;
}

function archiveBucketProblems(block: Block): string[] {
  const problems: string[] = [];
  for (const bucket of block.bindings.r2_buckets ?? []) {
    for (const [field, name] of [
      ['bucket_name', bucket.bucket_name],
      ['preview_bucket_name', bucket.preview_bucket_name],
    ] as const) {
      if (name === undefined || !isArchiveBucket(name)) continue;
      const what = `${block.where}: ${bucket.binding} names ${name} in ${field}`;
      const refused = grantProblem(AUDIT_ARCHIVE_BUCKETS, block.deployedName, name, what);
      problems.push(...refused);
      if (
        refused.length === 0 &&
        EU_ARCHIVE_BUCKETS.includes(name) &&
        bucket.jurisdiction !== 'eu'
      ) {
        problems.push(
          `${what} without jurisdiction eu; only the EU bucket exists and carries the lock rules`
        );
      }
    }
  }
  return problems;
}

/** References that reach into another Worker's classes or handlers rather than its public entrypoint. */
function internalReferenceProblems(block: Block): string[] {
  const { bindings } = block;
  const references: Array<[what: string, target: string | undefined]> = [
    ...(bindings.workflows ?? []).map((workflow): [string, string | undefined] => [
      `workflow ${workflow.binding} script_name`,
      workflow.script_name,
    ]),
    ...[...(bindings.tail_consumers ?? []), ...(bindings.streaming_tail_consumers ?? [])].map(
      (consumer): [string, string] => ['a tail consumer', consumer.service]
    ),
    ...(bindings.dispatch_namespaces ?? []).map((namespace): [string, string | undefined] => [
      `dispatch namespace ${namespace.binding} outbound`,
      namespace.outbound?.service,
    ]),
    ...block.migrations.flatMap(migration =>
      (migration.transferred_classes ?? []).map((transfer): [string, string] => [
        `migration ${migration.tag} transferred_classes ${transfer.from} from_script`,
        transfer.from_script,
      ])
    ),
  ];
  const problems = references
    .filter((reference): reference is [string, string] => {
      const target = reference[1];
      return target !== undefined && isInternalName(target);
    })
    .map(
      ([what, target]) =>
        `${block.where}: ${what} names ${target}; its classes and handlers are internal`
    );
  for (const object of bindings.durable_objects?.bindings ?? []) {
    const script = object.script_name;
    // A cross-script Durable Object binding into sts or uts (any deployment of either) calls
    // that Worker's exported objects directly, past every HTTP/OIDC/policy check: no other
    // Worker's config may hold one. A self-reference names this block's own deployment.
    if (
      script !== undefined &&
      script !== block.deployedName &&
      (isInternalName(script) || isUtsName(script))
    ) {
      problems.push(
        `${block.where}: ${object.name} binds Durable Object class ${object.class_name} of ${script}; its Durable Objects are internal`
      );
    }
  }
  for (const hd of bindings.hyperdrive ?? []) {
    const normalizedId = hd.id.toLowerCase();
    if (
      Object.hasOwn(RESERVED_HYPERDRIVE_IDS, normalizedId) &&
      (block.deployedName === undefined ||
        DEPLOYMENT_OWNERS.get(block.deployedName) !== RESERVED_HYPERDRIVE_IDS[normalizedId])
    ) {
      problems.push(
        `${block.where}: hyperdrive ${hd.binding} binds reserved id ${hd.id}, which only ${RESERVED_HYPERDRIVE_IDS[normalizedId]} may use`
      );
    }
  }
  for (const [name, entry] of Object.entries(block.exports)) {
    for (const key of Object.keys(entry).filter(key => !EXPORT_KEYS.includes(key))) {
      problems.push(`${block.where}: export ${name} has unmodelled key ${key}`);
    }
    const from = entry.transfer_from;
    if (from !== undefined && from.split(/[^a-z0-9-]+/).some(isInternalName)) {
      problems.push(
        `${block.where}: export ${name} transfer_from names ${from}; its classes and handlers are internal`
      );
    }
  }
  return problems;
}

function routeProblems(block: Block, owner: string | undefined): string[] {
  const problems: string[] = [];
  for (const { pattern } of block.routes) {
    const host = pattern.replace(/^[a-z*]+:\/\//, '').split('/')[0];
    for (const [internal, internalOwner] of INTERNAL_HOSTS) {
      const covers =
        host === internal || (host.startsWith('*') && internal.endsWith(host.slice(1)));
      if (covers && owner !== internalOwner) {
        problems.push(
          `${block.where}: route ${pattern} covers ${internal}, which only the ${internalOwner} config serves`
        );
      }
    }
  }
  return problems;
}

/**
 * Federated credentials and OIDC tokens carry the Worker's production identity, and Wrangler
 * inherits neither into a named environment. Only the top level of a deployed config may bind them:
 * a preview runs unreviewed code, and a named env, dev, test or fixture config is not production.
 */
function identityBindingProblems(path: string, block: Block): string[] {
  const production =
    !block.preview &&
    block.env === null &&
    isDeployedWorkerConfig({ path, directory: false }) &&
    !/(^|\/)test\//.test(path);
  if (production) return [];
  return [
    ...(block.bindings.federated_credentials ?? []).map(
      credential =>
        `${block.where}: federated credential ${credential.binding} binds a Worker identity outside the top level of a deployed wrangler.jsonc`
    ),
    ...(block.bindings.oidc_tokens ?? []).map(
      token =>
        `${block.where}: OIDC token ${token.binding} binds a Worker identity outside the top level of a deployed wrangler.jsonc`
    ),
  ];
}

/** A preview binds no STS, so only the deployed blocks count. */
function bindsStsAnywhere(blocks: readonly Block[]): boolean {
  return blocks.some(
    block =>
      !block.preview && (block.bindings.services ?? []).some(binding => isStsName(binding.service))
  );
}

/**
 * Problems with how the repository's Worker configs reach STS and the audit relay. The only way in
 * is a `SecretsBroker` service binding whose `props.caller` names the binding Worker. STS trusts
 * `props` because only a deploy in the account can set them (design 6.4), so these rules keep one
 * config from claiming another Worker's caller name, from reaching another environment's STS, and
 * from reaching an internal class, audit queue, archive bucket or hostname directly.
 */
export function workerConfigProblems(
  configs: readonly WorkerConfig[],
  policies: readonly Policy[]
): string[] {
  const problems: string[] = [];
  const workerBindingPolicies = new Map(
    policies
      .filter(policy => policy.identity.kind === 'worker-binding')
      .map(policy => [policy.workload, policy])
  );

  const pathsByName = new Map<string, string[]>();
  for (const { path, config } of configs) {
    if (config.name === undefined) continue;
    pathsByName.set(config.name, [...(pathsByName.get(config.name) ?? []), path]);
  }
  for (const [name, paths] of pathsByName) {
    if (paths.length > 1) problems.push(`top-level name ${name} is shared by ${paths.join(', ')}`);
  }

  const receivers = bindingReceivers(configs);
  for (const worker of configs) {
    const caller = worker.config.name;
    const blocks = blocksOf(worker);
    problems.push(...serviceBindingCallerProblems(worker, blocks, receivers));
    const bindsSts = bindsStsAnywhere(blocks);
    for (const block of blocks) {
      for (const key of block.unknownKeys) {
        problems.push(
          `${block.where}: unmodelled key ${key}; classify it in test/repo/worker-configs.ts`
        );
      }
      if (block.bindings.unsafe !== undefined) {
        problems.push(`${block.where}: unsafe is refused; no rule here can read its bindings`);
      }
      const owner = DEPLOYMENT_OWNERS.get(block.deployedName ?? '');
      if (owner !== undefined && caller !== owner) {
        problems.push(
          `${block.where} deploys as ${block.deployedName}, which only the ${owner} config deploys`
        );
      }
      const deployedName = block.deployedName ?? '';
      const external =
        EXTERNAL_WORKLOADS.get(deployedName) ?? EXTERNAL_DEPLOYMENT_NAMES.get(deployedName);
      if (external !== undefined) {
        problems.push(
          `${block.where} deploys as ${block.deployedName}, whose config lives in ${external}`
        );
      }
      problems.push(...routeProblems(block, caller));
      problems.push(...internalReferenceProblems(block));
      problems.push(...auditQueueProblems(block));
      problems.push(...archiveBucketProblems(block));
      problems.push(...identityBindingProblems(worker.path, block));
      if (!worker.path.startsWith('services/sts/')) {
        for (const object of block.bindings.durable_objects?.bindings ?? []) {
          if (STS_CLASS_NAMES.includes(object.class_name)) {
            problems.push(
              `${block.where}: ${object.name} binds Durable Object class ${object.class_name}, which only STS defines and binds`
            );
          }
        }
      }
      for (const binding of block.bindings.services ?? []) {
        if (isAuditRelayName(binding.service)) {
          problems.push(
            `${block.where}: ${binding.binding} binds ${binding.service}; no Worker binds the audit relay`
          );
        } else if (isStsName(binding.service)) {
          problems.push(...stsBindingProblems(caller, block, binding, workerBindingPolicies));
        }
      }
    }
    if (caller === 'sts' || caller === 'audit-relay' || bindsSts) {
      problems.push(...secretHolderProblems(blocks, bindsSts, worker.config.triggers?.crons ?? []));
    }
    // `props.caller` is the top-level name in every block, so every block of a config that binds
    // STS must deploy as that Worker: the top level as itself, each env block as `<name>-<env>`.
    if (!bindsSts || caller === undefined) continue;
    for (const block of blocks) {
      if (
        block.env !== null &&
        block.name !== undefined &&
        block.name !== `${caller}-${block.env}`
      ) {
        problems.push(
          `${block.where} deploys as ${block.name}; a config that binds STS as ${caller} names it ${caller}-${block.env} or leaves it out`
        );
      }
    }
  }
  return problems;
}

/**
 * Problems with the deployment lists above: the one STS config must deploy exactly STS_DEPLOYMENTS
 * with matching `STS_ENVIRONMENT` vars, and an audit-relay config, once the repository has one,
 * exactly AUDIT_RELAY_DEPLOYMENTS.
 */
export function internalWorkerProblems(configs: readonly WorkerConfig[]): string[] {
  const problems: string[] = [];
  const deployments = (worker: WorkerConfig) => blocksOf(worker).filter(block => !block.preview);
  const sts = configs.filter(({ config }) => config.name === 'sts');
  if (sts.length !== 1) problems.push(`expected one config named sts, found ${sts.length}`);
  const expectedSts = [...STS_DEPLOYMENTS]
    .map(([name, environment]) => `${name}=${environment}`)
    .sort()
    .join(', ');
  for (const worker of sts) {
    const deployed = deployments(worker)
      .map(block => `${block.deployedName}=${String(block.bindings.vars?.STS_ENVIRONMENT)}`)
      .sort()
      .join(', ');
    if (deployed !== expectedSts) {
      problems.push(`${worker.path} deploys ${deployed}; STS_DEPLOYMENTS lists ${expectedSts}`);
    }
  }
  const expectedRelay = [...AUDIT_RELAY_DEPLOYMENTS].sort().join(', ');
  for (const worker of configs.filter(({ config }) => config.name === 'audit-relay')) {
    const deployed = deployments(worker)
      .map(block => String(block.deployedName))
      .sort()
      .join(', ');
    if (deployed !== expectedRelay) {
      problems.push(
        `${worker.path} deploys ${deployed}; AUDIT_RELAY_DEPLOYMENTS lists ${expectedRelay}`
      );
    }
  }
  return problems;
}

const PRIMARY_SUPABASE_REF = (() => {
  const source = readFileSync(
    join(repoRoot, 'packages/web-shared/src/lib/read-replicas.ts'),
    'utf8'
  );
  const match = /^export const PRIMARY_SUPABASE_REF = '([^']+)';$/m.exec(source);
  if (match?.[1] === undefined) {
    throw new Error(
      'PRIMARY_SUPABASE_REF is missing from packages/web-shared/src/lib/read-replicas.ts'
    );
  }
  return match[1];
})();
const UTS_PRODUCTION_PROJECT_REF = productionMigrationTarget.projectRef;
const productionDbHost = (projectRef: string) => `db.${projectRef}.supabase.co`;

/**
 * Problems with the vars of each STS deployment block: Wrangler inherits no vars into an env
 * block, and `readConfig` refuses every request when one is missing or malformed (a bad kid in
 * `TOKEN_SIGNING_KIDS_REVOKED`, say), so each block must pass `EnvVarsSchema` on its own, and its
 * `STS_ISSUER` must be the issuer verifiers expect for its environment (`STS_ISSUERS`), or the
 * local block's own loopback issuer, which only a local run serves. Each
 * `DB_MIGRATION_LEASE_TARGETS` Hyperdrive binding must exist in the same block, and production's
 * app and UTS targets must resolve to their canonical hosts; production's `GITHUB_APP_RELAY_URL`
 * must equal the URL derived from the relay's deploy config and shared path prefix. The STS test
 * config's lease targets
 * must parse with `DbMigrationLeaseTargetsSchema` and reference no production project ref.
 */
export function stsVarProblems(configs: readonly WorkerConfig[]): string[] {
  const problems: string[] = [];
  for (const worker of configs.filter(({ config }) => config.name === 'sts')) {
    for (const block of blocksOf(worker).filter(candidate => !candidate.preview)) {
      const vars = EnvVarsSchema.safeParse(block.bindings.vars ?? {});
      if (!vars.success) {
        problems.push(`${block.where}: vars do not pass EnvVarsSchema: ${vars.error.message}`);
        continue;
      }
      const expected =
        block.env === 'local' ? LOCAL_STS_ISSUER : STS_ISSUERS[vars.data.STS_ENVIRONMENT];
      if (vars.data.STS_ISSUER !== expected) {
        problems.push(
          `${block.where}: STS_ISSUER is ${vars.data.STS_ISSUER}, expected ${expected}`
        );
      }
      const hyperdrive = new Set((block.bindings.hyperdrive ?? []).map(entry => entry.binding));
      for (const [targetName, targetConfig] of Object.entries(
        vars.data.DB_MIGRATION_LEASE_TARGETS
      )) {
        if (targetConfig?.mode === 'hyperdrive' && !hyperdrive.has(targetConfig.binding)) {
          problems.push(
            `${block.where}: DB_MIGRATION_LEASE_TARGETS.${targetName} names ${targetConfig.binding}, which is no Hyperdrive binding of this block`
          );
        }
      }
      if (block.env === null) {
        if (vars.data.GITHUB_APP_RELAY_URL !== GITHUB_APP_RELAY_PRODUCTION_URL) {
          problems.push(
            `${block.where}: GITHUB_APP_RELAY_URL is ${vars.data.GITHUB_APP_RELAY_URL}, expected ${GITHUB_APP_RELAY_PRODUCTION_URL}`
          );
        }
        for (const [targetName, expectedHost] of [
          ['app', productionDbHost(PRIMARY_SUPABASE_REF)],
          ['uts', productionDbHost(UTS_PRODUCTION_PROJECT_REF)],
        ] as const) {
          const targetConfig = vars.data.DB_MIGRATION_LEASE_TARGETS[targetName];
          if (targetConfig === undefined) {
            problems.push(`${block.where}: DB_MIGRATION_LEASE_TARGETS.${targetName} is required`);
            continue;
          }
          const { host } = resolveMigrationClientEndpoint(targetConfig);
          if (host !== expectedHost) {
            problems.push(
              `${block.where}: DB_MIGRATION_LEASE_TARGETS.${targetName} resolves to ${host}, expected ${expectedHost}`
            );
          }
        }
      }
    }
  }
  for (const worker of configs.filter(({ config }) => config.name === 'sts-test')) {
    for (const block of blocksOf(worker).filter(candidate => !candidate.preview)) {
      const parsed = DbMigrationLeaseTargetsSchema.safeParse(
        block.bindings.vars?.DB_MIGRATION_LEASE_TARGETS
      );
      if (!parsed.success) {
        problems.push(
          `${block.where}: DB_MIGRATION_LEASE_TARGETS is invalid: ${parsed.error.message}`
        );
        continue;
      }
      for (const [targetName, targetConfig] of Object.entries(parsed.data)) {
        if (targetConfig === undefined) continue;
        const hosts =
          targetConfig.mode === 'hyperdrive'
            ? [targetConfig.clientHost]
            : [targetConfig.host, targetConfig.clientHost];
        for (const host of hosts) {
          if (
            host !== undefined &&
            (host.includes(PRIMARY_SUPABASE_REF) || host.includes(UTS_PRODUCTION_PROJECT_REF))
          ) {
            problems.push(
              `${block.where}: DB_MIGRATION_LEASE_TARGETS.${targetName} references a production Supabase project ref in ${host}`
            );
          }
        }
      }
    }
  }
  return problems;
}

/**
 * Problems with the audit relay's production OIDC token audience: Wrangler requires `audience` to
 * be a literal, so it repeats `INFISICAL_AUDIT_URL` and `INFISICAL_AUDIT_IDENTITY_ID` instead of
 * deriving them at deploy time. They must stay equal to the audience the runtime exchanges the
 * token for, normalized the same way the runtime reads them.
 */
export function auditRelayOidcProblems(configs: readonly WorkerConfig[]): string[] {
  const problems: string[] = [];
  for (const worker of configs.filter(({ config }) => config.name === 'audit-relay')) {
    for (const block of blocksOf(worker).filter(
      candidate => !candidate.preview && candidate.env === null
    )) {
      const rawUrl = block.bindings.vars?.INFISICAL_AUDIT_URL;
      const rawIdentity = block.bindings.vars?.INFISICAL_AUDIT_IDENTITY_ID;
      let normalizedUrl: string | null = null;
      let normalizedIdentity: string | null = null;
      if (typeof rawUrl === 'string' && rawUrl.trim() !== '') {
        normalizedUrl = normalizeManagerBaseUrl(rawUrl);
      } else {
        problems.push(`${block.where}: INFISICAL_AUDIT_URL must be a non-empty string`);
      }
      if (typeof rawIdentity === 'string' && rawIdentity.trim() !== '') {
        normalizedIdentity = normalizeManagerIdentityId(rawIdentity);
      } else {
        problems.push(`${block.where}: INFISICAL_AUDIT_IDENTITY_ID must be a non-empty string`);
      }
      const tokens = (block.bindings.oidc_tokens ?? []).filter(
        token => token.binding === 'INFISICAL_AUDIT_OIDC'
      );
      if (tokens.length !== 1) {
        problems.push(
          `${block.where}: expected exactly one oidc_tokens entry with binding INFISICAL_AUDIT_OIDC, found ${tokens.length}`
        );
        continue;
      }
      if (normalizedUrl === null || normalizedIdentity === null) continue;
      const expected = managerLoginAudience(normalizedUrl, normalizedIdentity);
      if (tokens[0].audience !== expected) {
        problems.push(
          `${block.where}: INFISICAL_AUDIT_OIDC audience is ${tokens[0].audience}, expected ${expected}`
        );
      }
    }
  }
  return problems;
}

/**
 * Problems with the worker-binding policies: each one's workload is a config here that binds STS
 * under that top-level name, or is listed in EXTERNAL_WORKLOADS, so a policy whose Worker lives in
 * another repository is always one the deploy-name rule above protects. Every listed external
 * workload has a worker-binding policy.
 */
export function workerBindingPolicyProblems(
  configs: readonly WorkerConfig[],
  policies: readonly Policy[]
): string[] {
  const problems: string[] = [];
  const workloads = policies
    .filter(policy => policy.identity.kind === 'worker-binding')
    .map(policy => policy.workload);
  for (const workload of workloads) {
    if (EXTERNAL_WORKLOADS.has(workload)) continue;
    // STS mints its own service tokens in-process without a service binding to itself.
    if (workload === 'sts' && configs.some(worker => worker.config.name === 'sts')) continue;
    const bindsHere = configs.some(worker =>
      blocksOf(worker).some(
        block =>
          !block.preview &&
          (block.bindings.services ?? []).some(
            binding =>
              isStsName(binding.service) &&
              worker.config.name === workload &&
              binding.props?.caller === workload
          )
      )
    );
    if (!bindsHere) {
      problems.push(
        `policy ${workload} has no config here that binds STS as ${workload}; list it in EXTERNAL_WORKLOADS if another repository holds its config`
      );
    }
  }
  for (const [workload, repository] of EXTERNAL_WORKLOADS) {
    if (!workloads.includes(workload)) {
      problems.push(
        `EXTERNAL_WORKLOADS lists ${workload} (${repository}), which has no worker-binding policy`
      );
    }
  }
  return problems;
}
