import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUDIT_QUEUES, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  FEED_DEPLOYMENTS,
  UTS_ENDPOINTS,
  UTS_FEED_READER_ENTRYPOINT,
  UTS_FEED_READS_ENTRYPOINT,
  UTS_MINT_DEPLOYMENTS,
  UTS_SIGNER_KEYS_ENTRYPOINT,
  UTS_WIDGET_GRANT_READS_ENTRYPOINT,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import {
  CLOUDFLARE_ACCOUNT_ID,
  HYPERDRIVE_CONFIG_IDS,
  IMPORT_HYPERDRIVE_CONFIG_IDS,
  OPERATOR_HYPERDRIVE_CONFIG_IDS,
} from '../../src/rotation/config';
import { compatibilityOf, sameCompatibilityFlags } from '../../scripts/wrangler-compat';

export const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

/**
 * The two UTS Workers' configs; the mint Worker's development config, which only `wrangler dev`
 * runs; and the test configs, which run only in the Workers test pool.
 */
export const MINT_CONFIG = 'services/uts/wrangler.jsonc';
export const MINT_DEV_CONFIG = 'services/uts/wrangler.dev.jsonc';
export const MINT_TEST_CONFIG = 'services/uts/wrangler.test.jsonc';
export const FEED_CONFIG = 'services/uts-feed/wrangler.jsonc';
export const FEED_TEST_CONFIG = 'services/uts-feed/wrangler.test.jsonc';
export const FEED_E2E_CONFIG = 'services/uts-feed/test/fixtures/e2e/wrangler.jsonc';
const SESSION_SYNC_CONFIG = 'services/session-sync/wrangler.jsonc';
const UTS_CONFIGS = new Set([
  MINT_CONFIG,
  MINT_DEV_CONFIG,
  MINT_TEST_CONFIG,
  FEED_CONFIG,
  FEED_TEST_CONFIG,
]);

/** The one name each test config deploys as, in the Workers test pool only. */
const TEST_CONFIG_NAMES: ReadonlyMap<string, string> = new Map([
  [MINT_TEST_CONFIG, 'uts-test'],
  [FEED_TEST_CONFIG, 'uts-feed-test'],
]);

/**
 * Every UTS Durable Object class and the configs that alone may bind it. Only the mint Worker
 * binds the feed objects, so only it writes feed entries; the feed Worker reads them through the
 * mint Worker's `FeedReads` entrypoint (design 5.7).
 */
export const UTS_DURABLE_OBJECT_CLASSES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['UtsSignerDO', new Set([MINT_CONFIG, MINT_DEV_CONFIG, MINT_TEST_CONFIG])],
  ['UtsKeySetDO', new Set([MINT_CONFIG, MINT_DEV_CONFIG, MINT_TEST_CONFIG])],
  ['UtsFeedDO', new Set([MINT_CONFIG, MINT_DEV_CONFIG, MINT_TEST_CONFIG])],
  ['UtsAuditRelayDO', new Set([MINT_CONFIG, MINT_DEV_CONFIG, MINT_TEST_CONFIG])],
  ['UtsManagerAuthDO', new Set([MINT_CONFIG, MINT_DEV_CONFIG, MINT_TEST_CONFIG])],
]);

/** The mint Worker entrypoints the feed Worker binds, each once per block. */
export const MINT_ENTRYPOINTS: readonly string[] = [
  UTS_SIGNER_KEYS_ENTRYPOINT,
  UTS_FEED_READS_ENTRYPOINT,
  UTS_WIDGET_GRANT_READS_ENTRYPOINT,
];

/** The one mint entrypoint a ticket-taking service binds; it answers `redeem` and nothing else. */
export const TICKET_REDEEMER_ENTRYPOINT = 'TicketRedeemer';

/** The binding name the Cloud Agent Worker reads the redeemer from (`Env.UTS_TICKET_REDEEMER`). */
export const TICKET_REDEEMER_BINDING = 'UTS_TICKET_REDEEMER';

/**
 * The configs that bind `TicketRedeemer`, with the mint deployment each Wrangler block binds and
 * the caller it names; the caller is listed in `TICKET_REDEEMERS` (src/tickets/routes.ts) for the
 * same environment. Each listed block binds it exactly once as `TICKET_REDEEMER_BINDING`, since
 * the Worker refuses every UTS ticket without it; a block not listed here binds no redeemer.
 */
export const TICKET_REDEEMER_BINDINGS: ReadonlyMap<
  string,
  ReadonlyMap<string | null, { service: string; caller: string }>
> = new Map([
  [
    'services/cloud-agent-next/wrangler.jsonc',
    new Map([
      [null, { service: UTS_MINT_DEPLOYMENTS.production, caller: 'cloud-agent-next' }],
      ['dev', { service: UTS_MINT_DEPLOYMENTS.development, caller: 'cloud-agent-next' }],
    ]),
  ],
]);

const FEED_DEPLOYMENT_NAMES = new Set(Object.values(FEED_DEPLOYMENTS));

/** The placement region of the identity store's primary (Frankfurt). */
export const MINT_PLACEMENT_REGION = 'aws:eu-central-1';

/** The entry every deployed mint block runs. */
const MINT_DEPLOYED_ENTRY = 'src/index.ts';

/** The development entry, which adds the local signing route; only `MINT_DEV_CONFIG` runs it. */
const MINT_DEV_ENTRY = 'src/dev-index.ts';
const MINT_DEV_ENTRY_PATH = join(dirname(MINT_CONFIG), MINT_DEV_ENTRY);

/**
 * The development config's build command. Wrangler runs it before `dev`, `deploy` and
 * `versions upload`, with `WRANGLER_COMMAND` set to the command, so it fails all but `dev`.
 */
export const MINT_DEV_BUILD_COMMAND =
  'test "$WRANGLER_COMMAND" = dev || { echo \'wrangler.dev.jsonc runs only under wrangler dev; deploy wrangler.jsonc\' >&2; exit 1; }';

/** Environment names in Wrangler (`env.<name>`) for each UTS environment; null is the top level. */
const WRANGLER_ENVIRONMENTS: ReadonlyMap<string | null, UtsEnvironment> = new Map([
  [null, 'production'],
  ['local', 'development'],
]);

/** The UTS audit queue of each environment; only the mint Worker of that environment sends to it. */
const UTS_AUDIT_QUEUES: Readonly<Record<UtsEnvironment, string>> = {
  production: AUDIT_QUEUES.uts.production,
  development: AUDIT_QUEUES.uts.development,
};

/**
 * The identity store's deployed Hyperdrive configs (README "Deploys"). Each deployed block binds
 * exactly these, never a local connection string.
 */
export const IDENTITY_STORE_HYPERDRIVE: Readonly<
  Record<'production', Readonly<Record<string, string>>>
> = {
  production: {
    IDENTITY_STORE: HYPERDRIVE_CONFIG_IDS.production.app,
    IDENTITY_STORE_PAT: HYPERDRIVE_CONFIG_IDS.production.pat,
    IDENTITY_STORE_IMPORT: IMPORT_HYPERDRIVE_CONFIG_IDS.production,
    IDENTITY_STORE_REPLICA: HYPERDRIVE_CONFIG_IDS.production.reader,
    IDENTITY_STORE_OPERATOR: OPERATOR_HYPERDRIVE_CONFIG_IDS.production,
  },
};

// Prefix match, wider than the deployment lists on purpose: a name that only looks like UTS
// fails here instead of slipping past an exact-name list.
const isUtsName = (name: string) => name === 'uts' || name.startsWith('uts-');
const isFeedName = (name: string) => name === 'uts-feed' || name.startsWith('uts-feed-');
const isMintName = (name: string) => isUtsName(name) && !isFeedName(name);

const UTS_HOSTS = new Set(
  Object.values(UTS_ENDPOINTS).flatMap(({ issuer, feedOrigin }) => [
    new URL(issuer).hostname,
    new URL(feedOrigin).hostname,
  ])
);

const ServiceBindingSchema = z.looseObject({
  binding: z.string(),
  service: z.string(),
  entrypoint: z.string().optional(),
  environment: z.string().optional(),
  props: z.record(z.string(), z.unknown()).optional(),
});
type ServiceBinding = z.infer<typeof ServiceBindingSchema>;

const ScriptReferenceSchema = z.looseObject({ script_name: z.string().optional() });
const ServiceReferenceSchema = z.looseObject({ service: z.string() });

const RouteSchema = z.union([
  z.string().transform(pattern => ({ pattern })),
  z.looseObject({ pattern: z.string() }),
]);

/**
 * Only the members these rules read; Wrangler validates the rest at deploy, and the STS
 * repository check (services/sts/test/repo) classifies every key.
 */
const BindingsShape = {
  vars: z.record(z.string(), z.unknown()).optional(),
  services: z.array(ServiceBindingSchema).optional(),
  hyperdrive: z
    .array(
      z.looseObject({
        binding: z.string(),
        id: z.string(),
        localConnectionString: z.string().optional(),
      })
    )
    .optional(),
  queues: z
    .looseObject({
      producers: z.array(z.looseObject({ binding: z.string(), queue: z.string() })).optional(),
    })
    .optional(),
  durable_objects: z
    .looseObject({
      bindings: z.array(
        z.looseObject({
          name: z.string(),
          class_name: z.string(),
          script_name: z.string().optional(),
        })
      ),
    })
    .optional(),
  workflows: z.array(ScriptReferenceSchema).optional(),
  tail_consumers: z.array(ServiceReferenceSchema).optional(),
  streaming_tail_consumers: z.array(ServiceReferenceSchema).optional(),
  dispatch_namespaces: z
    .array(z.looseObject({ outbound: ServiceReferenceSchema.optional() }))
    .optional(),
  observability: z
    .looseObject({
      head_sampling_rate: z.number().optional(),
      logs: z
        .looseObject({
          head_sampling_rate: z.number().optional(),
          destinations: z.array(z.string()).optional(),
        })
        .optional(),
      traces: z.looseObject({ enabled: z.boolean().optional() }).optional(),
      redact_query_string: z.boolean().optional(),
    })
    .optional(),
};

const EnvironmentSchema = z.looseObject({
  ...BindingsShape,
  name: z.string().optional(),
  account_id: z.string().optional(),
  main: z.string().optional(),
  compatibility_date: z.string().optional(),
  compatibility_flags: z.array(z.string()).optional(),
  build: z.looseObject({ command: z.string().optional() }).optional(),
  workers_dev: z.boolean().optional(),
  preview_urls: z.boolean().optional(),
  logpush: z.boolean().optional(),
  route: RouteSchema.optional(),
  routes: z.array(RouteSchema).optional(),
  placement: z
    .looseObject({ region: z.string().optional(), mode: z.string().optional() })
    .optional(),
  migrations: z
    .array(
      z.looseObject({
        transferred_classes: z.array(z.looseObject({ from_script: z.string() })).optional(),
      })
    )
    .optional(),
  exports: z.record(z.string(), z.looseObject({ transfer_from: z.string().optional() })).optional(),
  previews: z.looseObject(BindingsShape).optional(),
});

const WorkerConfigSchema = EnvironmentSchema.extend({
  env: z.record(z.string(), EnvironmentSchema).optional(),
});

export type WorkerConfig = { path: string; config: z.infer<typeof WorkerConfigSchema> };
type Environment = z.infer<typeof EnvironmentSchema>;
type Bindings = z.infer<z.ZodObject<typeof BindingsShape>>;

type Block = {
  where: string;
  /** Wrangler environment name; null for the top level, which is production. */
  env: string | null;
  preview: boolean;
  /** The name the block deploys as; undefined for a preview or a config without a name. */
  deployedName: string | undefined;
  bindings: Bindings;
  block: Environment | null;
  /** Wrangler inherits `observability` and `placement` into an env block that leaves them out. */
  tracesEnabled: boolean | undefined;
  placementRegion: string | undefined;
};

export function parseWorkerConfig(path: string, raw: unknown): WorkerConfig {
  const parsed = WorkerConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return { path, config: parsed.data };
}

/** Every Wrangler config in the checkout, tracked or untracked, test fixtures included. */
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

function blocksOf({ path, config }: WorkerConfig): Block[] {
  const blocks: Block[] = [];
  const add = (env: string | null, block: Environment) => {
    const where = `${path} (${env === null ? 'top level' : `env.${env}`})`;
    const deployedName =
      env === null
        ? block.name
        : (block.name ?? (config.name === undefined ? undefined : `${config.name}-${env}`));
    const tracesEnabled = (block.observability ?? config.observability)?.traces?.enabled;
    const placementRegion = (block.placement ?? config.placement)?.region;
    blocks.push({
      where,
      env,
      preview: false,
      deployedName,
      bindings: block,
      block,
      tracesEnabled,
      placementRegion,
    });
    if (block.previews !== undefined) {
      blocks.push({
        where: `${where} previews`,
        env,
        preview: true,
        deployedName: undefined,
        bindings: block.previews,
        block: null,
        tracesEnabled: (block.previews.observability ?? block.observability ?? config.observability)
          ?.traces?.enabled,
        placementRegion: undefined,
      });
    }
  };
  add(null, config);
  for (const [env, block] of Object.entries(config.env ?? {})) add(env, block);
  return blocks;
}

/** Script names a block reaches other than through a service binding. */
function scriptReferences(block: Block): Array<[what: string, script: string]> {
  const { bindings } = block;
  const references: Array<[string, string | undefined]> = [
    ...(bindings.durable_objects?.bindings ?? []).map((object): [string, string | undefined] => [
      `Durable Object binding ${object.name}`,
      object.script_name,
    ]),
    ...(bindings.workflows ?? []).map((workflow): [string, string | undefined] => [
      'a workflow',
      workflow.script_name,
    ]),
    ...[...(bindings.tail_consumers ?? []), ...(bindings.streaming_tail_consumers ?? [])].map(
      (consumer): [string, string] => ['a tail consumer', consumer.service]
    ),
    ...(bindings.dispatch_namespaces ?? []).map((namespace): [string, string | undefined] => [
      'a dispatch namespace outbound',
      namespace.outbound?.service,
    ]),
    ...(block.block?.migrations ?? []).flatMap(migration =>
      (migration.transferred_classes ?? []).map((transfer): [string, string] => [
        'a migration transferred_classes',
        transfer.from_script,
      ])
    ),
    ...Object.entries(block.block?.exports ?? {}).map(
      ([name, entry]): [string, string | undefined] => [
        `export ${name} transfer_from`,
        entry.transfer_from,
      ]
    ),
  ];
  return references.filter(
    (reference): reference is [string, string] => reference[1] !== undefined
  );
}

function durableObjectProblems(path: string, block: Block): string[] {
  const problems: string[] = [];
  for (const object of block.bindings.durable_objects?.bindings ?? []) {
    const owners = UTS_DURABLE_OBJECT_CLASSES.get(object.class_name);
    if (owners !== undefined && !owners.has(path)) {
      problems.push(
        `${block.where}: ${object.name} names UTS Durable Object class ${object.class_name}; only ${[...owners].join(', ')} may`
      );
    }
  }
  if (UTS_CONFIGS.has(path)) return problems;
  for (const [what, script] of scriptReferences(block)) {
    if (isUtsName(script)) {
      problems.push(
        `${block.where}: ${what} names ${script}; UTS classes and handlers are internal`
      );
    }
  }
  return problems;
}

/**
 * The `SignerKeys` and `FeedReads` entrypoints answer one caller per environment: the feed
 * Worker, whose bindings name the mint deployment of its own environment at those named
 * entrypoints and carry its own deployed name as `props.caller`. The mint Worker's test config
 * binds itself. Session Sync separately binds only `TicketRedeemer` in production and local, and a
 * config in `TICKET_REDEEMER_BINDINGS` binds `TicketRedeemer` exactly as listed. Nothing else
 * binds the mint Worker, at any entrypoint.
 */
function mintBindingProblems(path: string, block: Block, binding: ServiceBinding): string[] {
  const where = `${block.where}: ${binding.binding}`;
  if (path === MINT_TEST_CONFIG && binding.service === block.deployedName) return [];
  if (path === SESSION_SYNC_CONFIG) {
    const deployment =
      block.env === null
        ? { service: UTS_MINT_DEPLOYMENTS.production, caller: 'session-sync' }
        : block.env === 'local'
          ? { service: UTS_MINT_DEPLOYMENTS.development, caller: 'session-sync-local' }
          : undefined;
    if (
      deployment &&
      !block.preview &&
      block.deployedName === deployment.caller &&
      binding.binding === 'UTS_TICKETS' &&
      binding.service === deployment.service &&
      binding.entrypoint === 'TicketRedeemer' &&
      binding.environment === undefined &&
      binding.props?.caller === deployment.caller &&
      Object.keys(binding.props).length === 1
    ) {
      return [];
    }
    return [`${where} is not the Session Sync TicketRedeemer binding for this block`];
  }
  if (binding.entrypoint === TICKET_REDEEMER_ENTRYPOINT) {
    return ticketRedeemerProblems(path, block, binding);
  }
  if (path !== FEED_CONFIG) {
    return [`${where} binds the UTS mint Worker ${binding.service}; only the feed Worker may`];
  }
  if (block.preview) return [`${where} binds ${binding.service}; a preview runs unreviewed code`];
  const environment = WRANGLER_ENVIRONMENTS.get(block.env);
  if (environment === undefined) return [`${where}: env.${block.env} is not a UTS environment`];
  const problems: string[] = [];
  if (binding.service !== UTS_MINT_DEPLOYMENTS[environment]) {
    problems.push(
      `${where} binds ${binding.service}; this block must bind ${UTS_MINT_DEPLOYMENTS[environment]}`
    );
  }
  if (binding.entrypoint === undefined || !MINT_ENTRYPOINTS.includes(binding.entrypoint)) {
    problems.push(
      `${where} binds entrypoint ${binding.entrypoint ?? '(default)'}; bind ${MINT_ENTRYPOINTS.join(' or ')}`
    );
  }
  if (binding.environment !== undefined) {
    problems.push(
      `${where} names service environment ${binding.environment}; bind the deployed name`
    );
  }
  const caller = binding.props?.caller;
  if (caller !== block.deployedName || caller !== FEED_DEPLOYMENTS[environment]) {
    problems.push(
      `${where} sets props.caller ${JSON.stringify(caller)}; expected ${FEED_DEPLOYMENTS[environment]}, the block's own deployed name`
    );
  }
  return problems;
}

function ticketRedeemerProblems(path: string, block: Block, binding: ServiceBinding): string[] {
  const where = `${block.where}: ${binding.binding}`;
  const expected = block.preview ? undefined : TICKET_REDEEMER_BINDINGS.get(path)?.get(block.env);
  if (expected === undefined) {
    return [`${where} binds the UTS mint Worker ${binding.service}; only the feed Worker may`];
  }
  const problems: string[] = [];
  if (binding.binding !== TICKET_REDEEMER_BINDING) {
    problems.push(`${where} binds TicketRedeemer; name the binding ${TICKET_REDEEMER_BINDING}`);
  }
  if (binding.service !== expected.service) {
    problems.push(`${where} binds ${binding.service}; this block must bind ${expected.service}`);
  }
  if (binding.environment !== undefined) {
    problems.push(
      `${where} names service environment ${binding.environment}; bind the deployed name`
    );
  }
  if (binding.props?.caller !== expected.caller || Object.keys(binding.props ?? {}).length !== 1) {
    problems.push(
      `${where} sets props ${JSON.stringify(binding.props)}; expected exactly {"caller":${JSON.stringify(expected.caller)}}`
    );
  }
  return problems;
}

/**
 * Each block `TICKET_REDEEMER_BINDINGS` lists binds `TICKET_REDEEMER_BINDING` exactly once, and to
 * the UTS mint Worker: `mintBindingProblems` then holds it to the listed deployment, the
 * `TicketRedeemer` entrypoint and the exact props. A binding of that name to any other service
 * (a feed Worker or an unrelated one) is refused here, since no other rule reads it.
 */
function ticketRedeemerPresenceProblems(worker: WorkerConfig): string[] {
  const listed = TICKET_REDEEMER_BINDINGS.get(worker.path);
  if (listed === undefined) return [];
  const blocks = blocksOf(worker).filter(block => !block.preview);
  return [...listed].flatMap(([env, expected]) => {
    const where = `${worker.path} (${env === null ? 'top level' : `env.${env}`})`;
    const block = blocks.find(candidate => candidate.env === env);
    const bound = (block?.bindings.services ?? []).filter(
      binding => binding.binding === TICKET_REDEEMER_BINDING
    );
    const [binding] = bound;
    if (bound.length !== 1 || binding === undefined) {
      return [`${where}: binds ${TICKET_REDEEMER_BINDING} ${bound.length} times; expected once`];
    }
    return isMintName(binding.service)
      ? []
      : [
          `${where}: ${TICKET_REDEEMER_BINDING} binds ${binding.service}; bind ${expected.service} at ${TICKET_REDEEMER_ENTRYPOINT}`,
        ];
  });
}

/**
 * A Worker verifier reads the revocation feed through the feed Worker's `FeedReader` entrypoint,
 * bound by a feed deployment's name with its own deployed name as `props.caller`, so no reader
 * poses as another (design 5.6). The feed Worker's test config binds itself; the UTS Workers do
 * not read the feed this way, and no preview does.
 */
function feedReaderProblems(path: string, block: Block, binding: ServiceBinding): string[] {
  const where = `${block.where}: ${binding.binding}`;
  if (path === FEED_TEST_CONFIG && binding.service === block.deployedName) return [];
  if (UTS_CONFIGS.has(path)) return [`${where} binds the feed Worker; a UTS Worker does not`];
  if (block.preview) return [`${where} binds ${binding.service}; a preview runs unreviewed code`];
  const problems: string[] = [];
  if (!FEED_DEPLOYMENT_NAMES.has(binding.service)) {
    problems.push(`${where} binds ${binding.service}, which is not a feed Worker deployment`);
  }
  if (binding.entrypoint !== UTS_FEED_READER_ENTRYPOINT) {
    problems.push(
      `${where} binds entrypoint ${binding.entrypoint ?? '(default)'}; bind ${UTS_FEED_READER_ENTRYPOINT}`
    );
  }
  if (binding.environment !== undefined) {
    problems.push(
      `${where} names service environment ${binding.environment}; bind the deployed name`
    );
  }
  const caller = binding.props?.caller;
  if (block.deployedName === undefined || caller !== block.deployedName) {
    problems.push(
      `${where} sets props.caller ${JSON.stringify(caller)}; expected the block's own deployed name`
    );
  }
  return problems;
}

function serviceBindingProblems(path: string, block: Block): string[] {
  return (block.bindings.services ?? []).flatMap(binding => {
    if (
      isMintName(binding.service) ||
      (path === SESSION_SYNC_CONFIG && binding.binding === 'UTS_TICKETS')
    ) {
      return mintBindingProblems(path, block, binding);
    }
    if (isFeedName(binding.service)) return feedReaderProblems(path, block, binding);
    return [];
  });
}

function routeProblems(path: string, block: Block): string[] {
  if (path === MINT_CONFIG || path === FEED_CONFIG) return [];
  const routes = [
    ...(block.block?.route === undefined ? [] : [block.block.route]),
    ...(block.block?.routes ?? []),
  ];
  return routes
    .map(({ pattern }) => pattern.replace(/^[a-z*]+:\/\//, '').split('/')[0])
    .filter(host =>
      [...UTS_HOSTS].some(
        uts => host === uts || (host.startsWith('*') && uts.endsWith(host.slice(1)))
      )
    )
    .map(host => `${block.where}: route ${host} covers a UTS hostname`);
}

/**
 * Problems with how the repository's Worker configs reach UTS (design 5.7): only the mint Worker
 * binds the signer objects, only the feed Worker binds the mint Worker, no other config deploys
 * under a UTS name or routes a UTS hostname, no config reaches a UTS class or handler by script
 * name, and only the development config runs the development entry.
 */
export function workerConfigProblems(configs: readonly WorkerConfig[]): string[] {
  const problems: string[] = [];
  for (const worker of configs) {
    problems.push(...ticketRedeemerPresenceProblems(worker));
    for (const block of blocksOf(worker)) {
      problems.push(...durableObjectProblems(worker.path, block));
      problems.push(...serviceBindingProblems(worker.path, block));
      problems.push(...routeProblems(worker.path, block));
      if (
        !UTS_CONFIGS.has(worker.path) &&
        block.deployedName !== undefined &&
        isUtsName(block.deployedName)
      ) {
        problems.push(
          `${block.where} deploys as ${block.deployedName}; only the UTS configs deploy UTS names`
        );
      }
      const main = block.preview ? undefined : (block.block?.main ?? worker.config.main);
      if (
        worker.path !== MINT_DEV_CONFIG &&
        main !== undefined &&
        join(dirname(worker.path), main) === MINT_DEV_ENTRY_PATH
      ) {
        problems.push(
          `${block.where} runs ${MINT_DEV_ENTRY_PATH}; only ${MINT_DEV_CONFIG} may, and it cannot deploy`
        );
      }
    }
  }
  return problems;
}

/** What one UTS config deploys: its blocks as `<deployed name>=<UTS_ENVIRONMENT>`. */
function deployments(worker: WorkerConfig): string {
  return blocksOf(worker)
    .filter(block => !block.preview)
    .map(block => `${String(block.deployedName)}=${String(block.bindings.vars?.UTS_ENVIRONMENT)}`)
    .sort()
    .join(', ');
}

function expectedDeployments(
  names: Readonly<Record<UtsEnvironment, string>>,
  environments: readonly UtsEnvironment[]
): string {
  return environments
    .map(environment => `${names[environment]}=${environment}`)
    .sort()
    .join(', ');
}

/** A mint block produces only to its own environment's UTS audit queue. */
function auditQueueProblems(
  where: string,
  bindings: Bindings,
  environment: UtsEnvironment
): string[] {
  const produced = (bindings.queues?.producers ?? [])
    .map(producer => `${producer.binding}=${producer.queue}`)
    .join(', ');
  const expected = `AUDIT_QUEUE=${UTS_AUDIT_QUEUES[environment]}`;
  return produced === expected
    ? []
    : [`${where}: produces to ${produced || 'nothing'}; expected ${expected}`];
}

function hyperdriveProblems(
  where: string,
  bindings: Bindings,
  environment: 'production'
): string[] {
  const bound = (bindings.hyperdrive ?? [])
    .map(config =>
      config.localConnectionString === undefined
        ? `${config.binding}=${config.id}`
        : `${config.binding}=${config.id} with a local connection string`
    )
    .sort()
    .join(', ');
  const expected = Object.entries(IDENTITY_STORE_HYPERDRIVE[environment])
    .map(([binding, id]) => `${binding}=${id}`)
    .sort()
    .join(', ');
  return bound === expected
    ? []
    : [`${where}: binds Hyperdrive ${bound || 'nothing'}; expected ${expected}`];
}

/** The STS deployment whose bundle each deployed mint block reads. */
const STS_SERVICES = { production: 'sts' } as const;

/** A deployed mint block keeps login rotation separate from runtime secret access. */
function stsBindingProblems(
  where: string,
  bindings: Bindings,
  environment: 'production'
): string[] {
  const expectedBindings = [{ name: 'STS', caller: 'uts' }];
  return expectedBindings.flatMap(({ name, caller }) => {
    const bound = (bindings.services ?? [])
      .filter(binding => binding.binding === name)
      .map(
        binding =>
          `${binding.service}/${binding.entrypoint ?? '(default)'}/${String(binding.props?.caller)}`
      )
      .join(', ');
    const expected = `${STS_SERVICES[environment]}/SecretsBroker/${caller}`;
    return bound === expected
      ? []
      : [`${where}: binds ${name} as ${bound || 'nothing'}; expected ${expected}`];
  });
}

/** Problems with the development config; `utsConfigProblems` lists its rules. */
function devConfigProblems(dev: WorkerConfig): string[] {
  const { config } = dev;
  const problems: string[] = [];
  const deployed = deployments(dev);
  const expected = expectedDeployments(UTS_MINT_DEPLOYMENTS, ['development']);
  if (deployed !== expected) {
    problems.push(`${MINT_DEV_CONFIG} deploys ${deployed}; expected ${expected}`);
  }
  if (config.main !== MINT_DEV_ENTRY) {
    problems.push(`${MINT_DEV_CONFIG}: main is ${String(config.main)}; expected ${MINT_DEV_ENTRY}`);
  }
  if (config.build?.command !== MINT_DEV_BUILD_COMMAND) {
    problems.push(
      `${MINT_DEV_CONFIG}: build.command must be the command that fails every Wrangler command but dev`
    );
  }
  if (config.workers_dev !== false) problems.push(`${MINT_DEV_CONFIG}: workers_dev must be false`);
  if (config.preview_urls !== false)
    problems.push(`${MINT_DEV_CONFIG}: preview_urls must be false`);
  if (config.route !== undefined || (config.routes ?? []).length > 0) {
    problems.push(`${MINT_DEV_CONFIG}: the development config has no routes`);
  }
  problems.push(...auditQueueProblems(MINT_DEV_CONFIG, config, 'development'));
  const expectedHyperdrive = {
    IDENTITY_STORE: HYPERDRIVE_CONFIG_IDS.development.app,
    IDENTITY_STORE_PAT: HYPERDRIVE_CONFIG_IDS.development.pat,
    IDENTITY_STORE_IMPORT: IMPORT_HYPERDRIVE_CONFIG_IDS.development,
    IDENTITY_STORE_REPLICA: HYPERDRIVE_CONFIG_IDS.development.reader,
  };
  const boundHyperdrive = (config.hyperdrive ?? [])
    .map(({ binding, id }) => `${binding}=${id}`)
    .sort()
    .join(', ');
  const expectedBoundHyperdrive = Object.entries(expectedHyperdrive)
    .map(([binding, id]) => `${binding}=${id}`)
    .sort()
    .join(', ');
  if (boundHyperdrive !== expectedBoundHyperdrive) {
    problems.push(
      `${MINT_DEV_CONFIG}: binds Hyperdrive ${boundHyperdrive || 'nothing'}; expected ${expectedBoundHyperdrive}`
    );
  }
  return problems;
}

/**
 * The feed Worker's STS issuer in one block: `STS_URL`, when set, is the STS issuer of the block's
 * own environment, so a deployed block can never accept another environment's service tokens. The
 * local block alone may name the loopback stand-in its end-to-end runs serve, never a deployed one.
 */
function feedHttpsProblems(block: Block): string[] {
  const problems: string[] = [];
  const vars = block.bindings.vars ?? {};
  const stsUrl = vars.STS_URL;
  const environment = WRANGLER_ENVIRONMENTS.get(block.env);
  if (
    stsUrl !== undefined &&
    (environment === undefined ||
      typeof stsUrl !== 'string' ||
      !stsUrlAccepted(block, environment, stsUrl))
  ) {
    problems.push(
      `${block.where}: STS_URL is ${JSON.stringify(vars.STS_URL)}; it must be the STS issuer of ${String(environment)}, or the local block's loopback stand-in`
    );
  }
  return problems;
}

/** A bare loopback origin, the stand-in issuer of the local end-to-end runs. */
const LOOPBACK_STS_URL = z.url({ protocol: /^http$/, hostname: /^(localhost|127\.0\.0\.1)$/ });

/**
 * Whether `stsUrl` is the STS issuer of `environment` (the local block's is the one `sts-local`
 * serves), or the local block's loopback stand-in.
 */
function stsUrlAccepted(block: Block, environment: UtsEnvironment, stsUrl: string): boolean {
  if (stsUrl === STS_ISSUERS[environment]) return true;
  if (block.env !== 'local') return false;
  const loopback = LOOPBACK_STS_URL.safeParse(stsUrl);
  return loopback.success && new URL(loopback.data).origin === stsUrl;
}

/**
 * The configs that run the jose verification path: every mint Worker config, and the feed
 * Worker's, which verifies STS tokens for its HTTPS feed (`@kilocode/verify`). The rule below
 * covers only these: asserted repo-wide it would fail Workers that reach jose through a package
 * with an older date, such as services/ai-attribution, which is not this rule's subject.
 */
const JOSE_CONFIGS: ReadonlySet<string> = new Set([
  MINT_CONFIG,
  MINT_DEV_CONFIG,
  MINT_TEST_CONFIG,
  FEED_CONFIG,
  FEED_TEST_CONFIG,
]);

/**
 * The first compatibility date that carries workerd's fix for jose's verification path: jose's
 * `verifyCompact` returns a promise it does not await, so a verification error is briefly
 * unhandled and workerd reported it as a duplicate unhandled rejection although the caller caught
 * it (panva/jose#892). The flag below is the default from this date on.
 */
export const JOSE_UNHANDLED_REJECTION_DATE = '2026-03-03';

/** The flag that fixes that report; workerd refuses it at or above `JOSE_UNHANDLED_REJECTION_DATE`. */
export const JOSE_UNHANDLED_REJECTION_FLAG = 'unhandled_rejection_after_microtask_checkpoint';

/**
 * A jose-verifying config lists the flag exactly when its date is before the fix, so the Worker
 * behaves the same whether or not the date carries it: before `JOSE_UNHANDLED_REJECTION_DATE` the
 * flag is what keeps a caught verification failure from surfacing as an unhandled rejection, and
 * from that date on the flag is the default, listed or not, and workerd refuses an explicit listing.
 */
function joseCompatibilityProblems({ path, config }: WorkerConfig): string[] {
  const problems: string[] = [];
  for (const block of blocksOf({ path, config })) {
    const { date, flags } = compatibilityOf(config, block.block);
    const listed = flags.includes(JOSE_UNHANDLED_REJECTION_FLAG);
    if (date === undefined) {
      problems.push(
        `${block.where}: compatibility_date resolves to undefined; set one, so the ${JOSE_UNHANDLED_REJECTION_FLAG} rule for jose's verification errors applies (panva/jose#892)`
      );
    } else if (date < JOSE_UNHANDLED_REJECTION_DATE) {
      if (!listed) {
        problems.push(
          `${block.where}: compatibility_date ${date} is before ${JOSE_UNHANDLED_REJECTION_DATE}, so compatibility_flags must list ${JOSE_UNHANDLED_REJECTION_FLAG} (panva/jose#892)`
        );
      }
    } else if (listed) {
      problems.push(
        `${block.where}: compatibility_date ${date} is ${JOSE_UNHANDLED_REJECTION_DATE} or later, where ${JOSE_UNHANDLED_REJECTION_FLAG} is the default and workerd refuses the listing; drop it (panva/jose#892)`
      );
    }
  }
  return problems;
}

/**
 * Problems with the feed Worker's runtime compatibility settings across its configs. Wrangler JSONC
 * configs inherit only within a file, so the production config's top level is the canonical source
 * of truth, and every non-preview block of the production, test, and end-to-end fixture configs
 * resolves the same `compatibility_date` and `compatibility_flags` multiset as that top level. An
 * env block that omits either inherits its own file's top level, as Wrangler does.
 */
export function feedCompatibilityParityProblems(configs: readonly WorkerConfig[]): string[] {
  const byPath = new Map(configs.map(worker => [worker.path, worker]));
  const feed = byPath.get(FEED_CONFIG);
  if (feed === undefined) return [`${FEED_CONFIG} is missing`];
  const baseline = compatibilityOf(feed.config, null);
  const problems: string[] = [];
  if (baseline.date === undefined) {
    problems.push(
      `${FEED_CONFIG} (top level): compatibility_date resolves to undefined; set one, so it can be the feed Worker's canonical compatibility date`
    );
  }
  for (const path of [FEED_CONFIG, FEED_TEST_CONFIG, FEED_E2E_CONFIG]) {
    const worker = byPath.get(path);
    if (worker === undefined) {
      if (path !== FEED_CONFIG) problems.push(`${path} is missing`);
      continue;
    }
    for (const block of blocksOf(worker)) {
      if (block.preview) continue;
      const { date, flags } = compatibilityOf(worker.config, block.block);
      if (baseline.date !== undefined && date !== baseline.date) {
        problems.push(
          `${block.where}: compatibility_date resolves to ${String(date)}; expected ${baseline.date} from ${FEED_CONFIG} (top level)`
        );
      }
      if (!sameCompatibilityFlags(flags, baseline.flags)) {
        problems.push(
          `${block.where}: compatibility_flags resolves to ${JSON.stringify(flags)}; expected ${JSON.stringify(baseline.flags)} from ${FEED_CONFIG} (top level)`
        );
      }
    }
  }
  return problems;
}

/**
 * The largest head sample of the feed Worker's logs: each HTTPS feed read is one invocation, so the
 * approved log budget allows 1 to 5 percent of them.
 */
export const FEED_MAX_LOG_SAMPLING_RATE = 0.05;

/**
 * Problems inside the UTS Workers' own configs: each deployed config deploys exactly its names
 * with matching `UTS_ENVIRONMENT`; every block keeps traces off, since the signer and feed objects
 * hold private keys, and sets no `SECRETS_SOURCE`, since no code reads that var and setting it
 * could only look like a rollback to the legacy Worker secrets, which is a revert instead; every
 * mint block of `wrangler.jsonc` runs the deployed entry, keeps its objects in the `eu`
 * jurisdiction, places its fetch handler next to the identity store, keeps query strings (a
 * provider callback's authorization code) out of its logs, and binds its own environment's STS as
 * caller `uts`;
 * the development config is one block that runs the development entry under the development name,
 * unrouted, behind the build command that fails every command but `dev`; the feed Worker runs
 * without placement, binds no Durable Object, binds each mint entrypoint once, keeps at most a
 * `FEED_MAX_LOG_SAMPLING_RATE` head sample of its logs, and names the STS issuer of its own
 * environment, the local block alone naming its loopback stand-in; and every jose-verifying config
 * lists
 * `unhandled_rejection_after_microtask_checkpoint` exactly when its compatibility date is before
 * 2026-03-03, the date the flag became workerd's default (jose#892).
 */
export function utsConfigProblems(configs: readonly WorkerConfig[]): string[] {
  const problems: string[] = [];
  const byPath = new Map(configs.map(worker => [worker.path, worker]));
  for (const path of UTS_CONFIGS) {
    const worker = byPath.get(path);
    if (worker === undefined) {
      problems.push(`${path} is missing`);
      continue;
    }
    if (JOSE_CONFIGS.has(path)) problems.push(...joseCompatibilityProblems(worker));
    for (const block of blocksOf(worker)) {
      if (block.tracesEnabled !== false) {
        problems.push(
          `${block.where}: observability.traces.enabled resolves to ${String(block.tracesEnabled)}; it must be false`
        );
      }
      if (block.preview) problems.push(`${block.where}: a UTS Worker has no preview deployments`);
      if (block.bindings.vars?.SECRETS_SOURCE !== undefined) {
        problems.push(`${block.where}: sets SECRETS_SOURCE; runtime secrets come only from STS`);
      }
    }
  }
  const mint = byPath.get(MINT_CONFIG);
  if (mint !== undefined) {
    const expected = expectedDeployments(UTS_MINT_DEPLOYMENTS, ['production']);
    if (deployments(mint) !== expected)
      problems.push(`${MINT_CONFIG} deploys ${deployments(mint)}; expected ${expected}`);
    for (const block of blocksOf(mint)) {
      const environment = WRANGLER_ENVIRONMENTS.get(block.env);
      if (!block.preview) {
        const accountId = block.block?.account_id ?? mint.config.account_id;
        if (accountId !== CLOUDFLARE_ACCOUNT_ID) {
          problems.push(
            `${block.where}: account_id resolves to ${String(accountId)}; expected ${CLOUDFLARE_ACCOUNT_ID}`
          );
        }
      }
      // Each block produces only to its own environment's UTS audit queue, the one queue whose
      // batches the audit relay reads as UTS streams (services/audit-relay/src/relay).
      if (environment !== undefined && !block.preview) {
        problems.push(...auditQueueProblems(block.where, block.bindings, environment));
        if (environment === 'production') {
          problems.push(...hyperdriveProblems(block.where, block.bindings, environment));
          problems.push(...stsBindingProblems(block.where, block.bindings, environment));
        }
      }
      const main = block.block?.main ?? mint.config.main;
      if (main !== MINT_DEPLOYED_ENTRY) {
        problems.push(
          `${block.where}: main resolves to ${String(main)}; a deployed block uses ${MINT_DEPLOYED_ENTRY}`
        );
      }
      if (block.bindings.vars?.DO_JURISDICTION !== 'eu') {
        problems.push(`${block.where}: DO_JURISDICTION must be eu`);
      }
      if (block.placementRegion !== MINT_PLACEMENT_REGION) {
        problems.push(
          `${block.where}: placement.region resolves to ${String(block.placementRegion)}; expected ${MINT_PLACEMENT_REGION}`
        );
      }
      // A provider callback's query carries its authorization code; no log may keep it.
      const redacted = (block.block?.observability ?? mint.config.observability)
        ?.redact_query_string;
      if (redacted !== true) {
        problems.push(
          `${block.where}: observability.redact_query_string resolves to ${String(redacted)}; it must be true`
        );
      }
      // Workers Trace Events Logpush ignores `observability.redact_query_string` and exports raw
      // `Event.Request.URL` query strings, so the mint Worker must keep logpush explicitly off.
      const logpush = block.block?.logpush ?? mint.config.logpush;
      if (logpush !== false) {
        problems.push(`${block.where}: logpush resolves to ${String(logpush)}; it must be false`);
      }
      // Production exports redacted Observability logs strictly to the pinned Axiom destination.
      const logDestinations =
        (block.block?.observability ?? mint.config.observability)?.logs?.destinations ?? [];
      const expectedDestinations =
        environment === 'production' && !block.preview ? ['axiom-uts-logs'] : [];
      if (
        logDestinations.length !== expectedDestinations.length ||
        logDestinations.some((dest, i) => dest !== expectedDestinations[i])
      ) {
        problems.push(
          `${block.where}: observability.logs.destinations resolves to ${JSON.stringify(logDestinations)}; expected ${JSON.stringify(expectedDestinations)}`
        );
      }
    }
  }
  const dev = byPath.get(MINT_DEV_CONFIG);
  if (dev !== undefined) problems.push(...devConfigProblems(dev));
  // The test config runs the production entry with synthetic bindings: an accidental deploy
  // must never publish it on workers.dev or a preview URL.
  const test = byPath.get(MINT_TEST_CONFIG);
  if (test !== undefined) {
    if (test.config.workers_dev !== false)
      problems.push(`${MINT_TEST_CONFIG}: workers_dev must be false`);
    if (test.config.preview_urls !== false)
      problems.push(`${MINT_TEST_CONFIG}: preview_urls must be false`);
  }
  const feed = byPath.get(FEED_CONFIG);
  if (feed !== undefined) {
    const expected = expectedDeployments(FEED_DEPLOYMENTS, ['production', 'development']);
    if (deployments(feed) !== expected)
      problems.push(`${FEED_CONFIG} deploys ${deployments(feed)}; expected ${expected}`);
    for (const block of blocksOf(feed)) {
      if ((block.block?.placement ?? feed.config.placement) !== undefined) {
        problems.push(`${block.where}: the feed Worker runs without placement`);
      }
      if ((block.bindings.durable_objects?.bindings ?? []).length > 0) {
        problems.push(`${block.where}: the feed Worker binds no Durable Object`);
      }
      if ((block.bindings.queues?.producers ?? []).length > 0) {
        problems.push(`${block.where}: the feed Worker produces to no queue`);
      }
      const mintEntrypoints = (block.bindings.services ?? [])
        .filter(binding => isMintName(binding.service))
        .map(binding => binding.entrypoint ?? '(default)')
        .sort();
      if (mintEntrypoints.join(',') !== [...MINT_ENTRYPOINTS].sort().join(',')) {
        problems.push(
          `${block.where}: binds the mint Worker at ${mintEntrypoints.join(', ') || 'no entrypoint'}; expected ${MINT_ENTRYPOINTS.join(' and ')} once each`
        );
      }
      // Cloudflare samples logs at `logs.head_sampling_rate`, else the observability-wide rate,
      // else keeps every invocation.
      const observability = block.block?.observability ?? feed.config.observability;
      const logRate =
        observability?.logs?.head_sampling_rate ?? observability?.head_sampling_rate ?? 1;
      if (logRate > FEED_MAX_LOG_SAMPLING_RATE) {
        problems.push(
          `${block.where}: observability.logs.head_sampling_rate resolves to ${logRate}; the feed Worker keeps at most ${FEED_MAX_LOG_SAMPLING_RATE} of its invocation logs`
        );
      }
      problems.push(...feedHttpsProblems(block));
    }
  }
  // The test configs run only in the Workers test pool; each deploys only its own name, so neither
  // can take a deployed UTS name and the rights (an audit queue producer) granted to that name.
  for (const [path, name] of TEST_CONFIG_NAMES) {
    const worker = byPath.get(path);
    if (worker === undefined) continue;
    const names = blocksOf(worker)
      .map(block => String(block.deployedName))
      .sort()
      .join(', ');
    if (names !== name) problems.push(`${path} deploys ${names}; expected only ${name}`);
  }
  return problems;
}
