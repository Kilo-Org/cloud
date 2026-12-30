import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { z } from 'zod';
import { resolveAiGatewayOrigin } from '../../../apps/web/ai-gateway-rewrites.mjs';
import { parseJsonc } from '../env-sync/parse';
import { getWranglerRegistryPath } from '../wrangler-registry';
import { localBrokerCallerKey, localDirectBrokerCallers } from './broker-keys';
import { localWorkloads } from './local-workloads';
import { identityDatabaseName, identityRolePasswords, localAuthOrigins } from './paths';
import {
  localFactoryIdentityVars,
  localGitAssertionJwks,
  localGitEnvelopePrivateVars,
  localGitEnvelopeVars,
  localGitHubAppIdentityVars,
  localIdentityProofs,
  localSharedAppSecret,
  localWebJwk,
  privateFile,
} from './state';

const root = resolve(import.meta.dirname, '../../..');
const varsSchema = z.record(z.string(), z.unknown());
const devPortSchema = z.looseObject({ port: z.number() });
const servicePortConfigSchema = z.looseObject({ dev: devPortSchema.optional() });
const configSchema = z.looseObject({
  main: z.string(),
  name: z.string(),
  dev: devPortSchema.optional(),
  vars: varsSchema.optional(),
  env: z.record(z.string(), varsSchema).optional(),
  services: z.array(z.looseObject({ binding: z.string(), service: z.string() })).optional(),
  containers: z
    .array(z.looseObject({ image: z.string(), image_build_context: z.string().optional() }))
    .optional(),
});

const LOCAL_BASE_PORTS = new Set([
  3000, 3010, 5432, 6379, 8079, 8787, 8794, 8800, 8801, 8802, 8804, 8808, 8809, 8810, 8811, 8813,
  8815, 8816, 8817, 8818, 8821, 8825, 8826, 8828, 8900, 55432,
]);

export function rewriteLocalBasePorts(value: string, portOffset: number): string {
  if (portOffset === 0) return value;
  return value.replace(/http:\/\/localhost:(\d+)/g, (match, portText: string) => {
    const port = Number(portText);
    return LOCAL_BASE_PORTS.has(port) ? `http://localhost:${port + portOffset}` : match;
  });
}

type LocalWorker = {
  caller?: string;
  profile?: 'dev' | 'local';
  feed?: boolean;
  useDevVars?: true;
  vars?: Record<string, string | number | boolean>;
};

const workerVarOverridesSchema = z.record(
  z.string().min(1),
  z.union([z.string(), z.number(), z.boolean()])
);

export function parseWorkerVarOverrides(
  raw: string | undefined
): Record<string, string | number | boolean> {
  if (raw === undefined || raw === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('KILO_DEV_VAR_OVERRIDES must be a JSON object of scalar values');
  }
  return workerVarOverridesSchema.parse(parsed);
}

export const localWorkers: Readonly<Record<string, LocalWorker>> = {
  sts: { profile: 'local' },
  uts: { caller: 'uts', vars: { UTS_DEV_REAL_STS: 'true' } },
  'uts-feed': { profile: 'local' },
  'fake-llm': { feed: true, vars: { LOCAL_DEV_STS: 'true' } },
  'auto-routing': { caller: 'auto-routing', feed: true },
  'auto-routing-benchmark': { caller: 'auto-routing-benchmark' },
  'code-review-infra': {
    caller: 'kilo-code-review-worker',
    vars: {
      // wrangler.jsonc declares production at the top level; the local profile must not pin the
      // caller credential to STS (`cloud-agent-next-caller-auth.ts` pins on this value).
      ENVIRONMENT: 'development',
    },
  },
  'webhook-agent-ingest': {
    caller: 'cloudflare-webhook-agent-ingest',
    profile: 'dev',
    useDevVars: true,
  },
  'event-service': { caller: 'event-service', feed: true },
  notifications: { caller: 'notifications', feed: true },
  'container-usage-meter': { caller: 'container-usage-meter', useDevVars: true },
  'git-token-service': {
    caller: 'git-token-service-dev',
    feed: true,
    profile: 'dev',
    vars: { GIT_TOKEN_DEV_SECRET_BINDINGS: 'false' },
  },
  'gmail-push': { caller: 'cloudflare-gmail-push' },
  'kilo-chat': {
    caller: 'kilo-chat-local',
    profile: 'local',
    feed: true,
    vars: { KILO_CHAT_LOCAL_SECRET_BINDINGS: 'false' },
  },
  'kilo-mcp': { caller: 'kilo-mcp', profile: 'dev', feed: true },
  kiloclaw: { caller: 'kiloclaw', useDevVars: true },
  'kiloclaw-billing': { caller: 'kiloclaw-billing' },
  'kiloclaw-inbound-email': { caller: 'kiloclaw-inbound-email' },
  'security-auto-analysis': { caller: 'security-auto-analysis', profile: 'dev' },
  'model-eval-ingest': { profile: 'dev' },
  'security-sync': { caller: 'cloudflare-security-sync', profile: 'dev' },
  'session-ingest': { caller: 'session-ingest', feed: true },
  'session-sync': {
    caller: 'session-sync',
    feed: true,
    profile: 'local',
    vars: { SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'false' },
  },
  'latency-ingest': {
    feed: true,
    profile: 'local',
    useDevVars: true,
  },
  'user-data-export': { caller: 'user-data-export', feed: true },
};

// Wrangler environments do not inherit these bindings from the deployed profile.
const nonInherited = [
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
];

function localize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(localize);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'remote')
      .map(([key, child]) => [key, localize(child)])
  );
}

export function renderLocalWorker(
  directory: string,
  portOffset: number,
  service = basename(directory),
  localAppEnv?: {
    fileVars?: Record<string, string>;
    env?: Record<string, string | undefined>;
  },
  localOverride?: LocalWorker
) {
  const local = localOverride ?? localWorkers[service];
  if (!local) throw new Error(`No strict local configuration for ${service}`);
  if (local.caller !== undefined && !Object.hasOwn(localWorkloads, local.caller))
    throw new Error(`No local workload policy for ${local.caller}`);
  const source =
    service === 'fake-llm'
      ? 'test/e2e/wrangler.fake-llm.jsonc'
      : service === 'uts'
        ? 'wrangler.dev.jsonc'
        : 'wrangler.jsonc';
  const original = configSchema.parse(parseJsonc(readFileSync(join(directory, source), 'utf8')));
  const { env, ...base } = original;
  const profile = local.profile === undefined ? undefined : env?.[local.profile];
  if (local.profile !== undefined && profile === undefined)
    throw new Error(`Missing local profile for ${service}`);
  const config = configSchema.parse(
    profile === undefined
      ? base
      : {
          ...Object.fromEntries(
            Object.entries(base).filter(([key]) => !nonInherited.includes(key))
          ),
          ...profile,
        }
  );
  const isAuthWorker = service === 'sts' || service === 'uts' || service === 'uts-feed';
  const authOrigins = localAuthOrigins(portOffset);
  const port = config.dev?.port;
  if (port === undefined) throw new Error(`Missing dev.port for ${service}`);
  const localPort = port + portOffset;
  const origin = `http://localhost:${localPort}`;
  const servicePort = (name: string) => {
    const candidate = servicePortConfigSchema.parse(
      parseJsonc(readFileSync(join(root, 'services', name, 'wrangler.jsonc'), 'utf8'))
    );
    if (candidate.dev === undefined) throw new Error(`Missing dev.port for ${name}`);
    return `http://localhost:${candidate.dev.port + portOffset}`;
  };
  const web = `http://localhost:${3000 + portOffset}`;
  const gateway = resolveAiGatewayOrigin({ KILO_PORT_OFFSET: String(portOffset) });
  const vars: Record<string, string | number | boolean> = {
    ...((config.vars as Record<string, string | number | boolean> | undefined) ?? {}),
    ...(local.vars ?? {}),
    KILO_PORT_OFFSET: String(portOffset),
  };
  for (const [key, value] of Object.entries(vars)) {
    if (key.endsWith('_AUTH') && value === 'legacy') delete vars[key];
    if (typeof value !== 'string' || !value.startsWith('https://')) continue;
    const host = new URL(value).hostname;
    if (host === 'app.kilo.ai' || host === 'api.kilo.ai') vars[key] = web;
    else if (
      host === 'ai-gateway.kilo.ai' ||
      host === 'api.openrouter.ai' ||
      host === 'openrouter.ai'
    )
      vars[key] = gateway;
    else if (host === 'ingest.kilosessions.ai') vars[key] = servicePort('session-ingest');
    else if (host === 'cloud-agent-next.kilosessions.ai')
      vars[key] = servicePort('cloud-agent-next');
    else if (host === 'git-token-service.kilosessions.ai')
      vars[key] = servicePort('git-token-service');
    else delete vars[key];
  }
  if (service === 'gmail-push' && typeof config.vars?.OIDC_AUDIENCE_BASE === 'string') {
    vars.OIDC_AUDIENCE_BASE = config.vars.OIDC_AUDIENCE_BASE;
  }
  if (service === 'kilo-mcp') vars.WEB_BASE_URL = web;
  if (service === 'kiloclaw') vars.BACKEND_API_URL = web;
  if (service === 'security-sync') vars.BACKEND_API_URL = web;
  if (service === 'notifications') vars.KILO_WEB_API_BASE_URL = web;
  if (service === 'container-usage-meter') vars.KILOCODE_BACKEND_BASE_URL = web;
  if (service === 'security-auto-analysis') {
    vars.KILOCODE_BACKEND_BASE_URL = web;
    vars.SESSION_INGEST_WORKER_URL = servicePort('session-ingest');
    vars.SECURITY_ANALYSIS_CALLBACK_WEB_BASE_URL = web;
    vars.SECURITY_ANALYSIS_CALLBACK_WORKER_BASE_URL = origin;
  }
  if (service === 'uts') {
    if (typeof vars.WEBAUTHN_ORIGINS === 'string') {
      vars.WEBAUTHN_ORIGINS = vars.WEBAUTHN_ORIGINS.replaceAll(
        `http://localhost:8800`,
        authOrigins.utsOrigin
      );
    }
    // Local QA mints `/v1` sandbox PATs through the web BFF for any fixture account.
    vars.SANDBOX_V1_ENABLED_IDS = '*';
    const { d: _private, ...publicKey } = localWebJwk();
    vars.KILO_WEB_CLIENT_JWKS = JSON.stringify({ keys: [publicKey] });
    // The local proof extension's callback. Set after the hosted-URL rewrite, which drops any
    // other https value it cannot map to a local service.
    vars.UTS_EXTENSION_REDIRECT_URIS =
      'https://chbobgncobkleiackfdkdpdkeokdmbie.chromiumapp.org/kilo-account';
  }
  if (service === 'git-token-service') {
    Object.assign(vars, localGitEnvelopeVars(false));
    Object.assign(vars, localGitHubAppIdentityVars(localAppEnv?.fileVars, localAppEnv?.env));
    // The receiver verifies Web's legacy assertion with this deployment's JWKS; locally the key
    // pair is generated, so the checked-in production public key cannot be used.
    vars.GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS = localGitAssertionJwks();
  }
  if (!isAuthWorker) {
    vars.WORKER_ENV = 'development';
    vars.STS_ENVIRONMENT = 'development';
    vars.STS_ISSUER = authOrigins.stsOrigin;
    vars.STS_RESOURCE_ORIGIN = origin;
    vars.SECRETS_SOURCE = 'sts';
  }
  if (service === 'sts') {
    vars.STS_ENVIRONMENT = 'development';
    vars.STS_ISSUER = authOrigins.stsOrigin;
  }
  if (service === 'kilo-mcp') {
    vars.UTS_TOKEN_ENDPOINT = `${authOrigins.utsOrigin}/token`;
    vars.KILO_MCP_PUBLIC_URL = origin;
  }
  if (service === 'sts') {
    const callers = new Set([
      ...Object.values(localDirectBrokerCallers),
      ...Object.values(localWorkers).flatMap(worker =>
        worker.caller === undefined ? [] : [worker.caller]
      ),
    ]);
    vars.STS_BROKER_CALLER_HMAC_KEYS = JSON.stringify(
      Object.fromEntries([...callers].map(caller => [caller, localBrokerCallerKey(caller)]))
    );
  } else if (local.caller !== undefined) {
    vars.STS_BROKER_CALLER_HMAC_KEY = localBrokerCallerKey(local.caller);
  }
  for (const [key, value] of Object.entries(vars)) {
    if (typeof value === 'string') vars[key] = rewriteLocalBasePorts(value, portOffset);
  }
  const bindings = (config.services ?? []).filter(
    binding => binding.binding !== 'STS' && binding.binding !== 'UTS_FEED'
  );
  if (local.caller !== undefined)
    bindings.push({
      binding: 'STS',
      service: 'sts-local',
      entrypoint: 'SecretsBroker',
      props: { caller: local.caller },
    });
  if (local.feed)
    bindings.push({
      binding: 'UTS_FEED',
      service: 'uts-feed-local',
      entrypoint: 'FeedReader',
      props: { caller: local.caller ?? config.name },
    });
  for (const binding of bindings) {
    if (binding.binding === 'BENCHMARK_SERVICE') binding.service = 'auto-routing-benchmark';
    if (binding.binding === 'UTS_TICKET_REDEEMER') binding.service = 'uts-local';
  }
  const generated = {
    ...config,
    containers: config.containers?.map(container => ({
      ...container,
      image: container.image.startsWith('.')
        ? resolve(directory, container.image)
        : container.image,
      image_build_context:
        container.image_build_context === undefined
          ? undefined
          : resolve(directory, container.image_build_context),
    })),
    name: service === 'uts' || local.useDevVars ? config.name : (local.caller ?? config.name),
    main: resolve(
      directory,
      service === 'sts'
        ? 'src/local.ts'
        : service === 'fake-llm'
          ? `test/e2e/${config.main}`
          : config.main
    ),
    dev: { ...config.dev, port: localPort, ip: '127.0.0.1' },
    build: {
      ...varsSchema.parse(config.build ?? {}),
      cwd: directory,
      command: `test "$WRANGLER_COMMAND" = dev && ${z.object({ command: z.string().default('true') }).parse(config.build ?? {}).command}`,
    },
    routes: [],
    workers_dev: false,
    preview_urls: false,
    logpush: false,
    observability: { enabled: false },
    secrets_store_secrets: [],
    triggers: { crons: [] },
    vars,
    services: bindings,
  };
  Reflect.deleteProperty(generated, 'account_id');
  if (service === 'kilo-mcp') {
    Reflect.deleteProperty(generated, 'ai');
    Reflect.deleteProperty(generated, 'vectorize');
  }
  return localize(generated);
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      port: { type: 'string' },
      'inspector-port': { type: 'string' },
      ip: { type: 'string' },
      'test-scheduled': { type: 'boolean' },
      'fake-llm': { type: 'boolean' },
    },
  });
  const dir = process.cwd();
  const service = args['fake-llm'] ? 'fake-llm' : basename(dir);
  const isAuthWorker = service === 'sts' || service === 'uts' || service === 'uts-feed';
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(5000)
    .parse(process.env.KILO_PORT_OFFSET ?? 0);
  const varOverrides = parseWorkerVarOverrides(process.env.KILO_DEV_VAR_OVERRIDES);
  const rendered = renderLocalWorker(dir, offset, service) as Record<string, unknown>;
  rendered.vars = {
    ...((rendered.vars as Record<string, unknown> | undefined) ?? {}),
    ...varOverrides,
  };
  const config = rendered;
  const configRoot = process.env.KILO_DEV_CONFIG_DIR;
  const configDir = configRoot
    ? join(resolve(configRoot), service)
    : join(dir, '.wrangler', 'dev-auth', ...(service === 'fake-llm' ? [service] : []));
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, 'wrangler.dev.jsonc');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const stateRoot = process.env.KILO_DEV_STATE_ROOT;
  const persistTo = stateRoot
    ? join(resolve(stateRoot), service)
    : isAuthWorker
      ? join(configDir, 'state')
      : join(dir, '.wrangler', 'state');
  const registryPath = process.env.KILO_DEV_REGISTRY_PATH || getWranglerRegistryPath(root);
  const devVars = localWorkers[service]?.useDevVars
    ? [join(dir, '.dev.vars.dev'), join(dir, '.dev.vars')].find(existsSync)
    : undefined;
  const varsPath = devVars ?? privateFile(`${service}.dev.vars`, () => '');
  const factory = service === 'git-token-service' ? localFactoryIdentityVars() : undefined;
  if (factory) {
    const gitDevVars = {
      ...factory,
      ...localGitEnvelopePrivateVars(),
    };
    writeFileSync(
      varsPath,
      Object.entries(gitDevVars)
        .map(([key, value]) => `${key}=${JSON.stringify(value)}\n`)
        .join('')
    );
  }
  // Event Service reads its legacy signer as a plain development binding (WORKER_ENV below), so
  // the env file carries the same value apps/web signs with; without it a local legacy bearer
  // never verifies. The other newly dual-accept Workers read theirs from the STS bundle.
  if (service === 'event-service') {
    const secret = localSharedAppSecret('NEXTAUTH_SECRET');
    if (secret !== undefined) {
      const existing = readFileSync(varsPath, 'utf8');
      const without = existing.replace(/^NEXTAUTH_SECRET=.*\n?/gm, '');
      writeFileSync(varsPath, `${without}NEXTAUTH_SECRET=${JSON.stringify(secret)}\n`);
    }
  }
  if (service === 'notifications') {
    const devVarsFile = join(dir, '.dev.vars');
    let pushSinkMode = process.env.PUSH_SINK_MODE;
    if (!pushSinkMode && existsSync(devVarsFile)) {
      const parsed = parseEnv(readFileSync(devVarsFile, 'utf8'));
      pushSinkMode = parsed.PUSH_SINK_MODE;
    }
    const existing = readFileSync(varsPath, 'utf8');
    const without = existing.replace(/^PUSH_SINK_MODE=.*\n?/gm, '');
    writeFileSync(
      varsPath,
      pushSinkMode ? `${without}PUSH_SINK_MODE=${JSON.stringify(pushSinkMode)}\n` : without
    );
  }
  if (service === 'sts') {
    writeFileSync(varsPath, `LOCAL_STS_IDENTITIES='${JSON.stringify(localIdentityProofs())}'\n`);
  } else if (service === 'uts') {
    const handoff = readFileSync(
      privateFile('uts.fixture-handoff', () => randomBytes(32).toString('base64url')),
      'utf8'
    );
    writeFileSync(varsPath, `UTS_DEV_FIXTURE_HANDOFF=${handoff}\n`);
  }
  const { identityDbPort } = localAuthOrigins(offset);
  const identityDatabase = identityDatabaseName();
  const identityPasswords = identityRolePasswords();
  const identityLogins: ReadonlyArray<readonly [string, string, string]> = [
    ['IDENTITY_STORE', 'uts_app_a', identityPasswords.app],
    ['IDENTITY_STORE_PAT', 'uts_pat_a', identityPasswords.pat],
    ['IDENTITY_STORE_REPLICA', 'uts_reader_a', identityPasswords.reader],
    ['IDENTITY_STORE_IMPORT', 'uts_import', identityPasswords.import],
  ];
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_REGISTRY_PATH: registryPath,
    MINIFLARE_CONTAINER_EGRESS_IMAGE: process.env.MINIFLARE_CONTAINER_EGRESS_IMAGE,
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([name, value]) =>
          name.startsWith('CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_') &&
          value !== undefined &&
          z.url().safeParse(value).success &&
          ['localhost', '127.0.0.1', '[::1]'].includes(new URL(value).hostname)
      )
    ),
    ...(service === 'uts'
      ? Object.fromEntries(
          identityLogins.map(([binding, login, password]) => [
            `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`,
            `postgres://${login}:${encodeURIComponent(password)}@127.0.0.1:${identityDbPort}/${encodeURIComponent(identityDatabase)}`,
          ])
        )
      : {}),
  };
  const child = spawn(
    join(dir, 'node_modules', '.bin', 'wrangler'),
    [
      'dev',
      '--local',
      '--config',
      configPath,
      '--env-file',
      varsPath,
      '--persist-to',
      persistTo,
      '--ip',
      isAuthWorker || service === 'fake-llm' || factory?.FACTORY_IDENTITY_DEV_SECRET
        ? '127.0.0.1'
        : (args.ip ?? '127.0.0.1'),
      ...(!isAuthWorker && args.port ? ['--port', args.port] : []),
      ...(args['inspector-port'] ? ['--inspector-port', args['inspector-port']] : []),
      ...(args['test-scheduled'] ? ['--test-scheduled'] : []),
    ],
    { cwd: dir, stdio: 'inherit', env }
  );
  child.on('exit', code => {
    process.exitCode = code ?? 1;
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => child.kill(signal));
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  void main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
