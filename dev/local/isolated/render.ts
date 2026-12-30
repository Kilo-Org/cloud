import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { exportLocalTargetVars } from '../../../packages/env-config/src/adapters/local-dev';
import { loadManifest } from '../../../packages/env-config/src/load';
import { localBrokerCallerKey } from '../auth/broker-keys';
import { parseJsonc } from '../env-sync/parse';
import type { BoundaryMocks } from './mocks';
import { ISOLATED_BASE_PORTS, assertLoopbackOrigin, type IsolatedEnvironmentPlan } from './plan';

const ARM64_EGRESS_IMAGE =
  'cloudflare/proxy-everything:3cb1195@sha256:78c7910f4575a511d928d7824b1cbcaec6b7c4bf4dbb3fafaeeae3104030e73c';

export const COMPOSE_PORT_VARS: Readonly<Record<string, string>> = {
  postgres: 'KILO_POSTGRES_PORT',
  redis: 'KILO_REDIS_PORT',
  'redis-http': 'KILO_REDIS_HTTP_PORT',
  'local-kms': 'KILO_KMS_PORT',
};

export function planPostgresUrl(plan: Pick<IsolatedEnvironmentPlan, 'ports' | 'names'>): string {
  return `postgres://postgres:postgres@localhost:${plan.ports.postgres}/${plan.names.database}`;
}

export function buildComposeEnv(plan: Pick<IsolatedEnvironmentPlan, 'names' | 'ports'>) {
  return {
    COMPOSE_PROJECT_NAME: plan.names.composeProject,
    KILO_POSTGRES_DB: plan.names.database,
    KILO_REDIS_KEY_PREFIX: plan.names.redisKeyPrefix,
    KILO_POSTGRES_PORT: String(plan.ports.postgres),
    KILO_REDIS_PORT: String(plan.ports.redis),
    KILO_REDIS_HTTP_PORT: String(plan.ports.redisHttp),
    KILO_KMS_PORT: String(plan.ports.localKms),
  } satisfies Record<string, string>;
}

/**
 * Environment for local host processes of one isolated instance (Cloud web/gateway, workers,
 * local auth, and boundary clients). Secrets are generated per attempt; every origin is the
 * offset loopback origin of this instance.
 */
function parseEnvExample(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(trimmed);
    if (!match) continue;
    let value = (match[2] ?? '').trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    if (value === '') continue;
    values[match[1]!] = value;
  }
  return values;
}

function derivedBase64Secret(seed: string, name: string): string {
  return createHash('sha256').update(`${seed}:${name}`).digest('base64');
}

function localWebEnvDefaults(
  plan: Pick<IsolatedEnvironmentPlan, 'worktreeRoot' | 'portOffset' | 'secrets'>
): Record<string, string> {
  const values: Record<string, string> = {};
  const testEnvPath = join(plan.worktreeRoot, 'apps', 'web', '.env.test');
  const examplePath = join(plan.worktreeRoot, '.env.local.example');
  const baseEnvPath = existsSync(testEnvPath) ? testEnvPath : examplePath;
  for (const [key, value] of Object.entries(parseEnvExample(baseEnvPath))) {
    values[key] = rewriteLoopbackPorts(value, plan) as string;
  }
  for (const name of [
    'USER_DELETION_AUDIT_HMAC_KEY',
    'USER_DELETION_ENCRYPTION_KEY',
    'CREDIT_CATEGORIES_ENCRYPTION_KEY',
    'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
  ]) {
    values[name] = derivedBase64Secret(plan.secrets.nextauthSecret, name);
  }
  values.CRON_SECRET = derivedBase64Secret(plan.secrets.callbackTokenSecret, 'CRON_SECRET');
  delete values.POSTGRES_URL_PRODUCTION;
  delete values.GITHUB_APP_PRIVATE_KEY;
  delete values.GITHUB_LITE_APP_PRIVATE_KEY;
  delete values.VERCEL;
  delete values.VERCEL_ENV;
  delete values.VERCEL_TARGET_ENV;
  delete values.IS_IN_AUTOMATED_TEST;
  values.NODE_ENV = 'development';
  const manifestPath = join(plan.worktreeRoot, 'config', 'env');
  if (existsSync(manifestPath)) {
    const manifest = loadManifest(manifestPath);
    for (const entry of exportLocalTargetVars(manifest, 'local:web')) {
      values[entry.key] = rewriteLoopbackPorts(entry.value, plan) as string;
    }
  }
  return values;
}

export function buildInstanceEnv(
  plan: IsolatedEnvironmentPlan,
  mocks: Pick<BoundaryMocks, 'origins'>
): Record<string, string> {
  const postgresUrl = planPostgresUrl(plan);
  const web = plan.origins.web;
  const origins = plan.origins;
  for (const [name, origin] of Object.entries({ ...origins, ...mocks.origins })) {
    assertLoopbackOrigin(origin, name);
  }
  const defaults = localWebEnvDefaults(plan);
  const env: Record<string, string> = {
    ...defaults,
    KILO_PORT_OFFSET: String(plan.portOffset),
    KILO_DEV_AUTH_DIR: plan.authDir,
    KILO_DEV_CONFIG_DIR: plan.configDir,
    KILO_DEV_STATE_ROOT: plan.stateRoot,
    KILO_DEV_REGISTRY_PATH: plan.registryPath,
    KILO_DEV_BROKER_KEY_SECRET: plan.secrets.brokerKeySecret,
    KILO_DEV_ISOLATED_INSTANCE: plan.instanceId,
    KILO_ISOLATED_INSTANCE: plan.instanceId,
    NEXTAUTH_SECRET: plan.secrets.nextauthSecret,
    INTERNAL_API_SECRET: plan.secrets.internalApiSecret,
    CALLBACK_TOKEN_SECRET: plan.secrets.callbackTokenSecret,
    POSTGRES_URL: postgresUrl,
    POSTGRES_SCRIPT_URL: postgresUrl,
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE: postgresUrl,
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_PRIMARY_STATE_DB: postgresUrl,
    CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_EXPORT_WAREHOUSE_DB: postgresUrl,
    REDIS_URL: `redis://localhost:${plan.ports.redis}`,
    UPSTASH_REDIS_REST_URL: origins.redisHttp,
    UPSTASH_REDIS_REST_TOKEN: 'example_token',
    APP_URL_OVERRIDE: web,
    NEXTAUTH_URL: web,
    KILO_DEV_ORIGIN: web,
    AI_GATEWAY_URL: origins.aiGateway,
    AI_GATEWAY_PORT: String(plan.ports.aiGateway),
    AI_GATEWAY_WEB_PORT: String(plan.ports.web),
    STS_URL: origins.sts,
    O11Y_SERVICE_URL: origins.eventService,
    FAKE_LLM_URL: origins.fakeLlm,
    KILOCODE_BACKEND_BASE_URL: web,
    KILO_OPENROUTER_BASE: `${web}/api`,
    CLOUD_AGENT_NEXT_API_URL: origins.cloudAgentNext,
    STRIPE_SECRET_KEY: 'sk_test_local_isolated',
    STRIPE_WEBHOOK_SECRET: plan.secrets.stripeWebhookSecret,
    STRIPE_API_BASE_URL: mocks.origins.stripe,
    STYTCH_PROJECT_ID: 'project-test-local-isolated',
    STYTCH_PROJECT_SECRET: plan.secrets.stytchProjectSecret,
    NEXT_PUBLIC_STYTCH_PROJECT_ENV: 'test',
    STYTCH_API_BASE_URL: mocks.origins.stytch,
    STYTCH_FRAUD_API_BASE_URL: mocks.origins.stytch,
    EMAIL_SIGNUPS_ENABLED: 'true',
    UTS_PG_DATABASE: plan.names.database,
    UTS_PG_CONTAINER: plan.names.containers.identityDb,
    UTS_PG_PORT: String(plan.ports.identityDb),
    UTS_PG_APP_A_PASSWORD: plan.secrets.nextauthSecret.slice(0, 32),
    UTS_PG_PAT_A_PASSWORD: plan.secrets.internalApiSecret.slice(0, 32),
    UTS_PG_READER_A_PASSWORD: plan.secrets.callbackTokenSecret.slice(0, 32),
    UTS_PG_IMPORT_PASSWORD: plan.secrets.brokerKeySecret.slice(0, 32),
    UTS_PG_SUPERUSER_PASSWORD: plan.secrets.ownershipToken.slice(0, 32),
    ...(process.arch === 'arm64' ? { MINIFLARE_CONTAINER_EGRESS_IMAGE: ARM64_EGRESS_IMAGE } : {}),
  };
  return env;
}

export function buildUtsVarOverrides(
  mocks: Pick<BoundaryMocks, 'origins'>
): Record<string, string> {
  return {
    UTS_MAILGUN_DOMAIN: 'local.test',
    UTS_MAIL_FROM: 'Kilo <signin@local.test>',
    UTS_TURNSTILE_SITE_KEY: 'local-turnstile-site-key',
    UTS_MAIL_ALLOWED_RECIPIENTS: '@example.test',
    SIGNIN_DEV_ENDPOINTS: JSON.stringify({
      mail: {
        mailgun: mocks.origins.mailgun,
        turnstile: `${mocks.origins.turnstile}/turnstile/v0/siteverify`,
      },
    }),
  };
}

const BASE_PORT_BY_KEY = new Map<string, number>([
  ...Object.entries(ISOLATED_BASE_PORTS).map(
    ([key, port]) => [String(port), port] as [string, number]
  ),
  ['3000', 3000],
]);

/**
 * Rewrites literal loopback origins in a rendered Worker config to the instance's offset ports.
 * Seeded development profiles still carry base `http://localhost:<base>` values.
 */
export function rewriteLoopbackPorts(
  value: unknown,
  plan: Pick<IsolatedEnvironmentPlan, 'portOffset'>
): unknown {
  if (typeof value === 'string') {
    return value.replace(
      /((?:https?|wss?):\/\/)(localhost|host\.docker\.internal|127\.0\.0\.1):(\d{2,5})/g,
      (match, scheme: string, host: string, portText: string) => {
        const basePort = Number(portText);
        const known = BASE_PORT_BY_KEY.get(portText);
        if (known === undefined) return match;
        return `${scheme}${host}:${basePort + plan.portOffset}`;
      }
    );
  }
  if (Array.isArray(value)) return value.map(item => rewriteLoopbackPorts(item, plan));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, rewriteLoopbackPorts(child, plan)])
    );
  }
  return value;
}

export type RuntimeLocalVars = {
  RUNTIME_STARTUP_MODE: 'downloaded';
  NATIVE_RUNTIME_IMAGE: 'runtime-free';
  RUNTIME_RELEASE_DESCRIPTOR: string;
  RUNTIME_RELEASE_DESCRIPTOR_KILO2?: string;
};

type CloudContainerImage = { dockerfile?: string; image?: string; [key: string]: unknown };
type CloudContainer = {
  images?: Record<string, CloudContainerImage>;
  image?: string;
  image_build_context?: string;
  [key: string]: unknown;
};

function localizeCloudAgentContainers(
  containers: CloudContainer[] | undefined,
  directory: string
): CloudContainer[] | undefined {
  return containers?.map(container => {
    const images = Object.fromEntries(
      Object.entries(container.images ?? {}).map(([name, image]) => [
        name,
        {
          ...image,
          ...(typeof image.dockerfile === 'string'
            ? { dockerfile: resolve(directory, image.dockerfile) }
            : {}),
          ...(typeof image.image === 'string' && image.image.startsWith('.')
            ? { image: resolve(directory, image.image) }
            : {}),
        },
      ])
    );
    return {
      ...container,
      ...(container.image !== undefined && container.image.startsWith('.')
        ? { image: resolve(directory, container.image) }
        : {}),
      ...(container.image_build_context !== undefined
        ? { image_build_context: resolve(directory, container.image_build_context) }
        : {}),
      ...(container.images === undefined ? {} : { images }),
    };
  });
}

export function renderCloudAgentNextConfig(
  plan: IsolatedEnvironmentPlan,
  runtimeVars: RuntimeLocalVars
): Record<string, unknown> {
  if (runtimeVars.RUNTIME_STARTUP_MODE !== 'downloaded') {
    throw new Error('Isolated Cloud Agent Next must use downloaded runtime startup');
  }
  if (runtimeVars.NATIVE_RUNTIME_IMAGE !== 'runtime-free') {
    throw new Error('Isolated Cloud Agent Next must use the runtime-free image');
  }
  const directory = join(plan.worktreeRoot, 'services', 'cloud-agent-next');
  const original = parseJsonc(readFileSync(join(directory, 'wrangler.jsonc'), 'utf8')) as Record<
    string,
    unknown
  > & {
    env?: { dev?: Record<string, unknown> };
  };
  const { env: envBlock, ...base } = original;
  const profile = envBlock?.dev;
  if (profile === undefined) throw new Error('Missing cloud-agent-next dev profile');
  const merged: Record<string, unknown> = { ...base, ...profile };
  delete merged.env;
  merged.main = resolve(directory, String(merged.main));
  merged.dev = {
    ...(typeof merged.dev === 'object' && merged.dev !== null ? merged.dev : {}),
    port: ISOLATED_BASE_PORTS.cloudAgentNext + plan.portOffset,
    local_protocol: 'http',
    ip: '127.0.0.1',
  };
  merged.containers = localizeCloudAgentContainers(
    merged.containers as CloudContainer[] | undefined,
    directory
  );
  merged.routes = [];

  const config = rewriteLoopbackPorts(merged, plan) as Record<string, unknown>;
  const vars = config.vars as Record<string, unknown>;
  const postgresUrl = planPostgresUrl(plan);
  config.hyperdrive = (Array.isArray(config.hyperdrive) ? config.hyperdrive : []).map(entry =>
    entry !== null && typeof entry === 'object'
      ? { ...(entry as Record<string, unknown>), localConnectionString: postgresUrl }
      : entry
  );
  config.services = (Array.isArray(config.services) ? config.services : []).map(binding => {
    if (binding === null || typeof binding !== 'object') return binding;
    const record = binding as Record<string, unknown>;
    if (record.service === 'session-sync-local') return { ...record, service: 'session-sync' };
    return record;
  });
  config.vars = {
    ...vars,
    KILO_PORT_OFFSET: String(plan.portOffset),
    WORKER_ENV: 'development',
    STS_ENVIRONMENT: 'development',
    STS_ISSUER: plan.origins.sts,
    STS_RESOURCE_ORIGIN: plan.origins.cloudAgentNext,
    SECRETS_SOURCE: 'sts',
    STS_BROKER_CALLER_HMAC_KEY: localBrokerCallerKey(
      'cloud-agent-next',
      plan.secrets.brokerKeySecret
    ),
    WORKER_URL: plan.origins.cloudAgentNext,
    KILOCODE_BACKEND_BASE_URL: plan.origins.web,
    KILO_OPENROUTER_BASE: `${plan.origins.web}/api`,
    KILO_SESSION_INGEST_URL: plan.origins.sessionIngest,
    WS_ALLOWED_ORIGINS: `${plan.origins.web},http://host.docker.internal:${plan.ports.web}`,
    RUNTIME_STARTUP_MODE: runtimeVars.RUNTIME_STARTUP_MODE,
    NATIVE_RUNTIME_IMAGE: runtimeVars.NATIVE_RUNTIME_IMAGE,
    RUNTIME_RELEASE_DESCRIPTOR: runtimeVars.RUNTIME_RELEASE_DESCRIPTOR,
    ...(runtimeVars.RUNTIME_RELEASE_DESCRIPTOR_KILO2 === undefined
      ? {}
      : { RUNTIME_RELEASE_DESCRIPTOR_KILO2: runtimeVars.RUNTIME_RELEASE_DESCRIPTOR_KILO2 }),
  };
  return config;
}

export function writeRenderedFiles(plan: IsolatedEnvironmentPlan): void {
  for (const path of [
    plan.configDir,
    plan.logsDir,
    plan.stateRoot,
    plan.authDir,
    dirname(plan.registryPath),
  ]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
}

export function writeCloudAgentNextConfig(
  plan: IsolatedEnvironmentPlan,
  config: Record<string, unknown>
): { configPath: string; varsPath: string } {
  const directory = join(plan.configDir, 'cloud-agent-next');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const configPath = join(directory, 'wrangler.jsonc');
  const varsPath = join(directory, 'worker.dev.vars');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(varsPath, '', { mode: 0o600 });
  return { configPath, varsPath };
}

export function nextDistDir(plan: IsolatedEnvironmentPlan, app: 'web' | 'ai-gateway'): string {
  const appDir = join(plan.worktreeRoot, 'apps', app);
  const target = join(plan.stateRoot, 'next', app);
  return relative(appDir, target);
}
