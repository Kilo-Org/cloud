import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { z } from 'zod';
import { parseJsonc } from '../env-sync/parse';
import { getWranglerRegistryPath } from '../wrangler-registry';
import { localWorkloads } from './local-workloads';
import { identityDbPort, stsOrigin, utsOrigin } from './paths';
import {
  localGitAssertionJwks,
  localGitEnvelopeVars,
  localGitHubAppIdentityVars,
  localIdentityFiles,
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

type LocalWorker = {
  caller?: string;
  profile?: 'dev' | 'local';
  feed?: boolean;
  useDevVars?: true;
  vars?: Record<string, string | number | boolean>;
};

export const localWorkers: Readonly<Record<string, LocalWorker>> = {
  sts: { profile: 'local' },
  uts: { caller: 'uts', vars: { UTS_DEV_REAL_STS: 'true' } },
  'uts-feed': { profile: 'local' },
  'fake-llm': { feed: true, vars: { LOCAL_DEV_STS: 'true' } },
  'auto-routing': {
    caller: 'auto-routing',
    feed: true,
    vars: {
      WEB_INTERNAL_AUTH: 'sts',
      AUTO_ROUTING_DENIED_MODELS_SENDER_AUTH: 'legacy',
    },
  },
  'auto-routing-benchmark': {
    caller: 'auto-routing-benchmark',
    vars: {
      WEB_INTERNAL_AUTH: 'sts',
      // Production sends the Gateway's paid case-inference credential from STS; the local
      // STS grant carries only the Web scopes, so the dropped switch keeps the shared
      // capability secret.
      BENCHMARK_CASE_GATEWAY_AUTH: 'legacy',
    },
  },
  'code-review-infra': {
    caller: 'kilo-code-review-worker',
    vars: {
      // wrangler.jsonc declares production at the top level; the local profile must not pin the
      // caller credential to STS (`cloud-agent-next-caller-auth.ts` pins on this value).
      ENVIRONMENT: 'development',
      CLOUD_AGENT_NEXT_CALLER_AUTH: 'legacy',
      CODE_REVIEW_STATUS_CALLBACK_AUTH: 'legacy',
    },
  },
  'webhook-agent-ingest': {
    caller: 'cloudflare-webhook-agent-ingest',
    profile: 'dev',
    useDevVars: true,
  },
  'event-service': { caller: 'event-service', feed: true },
  notifications: {
    caller: 'notifications',
    feed: true,
    vars: {
      INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
      GLANCEABLE_SNAPSHOT_SENDER_AUTH: 'sts',
    },
  },
  'container-usage-meter': {
    caller: 'container-usage-meter',
    useDevVars: true,
    vars: { WEB_INTERNAL_AUTH: 'sts' },
  },
  'git-token-service': {
    caller: 'git-token-service-dev',
    feed: true,
    profile: 'dev',
    vars: {
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'false',
      // Every broker route admits the Web-signed legacy assertion beside the STS proof locally.
      INTERNAL_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    },
  },
  'kilo-chat': {
    caller: 'kilo-chat-local',
    profile: 'local',
    feed: true,
    vars: {
      INTERNAL_POST_AS_USER_CREDENTIAL_ACCEPT: 'sts-only',
      KILO_CHAT_LOCAL_SECRET_BINDINGS: 'false',
    },
  },
  'kilo-mcp': {
    caller: 'kilo-mcp',
    profile: 'dev',
    feed: true,
    vars: { KILO_MCP_AUTHORIZATION_SERVER: 'uts' },
  },
  'kiloclaw-billing': { caller: 'kiloclaw-billing' },
  'security-auto-analysis': {
    caller: 'security-auto-analysis',
    profile: 'dev',
    vars: { WEB_INTERNAL_AUTH: 'sts' },
  },
  'model-eval-ingest': { profile: 'dev' },
  'security-sync': {
    caller: 'cloudflare-security-sync',
    profile: 'dev',
    vars: { WEB_INTERNAL_AUTH: 'sts' },
  },
  'session-ingest': {
    caller: 'session-ingest',
    feed: true,
    vars: {
      // The local Cloud Agent Next worker sends the same binding props as production; keep the
      // shared-key arm for the remaining local Web callers.
      SESSION_INGEST_CALLER_ACCEPT: 'legacy-and-binding',
      // The shared receiver reads its STS settings as development here and is given no canonical
      // resource origin, so the strict production value would answer every web-route request
      // with 500 server_misconfigured. Local Web sends the legacy credential anyway.
      SESSION_INGEST_WEB_ROUTES_CREDENTIAL_ACCEPT: 'legacy-and-sts',
    },
  },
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
  'user-data-export': {
    caller: 'user-data-export',
    feed: true,
    vars: { WEB_INTERNAL_AUTH: 'sts' },
  },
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
  }
) {
  const local = localWorkers[service];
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
  const port = config.dev?.port;
  if (port === undefined) throw new Error(`Missing dev.port for ${service}`);
  const localPort = isAuthWorker ? port : port + portOffset;
  const origin = `http://localhost:${localPort}`;
  const servicePort = (name: string) => {
    const candidate = servicePortConfigSchema.parse(
      parseJsonc(readFileSync(join(root, 'services', name, 'wrangler.jsonc'), 'utf8'))
    );
    if (candidate.dev === undefined) throw new Error(`Missing dev.port for ${name}`);
    return `http://localhost:${candidate.dev.port + portOffset}`;
  };
  const web = `http://localhost:${3000 + portOffset}`;
  const gateway = `http://localhost:${3010 + portOffset}`;
  const vars = { ...config.vars, ...local.vars };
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
  if (service === 'kilo-mcp') vars.WEB_BASE_URL = web;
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
    vars.STS_ISSUER = stsOrigin;
    vars.STS_RESOURCE_ORIGIN = origin;
    vars.SECRETS_SOURCE = 'sts';
  }
  if (service === 'kilo-mcp') {
    vars.UTS_TOKEN_ENDPOINT = `${utsOrigin}/token`;
    vars.KILO_MCP_PUBLIC_URL = origin;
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
  const config = renderLocalWorker(dir, offset, service);
  const configDir = join(
    dir,
    '.wrangler',
    'dev-auth',
    ...(service === 'fake-llm' ? [service] : [])
  );
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, 'wrangler.dev.jsonc');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  const devVars = localWorkers[service]?.useDevVars
    ? [join(dir, '.dev.vars.dev'), join(dir, '.dev.vars')].find(existsSync)
    : undefined;
  const varsPath = devVars ?? privateFile(`${service}.dev.vars`, () => '');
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
    const identities = Object.fromEntries(
      Object.entries(localIdentityFiles()).map(([caller, file]) => [
        caller,
        readFileSync(file, 'utf8'),
      ])
    );
    writeFileSync(varsPath, `LOCAL_STS_IDENTITIES='${JSON.stringify(identities)}'\n`);
  } else if (service === 'uts') {
    const handoff = readFileSync(
      privateFile('uts.fixture-handoff', () => randomBytes(32).toString('base64url')),
      'utf8'
    );
    writeFileSync(varsPath, `UTS_DEV_FIXTURE_HANDOFF=${handoff}\n`);
  }
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_REGISTRY_PATH: getWranglerRegistryPath(root),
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
          [
            ['IDENTITY_STORE', 'app'],
            ['IDENTITY_STORE_PAT', 'pat'],
            ['IDENTITY_STORE_REPLICA', 'reader'],
            ['IDENTITY_STORE_IMPORT', 'import'],
          ].map(([binding, role]) => [
            `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${binding}`,
            `postgres://uts_${role}${role === 'import' ? '' : '_a'}:uts-local-${role}@127.0.0.1:${identityDbPort}/uts`,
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
      isAuthWorker ? join(configDir, 'state') : join(dir, '.wrangler', 'state'),
      '--ip',
      isAuthWorker || service === 'fake-llm' ? '127.0.0.1' : (args.ip ?? '127.0.0.1'),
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

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) await main();
