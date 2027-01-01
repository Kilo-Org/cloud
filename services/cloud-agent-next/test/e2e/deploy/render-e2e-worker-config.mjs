import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parse } from 'jsonc-parser';

const packageDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const sourceConfigPath = join(packageDir, 'wrangler.jsonc');
const targetConfigPath = join(packageDir, '.wrangler', 'wrangler.e2e-test.jsonc');
const localTargetConfigPath = join(packageDir, '.wrangler', 'wrangler.e2e-local.jsonc');
const e2eWorkersTestTargetConfigPath = join(packageDir, '.wrangler', 'wrangler.e2e-workers.jsonc');
const localDevVarsPath = join(packageDir, '.wrangler', '.dev.vars.e2e-local');
const runtimeDevVarsPath = join(packageDir, '.dev.vars');
const e2eEntryPath = '../src/e2e-entry.ts';
const E2E_WORKER_NAME = 'cloud-agent-e2e-test';
const E2E_WORKERS_TEST_WORKER_NAME = 'cloud-agent-e2e-workers-test';
const fakeLlmSourceConfigPath = join(packageDir, 'test', 'e2e', 'wrangler.fake-llm.jsonc');
const fakeLlmTargetConfigPath = join(
  packageDir,
  'test',
  'e2e',
  '.wrangler',
  'wrangler.fake-llm.jsonc'
);

const CALLBACK_QUEUE = 'cloud-agent-next-callback-queue';
const CALLBACK_QUEUE_E2E = 'cloud-agent-next-callback-queue-e2e-test';

// Keys copied from the source config unchanged. They carry runtime settings, not
// account resources. Every other top-level key is left out on purpose: routes,
// schedules, service bindings, Hyperdrive, R2, KV, D1, AI, analytics, Secrets
// Store and logpush all reach production. A binding added to wrangler.jsonc later
// stays out of the e2e Worker until it is reviewed here.
const COPIED_KEYS = [
  'account_id',
  'compatibility_date',
  'compatibility_flags',
  'upload_source_maps',
  'version_metadata',
  'rules',
  'observability',
  'placement',
];

// The one Secrets Store secret the e2e Worker binds: the development signing key.
const E2E_SIGNING_SECRET = {
  binding: 'NEXTAUTH_SECRET',
  store_id: '342a86d9e3a94da698e82d0c6e2a36f0',
  secret_name: 'NEXTAUTH_SECRET_DEV',
};

const HOSTNAME_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// Native Cloudflare Containers is the only runtime, so the E2E Worker boots the
// same `SandboxContainers` class as production.
const E2E_CONTAINER_CLASSES = new Set(['SandboxContainers']);
// Preserve the deployed E2E Worker's old migration history. These namespaces
// were omitted before v15 and must be created under a new E2E tag.
const HISTORICALLY_OMITTED_CLASSES = new Set([
  'SandboxSmall',
  'SandboxDIND',
  'SandboxCodeReview',
  'SandboxContainment',
  'SandboxSmallContainment',
  'SandboxCodeReviewContainment',
  'SandboxContainers',
]);
const E2E_RUNTIME_MIGRATION = {
  tag: 'v15-e2e',
  // This applied migration must stay fixed when the current container set changes.
  // The retired containment classes stay exported as tombstones, so it remains valid.
  new_sqlite_classes: ['SandboxContainment', 'SandboxSmallContainment', 'SandboxContainers'],
};

const E2E_CALLBACK_CLASS = 'E2eCallbackSink';
const E2E_CALLBACK_BINDING = 'E2E_CALLBACK_SINK';
const E2E_CALLBACK_MIGRATION = {
  new_sqlite_classes: [E2E_CALLBACK_CLASS],
  tag: 'v10-e2e',
};

const STRICTLY_PUBLIC_FETCH_FLAG = 'global_fetch_strictly_public';

/**
 * The callback sink is a new class, so it needs both a binding and a migration.
 * The migration is inserted directly after the production `v10` tag — never
 * appended after the cloned production migrations — so every production tag
 * keeps its position when production later adds a new one.
 */
function insertCallbackMigration(migrations) {
  const cloned = (migrations ?? []).map(entry => structuredClone(entry));
  const v10Index = cloned.findIndex(entry => entry.tag === 'v10');
  if (v10Index === -1) {
    throw new Error(
      "cannot insert the e2e migration: the production anchor tag 'v10' is missing from the source migrations; refusing to append after cloned production migrations"
    );
  }
  cloned.splice(v10Index + 1, 0, structuredClone(E2E_CALLBACK_MIGRATION));
  return cloned;
}

function withCallbackBinding(durableObjects) {
  return {
    ...durableObjects,
    bindings: [
      ...(durableObjects?.bindings ?? []),
      { class_name: E2E_CALLBACK_CLASS, name: E2E_CALLBACK_BINDING },
    ],
  };
}

/**
 * The Worker delivers callbacks to its own origin, which requires the
 * strict-public fetch flag. With it, those requests re-enter Cloudflare's front
 * door like any Internet request, including the Access application in front of
 * the e2e hostname. It belongs only in the rendered e2e configs.
 */
function withStrictlyPublicFetch(config) {
  const flags = config.compatibility_flags ?? ['nodejs_compat'];
  config.compatibility_flags = flags.includes(STRICTLY_PUBLIC_FETCH_FLAG)
    ? flags
    : [...flags, STRICTLY_PUBLIC_FETCH_FLAG];
  return config;
}

function routeHost(route) {
  return String(typeof route === 'string' ? route : route.pattern)
    .replace(/^[a-z]+:\/\//i, '')
    .split('/')[0]
    .toLowerCase();
}

function hostsOverlap(a, b) {
  const pattern = host =>
    new RegExp(`^${host.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
  return a === b || pattern(a).test(b) || pattern(b).test(a);
}

/**
 * A private hostname of the e2e stack: one custom domain that the e2e Access
 * application must protect. It must be a plain hostname that no route of the
 * source config covers, and never a `workers.dev` address.
 */
function requirePrivateHostname(variable, hostname, sourceConfig) {
  if (typeof hostname !== 'string' || !HOSTNAME_PATTERN.test(hostname)) {
    throw new Error(
      `${variable} must be a plain lowercase hostname without scheme, port, path or wildcard.`
    );
  }
  if (hostname === 'workers.dev' || hostname.endsWith('.workers.dev')) {
    throw new Error(`${variable} must not be a workers.dev address.`);
  }
  const sourceRoutes = sourceConfig.routes ?? (sourceConfig.route ? [sourceConfig.route] : []);
  if (sourceRoutes.some(route => hostsOverlap(routeHost(route), hostname))) {
    throw new Error(`${variable} overlaps a production route of the source config.`);
  }
  return hostname;
}

/** The optional private hostname of the e2e Worker. */
export function requireE2eWorkerHostname(hostname, sourceConfig) {
  return requirePrivateHostname('E2E_WORKER_HOSTNAME', hostname, sourceConfig);
}

/**
 * The fake-LLM Worker for the deployed stack. Its checked-in config has no
 * address; this render adds exactly the one Access-protected custom domain,
 * keeps workers.dev and preview URLs off, and replaces the local
 * `ENVIRONMENT=development` with its own Access application's audience and team
 * domain, which its gate verifies. The rendered file lives in
 * `test/e2e/.wrangler/`, so `main` and `$schema` move one directory up.
 */
export function buildFakeLlmConfig(sourceConfig, { hostname, access }) {
  const host = requirePrivateHostname('E2E_FAKE_LLM_HOSTNAME', hostname, sourceConfig);
  const verified = requireE2eAccess(access, 'E2E_FAKE_LLM_ACCESS_AUD');
  const config = structuredClone(sourceConfig);
  config.$schema = '../../../node_modules/wrangler/config-schema.json';
  config.main = `../${sourceConfig.main}`;
  config.workers_dev = false;
  config.preview_urls = false;
  config.routes = [{ pattern: host, custom_domain: true }];
  const { ENVIRONMENT: _local, ...vars } = config.vars ?? {};
  config.vars = {
    ...vars,
    E2E_ACCESS_AUD: verified.aud,
    E2E_ACCESS_TEAM_DOMAIN: verified.teamDomain,
  };
  return config;
}

/**
 * The Access application in front of a hostname: its audience tag and team
 * domain. Each e2e Worker's gate refuses every request whose
 * `Cf-Access-Jwt-Assertion` does not verify against them.
 */
export function requireE2eAccess(access, audVariable = 'E2E_ACCESS_AUD') {
  if (!/^[a-f0-9]{64}$/.test(access?.aud ?? '')) {
    throw new Error(`${audVariable} must be the Access application audience tag (64 hex).`);
  }
  if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(access?.teamDomain ?? '')) {
    throw new Error('E2E_ACCESS_TEAM_DOMAIN must be <team>.cloudflareaccess.com.');
  }
  return access;
}

/**
 * Only the callback queue, renamed to the e2e queue; every other queue is
 * production's. A dead-letter queue would be production's too, so it is dropped.
 */
function callbackQueueOnly(queues) {
  const rename = ({ dead_letter_queue: _deadLetterQueue, ...entry }) => ({
    ...entry,
    queue: CALLBACK_QUEUE_E2E,
  });
  return {
    producers: (queues?.producers ?? []).filter(p => p.queue === CALLBACK_QUEUE).map(rename),
    consumers: (queues?.consumers ?? []).filter(c => c.queue === CALLBACK_QUEUE).map(rename),
  };
}

/**
 * Render the Worker test suite config used by `vitest.e2e-workers.config.ts`.
 * Runtime settings that must match production are derived from `wrangler.jsonc`
 * so the test Worker cannot drift when production adds compatibility flags,
 * SQL rules, Durable Object bindings or migrations. Only the test-only name,
 * vars and local Hyperdrive placeholder id stay explicit; account resources
 * such as services, queues, R2 bindings and Secrets Store bindings are omitted.
 */
export function buildE2eWorkersTestConfig(sourceConfig) {
  const source = structuredClone(sourceConfig);
  /** @type {Record<string, any>} */
  const config = {
    $schema: '../node_modules/wrangler/config-schema.json',
    name: E2E_WORKERS_TEST_WORKER_NAME,
    main: e2eEntryPath,
    compatibility_date: source.compatibility_date,
    compatibility_flags: [...(source.compatibility_flags ?? ['nodejs_compat'])],
    rules: source.rules,
    vars: {
      // The e2e entry skips its Cloudflare Access check only in development; the
      // Access gate itself is covered by src/e2e-surface/access-gate.test.ts.
      ENVIRONMENT: 'development',
      CLOUD_WAKEUP_ORG_IDS: '',
      NEXTAUTH_SECRET: 'cloud-agent-e2e-workers-test-secret',
      INTERNAL_API_SECRET: 'cloud-agent-e2e-workers-test-internal-secret',
    },
    hyperdrive: (source.hyperdrive ?? []).map(entry => ({
      binding: entry.binding,
      id: '00000000000000000000000000000000',
      localConnectionString: entry.localConnectionString,
    })),
    durable_objects: withCallbackBinding(source.durable_objects),
    migrations: insertCallbackMigration(source.migrations),
  };
  withStrictlyPublicFetch(config);
  return config;
}

export function renderE2eWorkersTest() {
  const source = parse(readFileSync(sourceConfigPath, 'utf8'));
  const rendered = buildE2eWorkersTestConfig(source);
  mkdirSync(dirname(e2eWorkersTestTargetConfigPath), { recursive: true });
  writeFileSync(e2eWorkersTestTargetConfigPath, `${JSON.stringify(rendered, null, 2)}\n`);
  return e2eWorkersTestTargetConfigPath;
}

/**
 * Render the deployed e2e Worker. It owns its Durable Objects, container and
 * callback queue, binds only the development signing key, and has no public
 * address: `workers.dev` and preview URLs are off, and the only possible route is
 * the optional custom domain, which requires its Access application.
 */
export function buildE2eWorkerConfig(sourceConfig, overrides) {
  const { workerHostname, access, fakeLlmHostname } = overrides;
  const source = structuredClone(sourceConfig);
  const hostname =
    workerHostname === undefined ? undefined : requireE2eWorkerHostname(workerHostname, source);
  const verifiedAccess = hostname === undefined ? undefined : requireE2eAccess(access);
  const fakeLlm = requirePrivateHostname('E2E_FAKE_LLM_HOSTNAME', fakeLlmHostname, source);
  if (fakeLlm === hostname) {
    throw new Error('E2E_FAKE_LLM_HOSTNAME must differ from E2E_WORKER_HOSTNAME.');
  }

  /** @type {Record<string, any>} */
  const config = {
    $schema: '../node_modules/wrangler/config-schema.json',
    name: E2E_WORKER_NAME,
    main: e2eEntryPath,
  };
  for (const key of COPIED_KEYS) {
    if (source[key] !== undefined) config[key] = source[key];
  }
  config.workers_dev = false;
  config.preview_urls = false;
  // The scheduled handlers read and delete report data over Hyperdrive; an empty
  // list also removes schedules a previous deploy left on the script.
  config.triggers = { crons: [] };
  if (hostname !== undefined) {
    config.routes = [{ pattern: hostname, custom_domain: true }];
  }

  // The STS broker authorizes on `props.caller`, which must equal the Worker's own name, and this
  // render renames the Worker. The E2E Worker therefore loses the binding, so it reads no bundle
  // and mints no service token; it runs outside production, where `SECRETS_SOURCE` is pinned below
  // to keep it on the legacy bindings. A rendered config is not covered by
  // services/sts/test/repo/worker-configs.ts, so the render does this itself.
  config.services = (config.services ?? []).filter(binding => binding.binding !== 'STS');
  if (config.services.length === 0) delete config.services;

  const removedContainerClasses = new Set(
    (source.containers ?? [])
      .map(entry => entry.class_name)
      .filter(className => !E2E_CONTAINER_CLASSES.has(className))
  );

  config.containers = (source.containers ?? [])
    .filter(entry => E2E_CONTAINER_CLASSES.has(entry.class_name))
    .map(entry => rebaseContainers([entry])[0]);

  // Only this script's own namespaces: a binding with `script_name` would reach
  // another Worker's objects.
  config.durable_objects = {
    bindings: (source.durable_objects?.bindings ?? []).filter(
      binding =>
        binding.script_name === undefined && !removedContainerClasses.has(binding.class_name)
    ),
  };

  const runtimeAnchorIndex = (source.migrations ?? []).findIndex(entry => entry.tag === 'v15');
  if (runtimeAnchorIndex === -1) {
    throw new Error(
      "cannot insert the e2e runtime migration: production anchor tag 'v15' is missing"
    );
  }
  const survivingMigrations = (source.migrations ?? [])
    .map((entry, index) => {
      const omittedMigrationClasses = new Set([
        ...removedContainerClasses,
        ...(index <= runtimeAnchorIndex ? HISTORICALLY_OMITTED_CLASSES : []),
      ]);
      const migration = { ...entry };
      if (entry.new_sqlite_classes) {
        migration.new_sqlite_classes = entry.new_sqlite_classes.filter(
          className => !omittedMigrationClasses.has(className)
        );
      }
      if (entry.new_classes) {
        migration.new_classes = entry.new_classes.filter(
          className => !omittedMigrationClasses.has(className)
        );
      }
      if (entry.deleted_classes) {
        migration.deleted_classes = entry.deleted_classes.filter(
          className => !omittedMigrationClasses.has(className)
        );
      }
      return migration;
    })
    .filter(
      entry =>
        (entry.new_sqlite_classes?.length ?? 0) +
          (entry.new_classes?.length ?? 0) +
          (entry.deleted_classes?.length ?? 0) >
        0
    );
  config.migrations = insertCallbackMigration(survivingMigrations);
  const anchorIndex = config.migrations.findIndex(entry => entry.tag === 'v15');
  if (anchorIndex === -1) {
    throw new Error(
      "cannot insert the e2e runtime migration: production anchor tag 'v15' is empty"
    );
  }
  config.migrations.splice(anchorIndex + 1, 0, structuredClone(E2E_RUNTIME_MIGRATION));

  config.durable_objects = withCallbackBinding(config.durable_objects);
  withStrictlyPublicFetch(config);

  const fakeLlmUrl = `https://${fakeLlm}`;
  const vars = {
    ...source.vars,
    KILOCODE_BACKEND_BASE_URL: 'https://api.kilo.ai',
    // The e2e stack validates its models against the fake Worker, which serves
    // the same route shape as the official backend. Production never sets this.
    E2E_MODEL_VALIDATION_BASE_URL: fakeLlmUrl,
    KILO_OPENROUTER_BASE: `${fakeLlmUrl}/api/openrouter`,
    // The fake LLM's Access-protected origin: the e2e entry stamps the service
    // token on the Worker's and the sandboxes' requests to it.
    E2E_FAKE_LLM_URL: fakeLlmUrl,
    WS_ALLOWED_ORIGINS: 'https://app.kilo.ai,https://api.kilo.ai,http://localhost:3000',
    TOOL_CGROUP_ORG_IDS: '*',
    TOOL_CGROUP_MODE: 'enforce',
    TOOL_CGROUP_RESERVE_MB: '1024',
    TOOL_CGROUP_CPU_WEIGHT: '50',
    // The suite runs every scenario through one funded test account, so its own
    // churn would trip the per-account concurrent-container cap.
    CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED: 'true',
    // The rendered Worker holds no `STS` binding (dropped above) and reads the legacy bindings
    // this stack deploys. `e2e` is not production, so the pinned selector keeps it on them; the
    // production manifest has no selector and always reads STS.
    ENVIRONMENT: 'e2e',
    SECRETS_SOURCE: 'secrets-store',
  };
  // Without its hostname the Worker has no address, so it must not inherit
  // production's, and the e2e entry refuses every request. With it, callbacks
  // and sandbox traffic address the Worker only at this Access hostname.
  if (hostname === undefined) delete vars.WORKER_URL;
  else {
    vars.WORKER_URL = `https://${hostname}`;
    vars.E2E_ACCESS_AUD = verifiedAccess.aud;
    vars.E2E_ACCESS_TEAM_DOMAIN = verifiedAccess.teamDomain;
  }
  // Production service bindings are not copied, so the E2E Worker has no UTS feed to authorize a
  // UTS bearer against.
  config.vars = vars;

  config.secrets_store_secrets = [structuredClone(E2E_SIGNING_SECRET)];
  config.queues = callbackQueueOnly(source.queues);

  return config;
}

const isMain = (() => {
  try {
    return pathToFileURL(process.argv[1]).href === import.meta.url;
  } catch {
    return false;
  }
})();

/**
 * Rebase one relative container image for a config written under `.wrangler/`.
 * Only `./`-relative images move; absolute or registry references stay.
 */
function rebaseImage(image) {
  return typeof image === 'string' && image.startsWith('./') ? `../${image.slice(2)}` : image;
}

function rebaseContainers(containers) {
  return (containers ?? []).map(entry => ({
    ...entry,
    ...(typeof entry.image === 'string' ? { image: rebaseImage(entry.image) } : {}),
    ...(entry.images
      ? {
          images: Object.fromEntries(
            Object.entries(entry.images).map(([name, image]) => [
              name,
              { ...image, dockerfile: rebaseImage(image.dockerfile) },
            ])
          ),
        }
      : {}),
  }));
}

function readDevVars(filePath) {
  let content;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  const vars = {};
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    vars[match[1]] = value;
  }
  return vars;
}

function httpsOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

/**
 * Local e2e config for `wrangler dev --env dev`. It keeps the preserved `env.dev`
 * but rebases every relative path for the `.wrangler/` location: the top-level
 * and `env.dev` container images both resolve one directory up. The callback
 * binding is a DO binding, so it must be written into `env.dev` too; migrations
 * are inherited from the top level, where the e2e tag is inserted directly after
 * `v10`. The surface secret is not rendered here: it is delivered through the
 * generated `.wrangler/.dev.vars` (see `renderLocal`).
 */
export function buildLocalE2eWorkerConfig(sourceConfig, { workerUrl } = {}) {
  const config = structuredClone(sourceConfig);

  config.$schema = '../node_modules/wrangler/config-schema.json';
  config.main = e2eEntryPath;
  config.containers = rebaseContainers(config.containers);
  // Wrangler dev synthesizes the request origin from the configured route, so
  // keeping the production route makes the Worker see itself at
  // `http://cloud-agent-next.kilosessions.ai` and its callback self-fetch 404s.
  // The deployed e2e config already drops routes; local parity does the same so
  // the origin is the incoming host (the public tunnel).
  delete config.routes;
  delete config.account_id;
  config.build = { command: 'test "$WRANGLER_COMMAND" = dev' };
  config.migrations = insertCallbackMigration(config.migrations);
  config.durable_objects = withCallbackBinding(config.durable_objects);
  withStrictlyPublicFetch(config);

  if (config.env?.dev) {
    config.env.dev.containers = rebaseContainers(config.env.dev.containers);
    config.env.dev.durable_objects = withCallbackBinding(config.env.dev.durable_objects);
    const dev = config.env.dev;
    dev.name = 'cloud-agent-next';
    dev.vars = {
      ...dev.vars,
      SECRETS_SOURCE: 'sts',
      STS_ENVIRONMENT: 'development',
      STS_ISSUER: 'http://localhost:8825',
    };
    const capturedWorkerOrigin = httpsOrigin(workerUrl);
    if (capturedWorkerOrigin !== undefined) {
      dev.vars.WORKER_URL = capturedWorkerOrigin;
    }
    dev.services = [
      ...(dev.services ?? []).filter(binding => binding.binding !== 'STS'),
      {
        binding: 'STS',
        service: 'sts-local',
        entrypoint: 'SecretsBroker',
        props: { caller: 'cloud-agent-next' },
      },
    ];
    dev.secrets_store_secrets = [];
  }

  return config;
}

export function renderLocal() {
  const source = parse(readFileSync(sourceConfigPath, 'utf8'));
  const rendered = buildLocalE2eWorkerConfig(source, {
    workerUrl: readDevVars(runtimeDevVarsPath).WORKER_URL,
  });
  mkdirSync(dirname(localTargetConfigPath), { recursive: true });
  writeFileSync(localTargetConfigPath, `${JSON.stringify(rendered, null, 2)}\n`);
  writeFileSync(localDevVarsPath, '', { mode: 0o600 });
  console.log(`Rendered ${localTargetConfigPath}`);
}

if (isMain) {
  const isLocal = process.argv.includes('--local');
  if (isLocal) {
    try {
      renderLocal();
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
  } else if (process.argv.includes('--fake-llm')) {
    let rendered;
    try {
      rendered = buildFakeLlmConfig(parse(readFileSync(fakeLlmSourceConfigPath, 'utf8')), {
        hostname: process.env.E2E_FAKE_LLM_HOSTNAME,
        access: {
          aud: process.env.E2E_FAKE_LLM_ACCESS_AUD ?? '',
          teamDomain: process.env.E2E_ACCESS_TEAM_DOMAIN ?? '',
        },
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }
    mkdirSync(dirname(fakeLlmTargetConfigPath), { recursive: true });
    writeFileSync(fakeLlmTargetConfigPath, `${JSON.stringify(rendered, null, 2)}\n`);
    console.log(`Rendered ${fakeLlmTargetConfigPath}`);
  } else {
    const workerHostname = process.env.E2E_WORKER_HOSTNAME || undefined;
    const access = {
      aud: process.env.E2E_ACCESS_AUD ?? '',
      teamDomain: process.env.E2E_ACCESS_TEAM_DOMAIN ?? '',
    };
    const runtimeConfigPath = join(packageDir, 'wrangler.runtime-generated.json');
    if (!existsSync(runtimeConfigPath)) {
      throw new Error(
        'Prepare the exact-SHA runtime deployment before rendering deployed E2E configuration (scripts/prepare-runtime-deploy.ts production <source-sha>).'
      );
    }
    const sourceConfig = parse(readFileSync(runtimeConfigPath, 'utf8'));
    if (
      sourceConfig.vars?.RUNTIME_STARTUP_MODE !== 'downloaded' ||
      sourceConfig.vars?.NATIVE_RUNTIME_IMAGE !== 'runtime-free' ||
      !sourceConfig.vars?.RUNTIME_RELEASE_DESCRIPTOR
    ) {
      throw new Error(
        'Deployed E2E requires a verified downloaded runtime-free deployment configuration.'
      );
    }
    let rendered;
    try {
      rendered = buildE2eWorkerConfig(sourceConfig, {
        workerHostname,
        access,
        fakeLlmHostname: process.env.E2E_FAKE_LLM_HOSTNAME,
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    }

    mkdirSync(dirname(targetConfigPath), { recursive: true });
    writeFileSync(targetConfigPath, `${JSON.stringify(rendered, null, 2)}\n`);
    console.log(`Rendered ${targetConfigPath}`);
  }
}
