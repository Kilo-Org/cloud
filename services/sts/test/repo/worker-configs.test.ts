import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { STS_CREDENTIAL_ISSUANCE_PUBLISH, isRegisteredStsScope } from '@kilocode/sts-contracts';
import { describe, expect, it } from 'vitest';
import { experimental_readRawConfig } from 'wrangler';
import { z } from 'zod';
import { parsePolicySources } from '../../src/policy/load';
import { PolicySchema } from '../../src/policy/schema';
import { repoRoot, shippedPolicySources } from './repo';
import {
  AUDIT_RELAY_DEPLOYMENTS,
  CLASSIFIED_KEYS,
  GITHUB_APP_RELAY_PRODUCTION_URL,
  LOGPUSH_EXCEPTIONS,
  type WorkerConfig,
  auditRelayOidcProblems,
  deployConfigEntries,
  deployedWorkerConfigPaths,
  internalWorkerProblems,
  isDeployedWorkerConfig,
  logpushProblems,
  stsVarProblems,
  parseWorkerConfig,
  trackedPaths,
  workerBindingPolicyProblems,
  workerConfigPaths,
  workerConfigProblems,
} from './worker-configs';

/**
 * Reads a config with Wrangler's own JSON, JSONC and TOML parser, the one a deploy uses. It lives
 * in this test file because wrangler's published types re-export from `@cloudflare/workers-utils`,
 * which wrangler does not ship, so type-aware lint sees the function as `error` typed everywhere
 * but `*.test.ts`.
 */
const readWorkerConfig = (root: string, path: string) =>
  parseWorkerConfig(path, experimental_readRawConfig({ config: join(root, path) }).rawConfig);

const ALL_ENVIRONMENTS = ['development', 'production'];
const PATH = 'services/consumer/wrangler.jsonc';
const productionLeaseTargets = JSON.parse(
  String(
    readWorkerConfig(repoRoot, 'services/sts/wrangler.jsonc').config.vars
      ?.DB_MIGRATION_LEASE_TARGETS
  )
) as Record<'app' | 'uts', { clientHost: string }>;
const PROD_APP_SUPABASE_HOST = productionLeaseTargets.app.clientHost;
const PROD_UTS_SUPABASE_HOST = productionLeaseTargets.uts.clientHost;

const shippedPolicies = () =>
  Object.values(parsePolicySources(shippedPolicySources())).map(document =>
    PolicySchema.parse(document)
  );

const repoConfigs = () => workerConfigPaths(repoRoot).map(path => readWorkerConfig(repoRoot, path));

const workerBindingPolicy = (workload: string, environments = ALL_ENVIRONMENTS) =>
  PolicySchema.parse({ workload, environments, identity: { kind: 'worker-binding' }, secrets: [] });

/** Every block of a secret-holding fixture inherits this unless it sets its own. */
const NO_TRACES = { observability: { enabled: true, traces: { enabled: false } } };

const consumer = (raw: Record<string, unknown>, path = PATH) =>
  parseWorkerConfig(path, { name: 'consumer', ...NO_TRACES, ...raw });

const stsFixture = () =>
  parseWorkerConfig('services/sts/wrangler.jsonc', {
    name: 'sts',
    ...NO_TRACES,
    vars: { STS_ENVIRONMENT: 'production' },
    queues: { producers: [{ binding: 'AUDIT_QUEUE', queue: 'kilo-audit' }] },
    env: {
      local: {
        name: 'sts-local',
        vars: { STS_ENVIRONMENT: 'development' },
        queues: { producers: [{ binding: 'AUDIT_QUEUE', queue: 'kilo-audit-local' }] },
      },
    },
  });

const stsBinding = (service: string, extra: Record<string, unknown> = {}) => ({
  binding: 'STS',
  service,
  entrypoint: 'SecretsBroker',
  props: { caller: 'consumer' },
  ...extra,
});

const problemsOf = (...configs: WorkerConfig[]) =>
  workerConfigProblems(configs, [workerBindingPolicy('consumer')]);

const utsAdmission = {
  binding: 'WEBHOOK_RUNTIME_ADMISSION',
  service: 'cloudflare-webhook-agent-ingest',
  entrypoint: 'WebhookRuntimeAdmission',
  props: { caller: 'uts' },
};

describe('repository Worker configs', () => {
  it('lists every config a deploy can read, test fixtures included', () => {
    const paths = workerConfigPaths(repoRoot);
    expect(paths).toContain('services/sts/wrangler.jsonc');
    expect(paths).toContain('services/o11y/wrangler.jsonc');
    expect(paths).toContain('services/sts/wrangler.test.jsonc');
    // The manual e2e deploy script deploys this one to the account.
    expect(paths).toContain('services/cloud-agent-next/test/e2e/wrangler.fake-llm.jsonc');
    expect(paths.filter(path => path.includes('node_modules/'))).toEqual([]);
  });

  it('keep every nested Worker config under test/fixtures, out of the production deploy', () => {
    // deploy-workers.yml deploys every directory holding a wrangler.jsonc that this find lists, and
    // runs Wrangler there with no --config.
    const workflow = readFileSync(join(repoRoot, '.github/workflows/deploy-workers.yml'), 'utf8');
    const discovery = workflow
      .split('\n')
      .filter(line => line.includes('find services -name "wrangler.jsonc"'));
    expect(discovery).toHaveLength(1);
    expect(discovery[0]).toContain('-not -path "*/node_modules/*"');
    expect(discovery[0]).toContain('-not -path "*/test/fixtures/*"');

    const entries = deployConfigEntries(repoRoot);
    const paths = entries.map(entry => entry.path);
    // Wrangler takes a wrangler.json in the service directory or any parent before the service's
    // own wrangler.jsonc, so one there, in services/ or at the root replaces the config checked here.
    expect(paths.filter(path => /^(services\/([^/]+\/)?)?wrangler\.json$/.test(path))).toEqual([]);
    // The find lists a directory named wrangler.jsonc as a Worker to deploy.
    expect(entries.filter(entry => entry.directory).map(entry => entry.path)).toEqual([]);
    // wrangler deploy follows a .wrangler/deploy/config.json there to the config it names, through
    // a symlinked .wrangler or deploy directory too, so nothing under .wrangler there is tracked.
    // A local build writes an ignored, untracked redirect, so this one reads tracked files only.
    expect(
      trackedPaths(repoRoot).filter(path => /^(services\/([^/]+\/)?)?\.wrangler(\/|$)/.test(path))
    ).toEqual([]);

    // Only a service's own top-level config is a Worker to deploy; any other wrangler.jsonc under
    // services/, a broken symlink included, must sit where that find skips it.
    const nested = paths.filter(
      path => path.endsWith('/wrangler.jsonc') && !/^services\/[^/]+\/wrangler\.jsonc$/.test(path)
    );
    expect(nested).toContain('services/sts/test/fixtures/runtime/wrangler.jsonc');
    expect(nested.filter(path => !/^services\/[^/]+\/test\/fixtures\//.test(path))).toEqual([]);
  });

  it('reach STS only through SecretsBroker as their own Worker, and never reach the relay', () => {
    expect(workerConfigProblems(repoConfigs(), shippedPolicies())).toEqual([]);
  });

  it('registers the credential issuance transport scope but ships no mint grant for it', () => {
    const { audience, scope } = STS_CREDENTIAL_ISSUANCE_PUBLISH;
    expect(isRegisteredStsScope(audience, scope)).toBe(true);
    const granted = shippedPolicies().filter(policy =>
      [policy, ...Object.values(policy.environmentGrants)].some(
        grant => grant?.audiences.includes(audience) || grant?.scopes.includes(scope)
      )
    );
    expect(granted.map(policy => policy.workload)).toEqual([]);
  });

  it('agree with the deployment lists the check relies on', () => {
    expect(internalWorkerProblems(repoConfigs())).toEqual([]);
  });

  it('set every var STS reads in each STS deployment, with the issuer verifiers expect', () => {
    expect(stsVarProblems(repoConfigs())).toEqual([]);
  });

  it('keeps the audit relay OIDC audience in sync with its Infisical runtime vars', () => {
    expect(auditRelayOidcProblems(repoConfigs())).toEqual([]);
  });

  it('routes production STS GitHub App calls through the GitHub relay and keeps local direct', () => {
    const sts = repoConfigs().find(candidate => candidate.path === 'services/sts/wrangler.jsonc');
    expect(sts?.config.vars?.GITHUB_APP_RELAY_URL).toBe(GITHUB_APP_RELAY_PRODUCTION_URL);
    expect(sts?.config.env?.local?.vars?.GITHUB_APP_RELAY_URL).toBe('');
  });

  it('deploys the ai-attribution admin receiver on sts-only', () => {
    const worker = repoConfigs().find(candidate => candidate.config.name === 'kilo-ai-attribution');
    expect(worker?.path).toBe('services/ai-attribution/wrangler.jsonc');
    // Wrangler inherits no vars into a named environment, so the top level is production's.
    expect(worker?.config.vars).toMatchObject({
      ENVIRONMENT: 'production',
      STS_ENVIRONMENT: 'production',
      STS_RESOURCE_ORIGIN: 'https://ai-attribution.kiloapps.io',
    });
    expect(worker?.config.routes).toEqual([
      { pattern: 'ai-attribution.kiloapps.io/*', zone_name: 'kiloapps.io' },
    ]);
  });

  it('bind STS as every worker-binding policy, unless its Worker is listed as external', () => {
    expect(workerBindingPolicyProblems(repoConfigs(), shippedPolicies())).toEqual([]);
  });

  it('deploy the benchmark bot mint without a Web-mint selector', () => {
    const { config } = readWorkerConfig(repoRoot, 'services/auto-routing-benchmark/wrangler.jsonc');
    expect(config.vars?.BENCHMARK_BOT_MINT_SENDER_AUTH).toBeUndefined();
    expect(config.vars?.BENCHMARK_BOT_TOKEN_SOURCE).toBeUndefined();
    expect(config.vars?.BENCHMARK_UNSPLIT_CLI_TOKEN_ISSUER).toBeUndefined();
  });

  it('set logpush: true in every raw block of each deploy config, bar the exceptions', () => {
    const paths = deployedWorkerConfigPaths(repoRoot);
    expect(paths).toContain('services/sts/wrangler.jsonc');
    const configs = paths.map(path => readWorkerConfig(repoRoot, path));
    expect(configs.flatMap(logpushProblems)).toEqual([]);
    // An exception names a deploy config whose top level still leaves Logpush off.
    const stale = [...LOGPUSH_EXCEPTIONS.keys()].filter(path => {
      const worker = configs.find(candidate => candidate.path === path);
      return worker === undefined || worker.config.logpush === true;
    });
    expect(stale).toEqual([]);
  });

  it('disable invocation_logs on the Workers that already ship full Logpush telemetry', () => {
    const paths = [
      'services/event-service/wrangler.jsonc',
      'services/session-ingest/wrangler.jsonc',
      'services/usage-ingest/wrangler.jsonc',
      'services/sts/wrangler.jsonc',
      'services/session-sync/wrangler.jsonc',
      'services/o11y/wrangler.jsonc',
      'services/cloud-agent-next/wrangler.jsonc',
    ];
    for (const path of paths) {
      const { config } = readWorkerConfig(repoRoot, path);
      expect(config.observability?.logs?.enabled, path).toBe(true);
      expect(config.observability?.logs?.invocation_logs, path).toBe(false);
      expect(config.observability?.traces?.enabled, path).toBe(false);
      expect(config.logpush, path).toBe(true);
      expect(logpushProblems({ path, config }), path).toEqual([]);
    }
  });
});

describe('logpush rule', () => {
  it('reads only the wrangler.jsonc files the deploy find lists, nested ones included', () => {
    const entries = [
      { path: 'services/a/wrangler.jsonc', directory: false },
      { path: 'services/a/worker/wrangler.jsonc', directory: false },
      { path: 'services/a/mywrangler.jsonc', directory: false },
      { path: 'services/a/wrangler.json', directory: false },
      { path: 'services/a/wrangler.test.jsonc', directory: false },
      { path: 'services/a/test/fixtures/wrangler.jsonc', directory: false },
      { path: 'services/a/test/fixtures/e2e/wrangler.jsonc', directory: false },
      { path: 'services/b/wrangler.jsonc', directory: true },
    ];
    expect(entries.filter(isDeployedWorkerConfig).map(entry => entry.path)).toEqual([
      'services/a/wrangler.jsonc',
      'services/a/worker/wrangler.jsonc',
    ]);
  });

  it('reports a missing or non-true logpush in each raw block', () => {
    const configs = [
      parseWorkerConfig('services/a/wrangler.jsonc', {
        name: 'a',
        logpush: true,
        env: { qa: {}, dev: { logpush: true } },
      }),
      parseWorkerConfig('services/a/worker/wrangler.jsonc', { name: 'a-worker', logpush: false }),
      parseWorkerConfig('services/b/wrangler.jsonc', {
        name: 'b',
        env: { local: { logpush: 'true' } },
      }),
    ];
    expect(configs.flatMap(logpushProblems)).toEqual([
      'services/a/wrangler.jsonc env.qa logpush: missing, must be true',
      'services/a/worker/wrangler.jsonc top level logpush: false, must be true',
      'services/b/wrangler.jsonc top level logpush: missing, must be true',
      'services/b/wrangler.jsonc env.local logpush: "true", must be true',
    ]);
  });

  it('waives only the top level of the exact excepted path', () => {
    const off = (path: string) =>
      logpushProblems(parseWorkerConfig(path, { name: 'probe', env: { qa: {} } }));
    expect(off('services/uts/wrangler.jsonc')).toEqual([
      'services/uts/wrangler.jsonc env.qa logpush: missing, must be true',
    ]);
    for (const path of [
      'services/pages/wrangler.jsonc',
      'services/pages-prod/wrangler.jsonc',
      'services/pages-output/wrangler.jsonc',
      'services/uts/nested/wrangler.jsonc',
      'services/other/uts/wrangler.jsonc',
      'services/Uts/wrangler.jsonc',
      './services/uts/wrangler.jsonc',
      'uts/wrangler.jsonc',
    ]) {
      expect(off(path), path).toEqual([
        `${path} top level logpush: missing, must be true`,
        `${path} env.qa logpush: missing, must be true`,
      ]);
    }
  });
});

describe("Wrangler's config schema", () => {
  const schemaPath = join(
    dirname(createRequire(import.meta.url).resolve('wrangler/package.json')),
    'config-schema.json'
  );
  const schema: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const NodeSchema = z.record(z.string(), z.unknown());
  const at = (...path: string[]) =>
    path.reduce<unknown>((node, key) => NodeSchema.parse(node)[key], schema);
  const keysOf = (node: unknown) =>
    Object.keys(z.object({ properties: NodeSchema }).parse(node).properties);
  const definition = (name: string) => at('definitions', name);
  const environment = (...path: string[]) =>
    at('definitions', 'RawEnvironment', 'properties', ...path);
  const wranglerKeys: Record<string, string[]> = {
    environment: keysOf(definition('RawEnvironment')),
    topLevel: keysOf(definition('RawConfig')),
    previews: keysOf(definition('PreviewsConfig')),
    'services[]': keysOf(environment('services', 'items')),
    'durable_objects.bindings[]': keysOf(at('definitions', 'DurableObjectBindings', 'items')),
    queues: keysOf(environment('queues')),
    'queues.producers[]': keysOf(environment('queues', 'properties', 'producers', 'items')),
    'queues.consumers[]': keysOf(environment('queues', 'properties', 'consumers', 'items')),
    'r2_buckets[]': keysOf(environment('r2_buckets', 'items')),
    'workflows[]': keysOf(definition('WorkflowBinding')),
    'tail_consumers[]': keysOf(definition('TailConsumer')),
    'streaming_tail_consumers[]': keysOf(definition('StreamingTailConsumer')),
    'dispatch_namespaces[]': keysOf(environment('dispatch_namespaces', 'items')),
    'dispatch_namespaces[].outbound': keysOf(definition('DispatchNamespaceOutbound')),
    'routes[]': ['CustomDomainRoute', 'ZoneIdRoute', 'ZoneNameRoute'].flatMap(name =>
      keysOf(definition(name))
    ),
    'migrations[]': keysOf(definition('DurableObjectMigration')),
    'migrations[].transferred_classes[]': keysOf(
      at('definitions', 'DurableObjectMigration', 'properties', 'transferred_classes', 'items')
    ),
    'exports.*': [
      ...z
        .array(z.unknown())
        .parse(at('definitions', 'DurableObjectExport', 'anyOf'))
        .flatMap(keysOf),
      ...keysOf(definition('WorkerEntrypointExport')),
    ],
    'secrets_store_secrets[]': keysOf(environment('secrets_store_secrets', 'items')),
    'hyperdrive[]': keysOf(environment('hyperdrive', 'items')),
    'federated_credentials[]': [
      'AwsFederatedCredential',
      'GcpFederatedCredential',
      'AnthropicFederatedCredential',
      'OpenAiFederatedCredential',
    ].flatMap(name => keysOf(definition(name))),
    'oidc_tokens[]': keysOf(environment('oidc_tokens', 'items')),
  };

  it('has no key the check leaves unclassified, at any level the check models', () => {
    expect(Object.keys(CLASSIFIED_KEYS).sort()).toEqual(Object.keys(wranglerKeys).sort());
    for (const [level, keys] of Object.entries(wranglerKeys)) {
      expect(
        keys.filter(key => !(CLASSIFIED_KEYS[level] ?? []).includes(key)),
        level
      ).toEqual([]);
    }
  });
});

describe('reading a Worker config', () => {
  it('reads TOML with the parser a deploy uses, every env block included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sts-worker-config-'));
    try {
      writeFileSync(
        join(dir, 'wrangler.toml'),
        [
          'name = "consumer"',
          '[[services]]',
          'binding = "STS"',
          'service = "sts"',
          'entrypoint = "SecretsBroker"',
          'props = { caller = "consumer" }',
          '[observability.traces]',
          'enabled = false',
          '[[env.local.durable_objects.bindings]]',
          'name = "SIGNER"',
          'class_name = "SignerDO"',
          'script_name = "sts-local"',
        ].join('\n')
      );
      expect(problemsOf(readWorkerConfig(dir, 'wrangler.toml'))).toEqual([
        'wrangler.toml (env.local): SIGNER binds Durable Object class SignerDO of sts-local; its Durable Objects are internal',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('federated credential and OIDC token bindings', () => {
  const identity = {
    federated_credentials: [
      {
        binding: 'KMS',
        provider: 'aws',
        role_arn: 'arn:aws:iam::000000000000:role/signer',
        region: 'eu-central-1',
      },
    ],
    oidc_tokens: [{ binding: 'OIDC', audience: 'https://example.test' }],
  };
  const problems = (where: string) => [
    `${where}: federated credential KMS binds a Worker identity outside the top level of a deployed wrangler.jsonc`,
    `${where}: OIDC token OIDC binds a Worker identity outside the top level of a deployed wrangler.jsonc`,
  ];

  it("fails the parse on a field from another provider's credential", () => {
    expect(() =>
      consumer({
        federated_credentials: [
          {
            binding: 'KMS',
            provider: 'aws',
            region: 'eu-central-1',
            service_account: 'signer@example.iam.gserviceaccount.com',
          },
        ],
      })
    ).toThrow(/Unrecognized key: "service_account"/);
  });

  it('allows them on the top level of a deployed config', () => {
    expect(problemsOf(consumer(identity))).toEqual([]);
  });

  it('refuses them in previews', () => {
    expect(problemsOf(consumer({ previews: identity }))).toEqual(
      problems(`${PATH} (top level) previews`)
    );
  });

  it('refuses them in a named environment', () => {
    expect(problemsOf(consumer({ env: { local: identity } }))).toEqual(
      problems(`${PATH} (env.local)`)
    );
  });

  it.each(['services/consumer/wrangler.dev.jsonc', 'services/consumer/wrangler.test.jsonc'])(
    'refuses them in %s',
    path => {
      expect(problemsOf(consumer(identity, path))).toEqual(problems(`${path} (top level)`));
    }
  );
});

describe('Worker-to-Worker caller props', () => {
  const admission = { ...utsAdmission, props: { caller: 'cloud-agent-next' } };
  const uts = (services: unknown[]) =>
    parseWorkerConfig('services/uts/wrangler.jsonc', { name: 'uts', services });
  const security = {
    binding: 'SECURITY_AUTO_ANALYSIS',
    service: 'security-auto-analysis',
    props: { caller: 'cloud-agent-next' },
  };
  const session = {
    binding: 'SESSION_INGEST',
    service: 'session-ingest',
    entrypoint: 'SessionIngestRPC',
    props: { caller: 'cloud-agent-next' },
  };
  const codeReview = {
    binding: 'CLOUD_AGENT_NEXT',
    service: 'cloud-agent-next',
    props: { caller: 'kilo-code-review-worker' },
  };
  const agent = (
    services: unknown[] = [admission, security, session],
    devServices: unknown[] = [session],
    previews?: unknown
  ) =>
    parseWorkerConfig('services/cloud-agent-next/wrangler.jsonc', {
      name: 'cloud-agent-next',
      services,
      env: { dev: { name: 'cloud-agent-next-dev', services: devServices } },
      ...(previews === undefined ? {} : { previews }),
    });

  it('accepts the required top-level and dev bindings', () => {
    expect(problemsOf(agent(), uts([utsAdmission]))).toEqual([]);
  });

  it('rejects the retired Code Review caller binding to Cloud Agent Next', () => {
    expect(
      problemsOf(consumer({ name: 'kilo-code-review-worker', services: [codeReview] }))
    ).toContain(
      `${PATH} (top level): CLOUD_AGENT_NEXT: caller kilo-code-review-worker is not allowed by cloud-agent-next`
    );
  });

  it.each([admission, security, session, codeReview])(
    'rejects a forged caller for $binding',
    binding => {
      expect(problemsOf(consumer({ services: [binding] }))).toContain(
        `${PATH} (top level): ${binding.binding}: props.caller must match its top-level name consumer`
      );
    }
  );

  it('lets UTS bind only the named webhook admission entrypoint', () => {
    expect(
      problemsOf(
        uts([
          utsAdmission,
          {
            binding: 'WEBHOOK_ENTRY',
            service: 'cloudflare-webhook-agent-ingest',
            props: { caller: 'uts' },
          },
        ])
      )
    ).toContain(
      'services/uts/wrangler.jsonc (top level): WEBHOOK_ENTRY: caller uts is not allowed by cloudflare-webhook-agent-ingest'
    );
    expect(problemsOf(agent([admission, security, session], [session, admission]))).toContain(
      'services/cloud-agent-next/wrangler.jsonc (env.dev): WEBHOOK_RUNTIME_ADMISSION is not required or permitted in this block'
    );
  });

  it('requires the exact props shape and logical name, including in dev', () => {
    expect(
      problemsOf(
        agent(
          [admission, { ...security, props: { caller: 'cloud-agent-next', extra: true } }, session],
          [{ ...session, props: { caller: 'cloud-agent-next-dev' } }]
        )
      )
    ).toEqual(
      expect.arrayContaining([
        'services/cloud-agent-next/wrangler.jsonc (top level): SECURITY_AUTO_ANALYSIS: props must contain exactly caller',
        'services/cloud-agent-next/wrangler.jsonc (env.dev): SESSION_INGEST: props.caller must match its top-level name cloud-agent-next',
      ])
    );
  });

  it('rejects a missing edge, wrong entrypoint, or callback binding in dev', () => {
    expect(problemsOf(agent([admission, session], [session]))).toEqual(
      expect.arrayContaining([
        'services/cloud-agent-next/wrangler.jsonc (top level): SECURITY_AUTO_ANALYSIS must bind security-auto-analysis as cloud-agent-next',
      ])
    );
    expect(
      problemsOf(
        agent([admission, { ...security, entrypoint: 'Unexpected' }, session], [session, security])
      )
    ).toEqual(
      expect.arrayContaining([
        'services/cloud-agent-next/wrangler.jsonc (top level): SECURITY_AUTO_ANALYSIS must bind security-auto-analysis as cloud-agent-next',
        'services/cloud-agent-next/wrangler.jsonc (env.dev): SECURITY_AUTO_ANALYSIS is not required or permitted in this block',
      ])
    );
  });

  it('rejects aliases that duplicate a receiver, replace its binding, or appear in dev', () => {
    const alias = { ...security, binding: 'SECURITY_ALIAS' };
    const expected =
      'services/cloud-agent-next/wrangler.jsonc (top level): SECURITY_AUTO_ANALYSIS must bind security-auto-analysis as cloud-agent-next';
    expect(problemsOf(agent([admission, alias, session]))).toContain(expected);
    expect(problemsOf(agent([admission, security, session, alias]))).toContain(expected);
    expect(problemsOf(agent(undefined, [session, alias]))).toContain(
      'services/cloud-agent-next/wrangler.jsonc (env.dev): SECURITY_AUTO_ANALYSIS is not required or permitted in this block'
    );
  });

  it('resolves deployed receiver suffixes and refuses another environment alias', () => {
    const ingest = parseWorkerConfig('services/session-ingest/wrangler.jsonc', {
      name: 'session-ingest',
      env: { qa: { name: 'session-ingest-qa' } },
    });
    const qa = {
      ...session,
      binding: 'SESSION_INGEST_QA',
      service: 'session-ingest-qa',
    };
    expect(problemsOf(agent(), ingest)).toEqual([]);
    expect(problemsOf(agent([admission, security, session, qa]), ingest)).toEqual(
      expect.arrayContaining([
        'services/cloud-agent-next/wrangler.jsonc (top level): SESSION_INGEST_QA: caller props may bind only session-ingest, not session-ingest-qa',
        'services/cloud-agent-next/wrangler.jsonc (top level): SESSION_INGEST must bind session-ingest as cloud-agent-next',
      ])
    );
    expect(
      problemsOf(consumer({ services: [{ ...qa, props: { caller: 'consumer' } }] }), ingest)
    ).toContain(
      `${PATH} (top level): SESSION_INGEST_QA: caller props may bind only session-ingest, not session-ingest-qa`
    );
  });

  it('refuses a non-allowlisted honest caller, but leaves legacy bindings without props alone', () => {
    expect(
      problemsOf(consumer({ services: [{ ...codeReview, props: { caller: 'consumer' } }] }))
    ).toContain(
      `${PATH} (top level): CLOUD_AGENT_NEXT: caller consumer is not allowed by cloud-agent-next`
    );
    expect(
      problemsOf(consumer({ services: [{ binding: 'LEGACY', service: 'cloud-agent-next' }] }))
    ).toEqual([]);
  });

  it('refuses preview props and does not apply the scoped rule to test harnesses', () => {
    expect(problemsOf(agent(undefined, undefined, { services: [security] }))).toContain(
      'services/cloud-agent-next/wrangler.jsonc (top level) previews: SECURITY_AUTO_ANALYSIS: a preview may not set service binding caller props'
    );
    expect(
      problemsOf(consumer({ services: [security] }, 'services/uts/test/fixtures/wrangler.jsonc'))
    ).toEqual([]);
  });
});

describe('worker config rules', () => {
  it('accepts a consumer that binds the STS deployment of each environment', () => {
    const config = consumer({
      services: [stsBinding('sts')],
      durable_objects: { bindings: [{ name: 'OWN', class_name: 'OwnDO' }] },
      env: {
        local: { name: 'consumer-local', services: [stsBinding('sts-local')] },
        preview: { name: 'consumer-preview', services: [] },
      },
    });
    expect(problemsOf(config)).toEqual([]);
  });

  it('refuses a Durable Object binding into any STS, UTS or audit-relay deployment', () => {
    const internal = ['sts', 'sts-local', 'uts', 'uts-feed', ...AUDIT_RELAY_DEPLOYMENTS];
    const config = consumer({
      durable_objects: {
        bindings: internal.map(script => ({
          name: 'SIGNER',
          class_name: 'SignerDO',
          script_name: script,
        })),
      },
    });
    expect(problemsOf(config)).toEqual(
      internal.map(
        script =>
          `${PATH} (top level): SIGNER binds Durable Object class SignerDO of ${script}; its Durable Objects are internal`
      )
    );
  });

  it("refuses a config outside services/sts that binds one of STS's own classes", () => {
    const config = consumer({
      durable_objects: {
        bindings: [
          { name: 'TOKENS', class_name: 'TokenSignerDO' },
          { name: 'SIGNER', class_name: 'SignerDO' },
        ],
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): TOKENS binds Durable Object class TokenSignerDO, which only STS defines and binds`,
    ]);
    const own = parseWorkerConfig('services/sts/test/fixtures/x/wrangler.jsonc', {
      name: 'secrets-broker-x-test',
      ...NO_TRACES,
      durable_objects: { bindings: [{ name: 'TOKENS', class_name: 'TokenSignerDO' }] },
    });
    expect(problemsOf(own)).toEqual([]);
  });

  it('refuses an STS block whose vars readConfig would refuse or whose issuer differs', () => {
    const appLeaseTarget = {
      mode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      database: 'postgres',
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      clientHost: PROD_APP_SUPABASE_HOST,
      clientPort: 5432,
      sslMode: 'verify-full',
    } as const;
    const utsLeaseTarget = {
      ...appLeaseTarget,
      passwordSecret: 'DB_MIGRATION_ISSUER_UTS_PASSWORD',
      clientHost: PROD_UTS_SUPABASE_HOST,
    } as const;
    const vars = {
      STS_ENVIRONMENT: 'production',
      STS_ISSUER: 'https://sts.kilo-sts.dev',
      MANAGER_BASE_URL: 'https://eu.infisical.com',
      MANAGER_PROJECT_ID: 'project',
      MANAGER_ENVIRONMENT_SLUG: 'production',
      MANAGER_IDENTITY_ID: 'identity',
      MINTING_MANAGER_IDENTITY_ID: 'minting-identity',
      DO_JURISDICTION: 'eu',
      TOKEN_SIGNING_KIDS_REVOKED: '',
      GITHUB_APP_RELAY_URL: GITHUB_APP_RELAY_PRODUCTION_URL,
      CF_DEPLOY_ACCOUNT_ID: '',
      DB_MIGRATION_LEASE_TARGETS: JSON.stringify({ app: appLeaseTarget, uts: utsLeaseTarget }),
    };
    const sts = (blockVars: Record<string, string>) =>
      parseWorkerConfig('services/sts/wrangler.jsonc', { name: 'sts', vars: blockVars });
    const stsProblems = (targets: unknown) =>
      stsVarProblems([
        sts({
          ...vars,
          DB_MIGRATION_LEASE_TARGETS:
            typeof targets === 'string' ? targets : JSON.stringify(targets),
        }),
      ]);
    expect(stsVarProblems([sts(vars)])).toEqual([]);
    expect(stsVarProblems([sts({ ...vars, TOKEN_SIGNING_KIDS_REVOKED: 'a'.repeat(43) })])).toEqual(
      []
    );
    const { TOKEN_SIGNING_KIDS_REVOKED: _omitted, ...withoutKids } = vars;
    expect(stsVarProblems([sts(withoutKids)])).toEqual([
      expect.stringContaining('TOKEN_SIGNING_KIDS_REVOKED'),
    ]);
    expect(stsVarProblems([sts({ ...vars, TOKEN_SIGNING_KIDS_REVOKED: 'not-a-kid' })])).toEqual([
      expect.stringContaining('vars do not pass EnvVarsSchema'),
    ]);
    expect(
      stsVarProblems([
        sts({
          ...vars,
          GITHUB_APP_RELAY_URL: GITHUB_APP_RELAY_PRODUCTION_URL,
          CF_DEPLOY_ACCOUNT_ID: 'e115e769bcdd4c3d66af59d3332cb394',
        }),
      ])
    ).toEqual([]);
    for (const bad of [
      { GITHUB_APP_RELAY_URL: 'http://github-app-relay.kiloapps.io/sts-github-app' },
      { GITHUB_APP_RELAY_URL: 'github-app-relay' },
      { CF_DEPLOY_ACCOUNT_ID: 'cfat_not-an-account-id' },
      { MINTING_MANAGER_IDENTITY_ID: '' },
    ]) {
      expect(stsVarProblems([sts({ ...vars, ...bad })]), JSON.stringify(bad)).toEqual([
        expect.stringContaining('vars do not pass EnvVarsSchema'),
      ]);
    }
    expect(stsVarProblems([sts({ ...vars, STS_ISSUER: 'https://sts.example.test' })])).toEqual([
      'services/sts/wrangler.jsonc (top level): STS_ISSUER is https://sts.example.test, expected https://sts.kilo-sts.dev',
    ]);
    // Only the local block names the loopback issuer; a deployed block never does.
    expect(stsVarProblems([sts({ ...vars, STS_ISSUER: 'http://localhost:8825' })])).toEqual([
      'services/sts/wrangler.jsonc (top level): STS_ISSUER is http://localhost:8825, expected https://sts.kilo-sts.dev',
    ]);
    for (const relayUrl of ['', 'https://github-app-relay.example.test/sts-github-app']) {
      expect(
        stsVarProblems([sts({ ...vars, GITHUB_APP_RELAY_URL: relayUrl })]),
        JSON.stringify(relayUrl)
      ).toEqual([
        `services/sts/wrangler.jsonc (top level): GITHUB_APP_RELAY_URL is ${relayUrl}, expected ${GITHUB_APP_RELAY_PRODUCTION_URL}`,
      ]);
    }
    const divergentOperatorTarget = {
      ...appLeaseTarget,
      clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co',
    };
    expect(
      stsProblems({
        app: { ...appLeaseTarget, clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co' },
        uts: utsLeaseTarget,
      })
    ).toEqual([expect.stringContaining('DB_MIGRATION_LEASE_TARGETS.app resolves to')]);
    expect(
      stsProblems({
        app: appLeaseTarget,
        uts: { ...utsLeaseTarget, clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co' },
      })
    ).toEqual([expect.stringContaining('DB_MIGRATION_LEASE_TARGETS.uts resolves to')]);
    expect(stsProblems({})).toEqual([
      expect.stringContaining('DB_MIGRATION_LEASE_TARGETS.app is required'),
      expect.stringContaining('DB_MIGRATION_LEASE_TARGETS.uts is required'),
    ]);
    expect(
      stsProblems({
        app: appLeaseTarget,
        uts: utsLeaseTarget,
        'app-readonly': divergentOperatorTarget,
      })
    ).toEqual([expect.stringContaining('vars do not pass EnvVarsSchema')]);
  });

  it('requires STS test lease targets to parse and stay synthetic', () => {
    const syntheticApp = {
      mode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      database: 'postgres',
      user: 'kilo_lease_issuer',
      passwordSecret: 'DB_MIGRATION_ISSUER_APP_PASSWORD',
      clientHost: 'db.abcdefghijklmnopqrst.supabase.co',
      clientPort: 5432,
      sslMode: 'verify-full',
    } as const;
    const syntheticUts = {
      ...syntheticApp,
      passwordSecret: 'DB_MIGRATION_ISSUER_UTS_PASSWORD',
      clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co',
    } as const;
    const syntheticAppReadonlyDivergent = {
      ...syntheticApp,
      clientHost: 'db.zyxwvutsrqponmlkjihg.supabase.co',
    };
    const leakedAppTarget = { ...syntheticApp, clientHost: PROD_APP_SUPABASE_HOST };
    const leakedUtsTarget = {
      ...syntheticUts,
      host: PROD_UTS_SUPABASE_HOST,
      clientHost: undefined,
    };
    const leakedUtsHyperdrive = {
      mode: 'hyperdrive',
      binding: 'DB_MIGRATION_LEASE_UTS',
      clientHost: PROD_UTS_SUPABASE_HOST,
      clientPort: 5432,
      clientDatabase: 'postgres',
      sslMode: 'verify-full',
    };
    const stsTest = (targets: unknown) =>
      parseWorkerConfig('services/sts/wrangler.test.jsonc', {
        name: 'sts-test',
        vars: {
          DB_MIGRATION_LEASE_TARGETS:
            typeof targets === 'string' ? targets : JSON.stringify(targets),
        },
      });
    const stsTestProblems = (targets: unknown) => stsVarProblems([stsTest(targets)]);

    expect(
      stsTestProblems({
        app: syntheticApp,
        uts: syntheticUts,
        'app-readonly': syntheticApp,
        'app-dml': syntheticApp,
      })
    ).toEqual([]);
    expect(stsTestProblems('not json')).toEqual([
      expect.stringContaining('DB_MIGRATION_LEASE_TARGETS is invalid'),
    ]);
    expect(stsTestProblems({ unknown: syntheticApp })).toEqual([
      expect.stringContaining('DB_MIGRATION_LEASE_TARGETS is invalid'),
    ]);
    expect(
      stsTestProblems({ app: syntheticApp, 'app-readonly': syntheticAppReadonlyDivergent })
    ).toEqual([expect.stringContaining('DB_MIGRATION_LEASE_TARGETS is invalid')]);
    expect(stsTestProblems({ app: leakedAppTarget })).toEqual([
      expect.stringContaining(
        'DB_MIGRATION_LEASE_TARGETS.app references a production Supabase project ref'
      ),
    ]);
    expect(stsTestProblems({ uts: leakedUtsTarget })).toEqual([
      expect.stringContaining(
        'DB_MIGRATION_LEASE_TARGETS.uts references a production Supabase project ref'
      ),
    ]);
    expect(stsTestProblems({ uts: leakedUtsHyperdrive })).toEqual([
      expect.stringContaining(
        'DB_MIGRATION_LEASE_TARGETS.uts references a production Supabase project ref'
      ),
    ]);
  });

  it('refuses an STS binding at any entrypoint other than SecretsBroker', () => {
    expect(
      problemsOf(
        consumer({
          services: [
            stsBinding('sts', { entrypoint: undefined }),
            stsBinding('sts', { entrypoint: 'BundleRpc' }),
          ],
        })
      )
    ).toEqual([
      `${PATH} (top level): STS binds sts at entrypoint (default); only SecretsBroker is public`,
      `${PATH} (top level): STS binds sts at entrypoint BundleRpc; only SecretsBroker is public`,
    ]);
  });

  it('refuses every service binding to the audit relay', () => {
    const config = consumer({
      services: [{ binding: 'RELAY', service: 'audit-relay', entrypoint: 'SecretsBroker' }],
      env: { local: { services: [{ binding: 'RELAY', service: 'audit-relay-local' }] } },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): RELAY binds audit-relay; no Worker binds the audit relay`,
      `${PATH} (env.local): RELAY binds audit-relay-local; no Worker binds the audit relay`,
    ]);
  });

  it('pins production to sts and every other env block to sts-<env>', () => {
    const config = consumer({
      services: [stsBinding('sts-local')],
      env: {
        local: { services: [stsBinding('sts')] },
        dev: { services: [stsBinding('sts-dev')] },
        preview: { services: [stsBinding('sts-local')] },
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): STS binds sts-local; this block must bind sts`,
      `${PATH} (env.local): STS binds sts; this block must bind sts-local`,
      `${PATH} (env.dev): STS does not deploy sts-dev, so env dev cannot bind it`,
      `${PATH} (env.preview): STS binds sts-local; this block must bind sts-preview`,
      `${PATH} (env.preview): STS does not deploy sts-preview, so env preview cannot bind it`,
    ]);
  });

  it('refuses a service environment on an STS binding', () => {
    expect(
      problemsOf(consumer({ services: [stsBinding('sts', { environment: 'local' })] }))
    ).toEqual([
      `${PATH} (top level): STS names service environment local; bind the deployed name sts`,
    ]);
  });

  it('requires props.caller to be the top-level name in every env block', () => {
    const config = consumer({
      services: [stsBinding('sts', { props: {} })],
      env: { local: { services: [stsBinding('sts-local', { props: { caller: 'o11y' } })] } },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): STS sets props.caller undefined; expected the top-level name consumer`,
      `${PATH} (env.local): STS sets props.caller "o11y"; expected the top-level name consumer`,
    ]);
  });

  it('requires every env block of a config that binds STS to deploy as <name>-<env>', () => {
    const config = consumer({
      services: [stsBinding('sts')],
      env: {
        local: { name: 'consumer', services: [stsBinding('sts-local')] },
        preview: { name: 'o11y' },
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (env.local) deploys as consumer; a config that binds STS as consumer names it consumer-local or leaves it out`,
      `${PATH} (env.preview) deploys as o11y; a config that binds STS as consumer names it consumer-preview or leaves it out`,
    ]);
    expect(problemsOf(consumer({ env: { qa: { name: 'other-qa' } } }))).toEqual([]);
  });

  it('requires top-level names to be unique across the repository', () => {
    const other = 'services/copy/wrangler.jsonc';
    expect(problemsOf(consumer({}), consumer({}, other))).toEqual([
      `top-level name consumer is shared by ${PATH}, ${other}`,
    ]);
  });

  it('refuses a config that binds STS without a top-level name', () => {
    const nameless = parseWorkerConfig(PATH, { ...NO_TRACES, services: [stsBinding('sts')] });
    expect(problemsOf(nameless)).toEqual([
      `${PATH} (top level): a config with no top-level name binds STS`,
    ]);
  });

  it('requires a worker-binding policy that lists the environment the binding reaches', () => {
    const config = consumer({
      services: [stsBinding('sts')],
      env: { local: { name: 'consumer-local', services: [stsBinding('sts-local')] } },
    });
    const fly = PolicySchema.parse({
      workload: 'consumer',
      environments: ALL_ENVIRONMENTS,
      identity: { kind: 'fly-oidc', org: 'kilo', orgId: '10', app: 'consumer', appId: '20' },
      secrets: [],
    });
    expect(workerConfigProblems([config], [])).toEqual([
      `${PATH} (top level): caller consumer has no worker-binding policy`,
      `${PATH} (env.local): caller consumer has no worker-binding policy`,
    ]);
    expect(workerConfigProblems([config], [fly])).toEqual([
      `${PATH} (top level): caller consumer has no worker-binding policy`,
      `${PATH} (env.local): caller consumer has no worker-binding policy`,
    ]);
    expect(
      workerConfigProblems([config], [workerBindingPolicy('consumer', ['development'])])
    ).toEqual([`${PATH} (top level): policy consumer does not list production, which sts serves`]);
    expect(
      workerConfigProblems([config], [workerBindingPolicy('consumer', ['production'])])
    ).toEqual([]);
  });

  it('accepts the audit relay as it binds STS, its queues and its archive in every environment', () => {
    const relayBinding = (service: string) => ({
      binding: 'STS',
      service,
      entrypoint: 'SecretsBroker',
      props: { caller: 'audit-relay' },
    });
    const ownObjects = {
      bindings: [
        { name: 'AUDIT_STREAM', class_name: 'StreamDO' },
        { name: 'AUDIT_SIGNER', class_name: 'SignerDO' },
      ],
    };
    const relayQueues = (queue: string) => {
      const uts = queue.replace('kilo-audit', 'kilo-audit-uts');
      return {
        consumers: [
          { queue, dead_letter_queue: `${queue}-dlq` },
          { queue: `${queue}-dlq` },
          { queue: uts, dead_letter_queue: `${uts}-dlq` },
          { queue: `${uts}-dlq` },
        ],
      };
    };
    const archive = (bucket_name: string, jurisdiction?: string) => [
      { binding: 'AUDIT_ARCHIVE', bucket_name, ...(jurisdiction ? { jurisdiction } : {}) },
    ];
    const relay = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      triggers: { crons: ['0 * * * *', '10 * * * *'] },
      durable_objects: ownObjects,
      queues: relayQueues('kilo-audit'),
      r2_buckets: archive('kilo-audit-archive', 'eu'),
      services: [relayBinding('sts')],
      env: {
        local: {
          name: 'audit-relay-local',
          triggers: { crons: [] },
          durable_objects: ownObjects,
          queues: relayQueues('kilo-audit-local'),
          r2_buckets: archive('kilo-audit-archive-local'),
          services: [relayBinding('sts-local')],
        },
      },
    });
    const relayTest = parseWorkerConfig('services/audit-relay/wrangler.test.jsonc', {
      name: 'audit-relay-test',
      durable_objects: ownObjects,
      r2_buckets: archive('kilo-audit-archive-test'),
    });
    const configs = [stsFixture(), relay, relayTest];
    expect(workerConfigProblems(configs, shippedPolicies())).toEqual([]);
    expect(internalWorkerProblems(configs)).toEqual([]);
  });

  it('checks exact, unshared C4 send and dead-letter grants', () => {
    const web = 'kilo-audit-credential-issuance-web';
    const uts = 'kilo-audit-credential-issuance-uts';
    const binding = 'CREDENTIAL_ISSUANCE_WEB_QUEUE';
    const relay = (queue: string, deadLetter: string, producer = web) =>
      consumer(
        {
          name: 'audit-relay',
          queues: {
            producers: [{ binding, queue: producer }],
            consumers: [{ queue, dead_letter_queue: deadLetter }, { queue: `${queue}-dlq` }],
          },
        },
        'services/audit-relay/wrangler.jsonc'
      );
    const diagnostics = (config: WorkerConfig) => workerConfigProblems([config], shippedPolicies());
    expect(diagnostics(relay(web, `${web}-dlq`))).toEqual([]);
    expect(diagnostics(relay(web, `${uts}-dlq`))).toContain(
      `services/audit-relay/wrangler.jsonc (top level): ${web} must use only its own C4 dead-letter queue`
    );
    expect(diagnostics(relay(web, `${web}-dlq`, `${web}-local`))).toContain(
      `services/audit-relay/wrangler.jsonc (top level): ${binding} produces to ${web}-local; only audit-relay-local may`
    );
    expect(diagnostics(relay(web, `${web}-dlq`, 'unrelated-queue'))).toContain(
      `services/audit-relay/wrangler.jsonc (top level): ${binding} produces to unrelated-queue; no Worker may`
    );
    expect(
      diagnostics(
        consumer({
          queues: {
            producers: [
              { binding, queue: web },
              { binding, queue: uts },
            ],
          },
        })
      )
    ).toEqual([
      `${PATH} (top level): ${binding} produces to ${web}; only audit-relay may`,
      `${PATH} (top level): ${binding} produces to ${uts}; no Worker may`,
    ]);
  });

  it('accepts the UTS mint Worker binding STS as uts in production', () => {
    const utsBinding = (service: string) => ({
      binding: 'STS',
      service,
      entrypoint: 'SecretsBroker',
      props: { caller: 'uts' },
    });
    const audit = (queue: string) => ({ producers: [{ binding: 'AUDIT_QUEUE', queue }] });
    const uts = (env: Record<string, unknown> = {}) =>
      parseWorkerConfig('services/uts/wrangler.jsonc', {
        name: 'uts',
        ...NO_TRACES,
        queues: audit('kilo-audit-uts'),
        services: [utsBinding('sts'), utsAdmission],
        env,
      });
    expect(workerConfigProblems([uts()], shippedPolicies())).toEqual([]);
    // A local block binding sts-local reaches development, which the uts policy does not list, and a local block that binds it; the
    // deployment-name rule still refuses a local block in the deployable uts config.
    const withLocal = uts({ local: { services: [utsBinding('sts-local')] } });
    expect(workerConfigProblems([withLocal], shippedPolicies())).toEqual([
      'services/uts/wrangler.jsonc (env.local) deploys as uts-local, which only the uts-local config deploys',
    ]);
  });

  it('refuses a producer on an audit queue outside its own producer and environment', () => {
    const audit = (queue: string) => ({ producers: [{ binding: 'AUDIT', queue }] });
    const foreign = consumer({
      queues: {
        producers: [
          { binding: 'AUDIT', queue: 'kilo-audit' },
          { binding: 'JOBS', queue: 'jobs' },
        ],
      },
      env: {
        local: { queues: audit('kilo-audit-local-dlq') },
      },
    });
    const crossed = parseWorkerConfig('services/sts/wrangler.jsonc', {
      name: 'sts',
      ...NO_TRACES,
      queues: audit('kilo-audit-local'),
      env: { local: { name: 'sts-local', queues: audit('kilo-audit-uts-local') } },
    });
    const relay = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      queues: audit('kilo-audit'),
    });
    const utsOnSts = parseWorkerConfig('services/uts/wrangler.jsonc', {
      name: 'uts',
      ...NO_TRACES,
      queues: audit('kilo-audit'),
      services: [utsAdmission],
    });
    expect(problemsOf(foreign, crossed, relay, utsOnSts)).toEqual([
      `${PATH} (top level): AUDIT produces to kilo-audit; only sts may`,
      `${PATH} (env.local): AUDIT produces to kilo-audit-local-dlq; no Worker may`,
      'services/sts/wrangler.jsonc (top level): AUDIT produces to kilo-audit-local; only sts-local, sts-test may',
      'services/sts/wrangler.jsonc (env.local): AUDIT produces to kilo-audit-uts-local; only uts-local, uts-test may',
      'services/audit-relay/wrangler.jsonc (top level): AUDIT produces to kilo-audit; only sts may',
      'services/uts/wrangler.jsonc (top level): AUDIT produces to kilo-audit; only sts may',
    ]);
  });

  it('refuses a consumer or dead-letter target on an audit queue outside the relay', () => {
    const foreign = consumer({
      queues: {
        consumers: [{ queue: 'kilo-audit' }, { queue: 'jobs', dead_letter_queue: 'kilo-audit' }],
      },
    });
    const crossed = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      queues: {
        consumers: [{ queue: 'kilo-audit-local', dead_letter_queue: 'kilo-audit-local-dlq' }],
      },
    });
    expect(problemsOf(foreign, crossed)).toEqual([
      `${PATH} (top level) consumes kilo-audit; only audit-relay may`,
      `${PATH} (top level) dead-letters jobs into kilo-audit; no Worker may`,
      'services/audit-relay/wrangler.jsonc (top level) consumes kilo-audit-local; only audit-relay-local may',
      'services/audit-relay/wrangler.jsonc (top level) dead-letters kilo-audit-local into kilo-audit-local-dlq; only audit-relay-local may',
    ]);
  });

  it('refuses an internal-read-proxy audit queue or DLQ paired with the wrong queue', () => {
    const forward = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      queues: {
        consumers: [
          { queue: 'kilo-audit-internal-read-proxy', dead_letter_queue: 'kilo-audit-dlq' },
        ],
      },
    });
    const reverse = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      queues: {
        consumers: [
          { queue: 'kilo-audit', dead_letter_queue: 'kilo-audit-internal-read-proxy-dlq' },
        ],
      },
    });
    expect(problemsOf(forward)).toContain(
      'services/audit-relay/wrangler.jsonc (top level): kilo-audit-internal-read-proxy must use only its own internal-read-proxy dead-letter queue'
    );
    expect(problemsOf(reverse)).toContain(
      'services/audit-relay/wrangler.jsonc (top level): kilo-audit must use only its own internal-read-proxy dead-letter queue'
    );
  });

  it('refuses another config deploying under an STS or relay name', () => {
    const config = consumer({
      env: {
        x: { name: 'sts', queues: { producers: [{ binding: 'AUDIT', queue: 'kilo-audit' }] } },
        y: { name: 'audit-relay-local' },
        z: { name: 'sts-test' },
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (env.x) deploys as sts, which only the sts config deploys`,
      `${PATH} (env.y) deploys as audit-relay-local, which only the audit-relay config deploys`,
      `${PATH} (env.z) deploys as sts-test, which only the sts-test config deploys`,
    ]);
  });

  it('refuses a config deploying under the name of a workload whose config lives elsewhere', () => {
    const impostor = parseWorkerConfig('services/impostor/wrangler.jsonc', {
      name: 'bouncer-watch',
      ...NO_TRACES,
      services: [stsBinding('sts', { props: { caller: 'bouncer-watch' } })],
    });
    const renamed = consumer({ env: { x: { name: 'bouncer-watch' } } });
    const policies = [
      workerBindingPolicy('consumer'),
      workerBindingPolicy('bouncer-watch', ['production']),
    ];
    expect(workerConfigProblems([impostor, renamed], policies)).toEqual([
      'services/impostor/wrangler.jsonc (top level) deploys as bouncer-watch, whose config lives in Kilo-Org/bouncer',
      `${PATH} (env.x) deploys as bouncer-watch, whose config lives in Kilo-Org/bouncer`,
    ]);
  });

  it('reserves an external deployment name without a worker-binding policy', () => {
    const policyFree = consumer({ env: { x: { name: 'bouncer' } } });
    expect(problemsOf(policyFree)).toEqual([
      `${PATH} (env.x) deploys as bouncer, whose config lives in Kilo-Org/bouncer`,
    ]);
  });

  it('refuses unsafe bindings in any block', () => {
    const unsafe = {
      bindings: [{ type: 'durable_object_namespace', class_name: 'SignerDO', script_name: 'sts' }],
    };
    const config = consumer({
      unsafe,
      env: { qa: { unsafe } },
      previews: { unsafe },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): unsafe is refused; no rule here can read its bindings`,
      `${PATH} (top level) previews: unsafe is refused; no rule here can read its bindings`,
      `${PATH} (env.qa): unsafe is refused; no rule here can read its bindings`,
    ]);
  });

  it('reports a key it does not model instead of ignoring it', () => {
    const config = consumer({
      durable_object_bindings: [{ name: 'SIGNER', class_name: 'SignerDO', script_name: 'sts' }],
      env: { qa: { dev: { port: 1 }, legacy_env: true } },
      previews: { routes: ['sts.kilo-sts.dev'] },
    });
    const hint = 'classify it in test/repo/worker-configs.ts';
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): unmodelled key durable_object_bindings; ${hint}`,
      `${PATH} (top level) previews: unmodelled key routes; ${hint}`,
      `${PATH} (env.qa): unmodelled key dev; ${hint}`,
      `${PATH} (env.qa): unmodelled key legacy_env; ${hint}`,
    ]);
  });

  it('fails the parse on an unknown field inside a modelled binding', () => {
    expect(() => consumer({ services: [{ ...stsBinding('sts'), script_name: 'sts' }] })).toThrow(
      /Unrecognized key: "script_name"/
    );
    expect(() =>
      consumer({ r2_buckets: [{ binding: 'A', bucket_name: 'a', bucket: 'kilo-audit-archive' }] })
    ).toThrow(/Unrecognized key: "bucket"/);
  });

  it('lets a preview bind no STS, audit queue or archive bucket', () => {
    const config = consumer({
      services: [stsBinding('sts')],
      previews: {
        services: [stsBinding('sts')],
        queues: { producers: [{ binding: 'AUDIT', queue: 'kilo-audit' }] },
        r2_buckets: [{ binding: 'A', bucket_name: 'kilo-audit-archive', jurisdiction: 'eu' }],
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level) previews: AUDIT produces to kilo-audit; only sts may`,
      `${PATH} (top level) previews: A names kilo-audit-archive in bucket_name; only audit-relay may`,
      `${PATH} (top level) previews: STS binds sts; a preview runs unreviewed code and binds no STS`,
    ]);
  });

  it('refuses every other reference into STS or relay classes and handlers', () => {
    const config = consumer({
      workflows: [
        { binding: 'WF', name: 'wf', class_name: 'Flow', script_name: 'sts' },
        { binding: 'OWN', name: 'own', class_name: 'Flow' },
      ],
      tail_consumers: [{ service: 'audit-relay' }, { service: 'o11y' }],
      streaming_tail_consumers: [{ service: 'sts-local' }],
      dispatch_namespaces: [{ binding: 'D', namespace: 'ns', outbound: { service: 'sts' } }],
      migrations: [
        {
          tag: 'v1',
          transferred_classes: [{ from: 'SignerDO', from_script: 'sts', to: 'Mine' }],
        },
      ],
      exports: {
        Mine: {
          type: 'durable-object',
          state: 'expecting-transfer',
          storage: 'sqlite',
          transfer_from: 'sts',
        },
        Other: { type: 'worker-entrypoint', via: 'sts' },
      },
    });
    const internal = 'its classes and handlers are internal';
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): workflow WF script_name names sts; ${internal}`,
      `${PATH} (top level): a tail consumer names audit-relay; ${internal}`,
      `${PATH} (top level): a tail consumer names sts-local; ${internal}`,
      `${PATH} (top level): dispatch namespace D outbound names sts; ${internal}`,
      `${PATH} (top level): migration v1 transferred_classes SignerDO from_script names sts; ${internal}`,
      `${PATH} (top level): export Mine transfer_from names sts; ${internal}`,
      `${PATH} (top level): export Other has unmodelled key via`,
    ]);
  });

  it('lets only the relay bind its own archive bucket, in the EU outside local and test', () => {
    const foreign = consumer({
      r2_buckets: [
        { binding: 'ARCHIVE', bucket_name: 'kilo-audit-archive', jurisdiction: 'eu' },
        {
          binding: 'SCRATCH',
          bucket_name: 'scratch',
          preview_bucket_name: 'kilo-audit-archive-local',
        },
      ],
    });
    const relay = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      ...NO_TRACES,
      r2_buckets: [{ binding: 'AUDIT_ARCHIVE', bucket_name: 'kilo-audit-archive' }],
      env: {
        qa: {
          name: 'audit-relay-qa',
          r2_buckets: [
            { binding: 'AUDIT_ARCHIVE', bucket_name: 'kilo-audit-archive', jurisdiction: 'eu' },
          ],
        },
        local: {
          name: 'audit-relay-local',
          r2_buckets: [{ binding: 'AUDIT_ARCHIVE', bucket_name: 'kilo-audit-archive-local' }],
        },
      },
    });
    expect(problemsOf(foreign, relay)).toEqual([
      `${PATH} (top level): ARCHIVE names kilo-audit-archive in bucket_name; only audit-relay may`,
      `${PATH} (top level): SCRATCH names kilo-audit-archive-local in preview_bucket_name; only audit-relay-local may`,
      'services/audit-relay/wrangler.jsonc (top level): AUDIT_ARCHIVE names kilo-audit-archive in bucket_name without jurisdiction eu; only the EU bucket exists and carries the lock rules',
      'services/audit-relay/wrangler.jsonc (env.qa): AUDIT_ARCHIVE names kilo-audit-archive in bucket_name; only audit-relay may',
    ]);
  });

  it('refuses a route that covers an STS or relay hostname from another config', () => {
    const config = consumer({
      routes: [
        { pattern: 'sts.kilo-sts.dev/v1/*', zone_name: 'kilo-sts.dev' },
        '*.kilo-sts.dev/*',
        '*.kiloapps.io/*',
        'o11y.kiloapps.io',
      ],
      env: { qa: { route: 'audit-relay.kiloapps.io' } },
    });
    const covers = (pattern: string, host: string, owner: string) =>
      `route ${pattern} covers ${host}, which only the ${owner} config serves`;
    expect(problemsOf(config)).toEqual([
      `${PATH} (top level): ${covers('sts.kilo-sts.dev/v1/*', 'sts.kilo-sts.dev', 'sts')}`,
      `${PATH} (top level): ${covers('*.kilo-sts.dev/*', 'sts.kilo-sts.dev', 'sts')}`,
      `${PATH} (top level): ${covers('*.kiloapps.io/*', 'audit-relay.kiloapps.io', 'audit-relay')}`,
      `${PATH} (env.qa): ${covers('audit-relay.kiloapps.io', 'audit-relay.kiloapps.io', 'audit-relay')}`,
    ]);
  });

  it('requires traces off in every block of STS, the relay and every config that binds STS', () => {
    const sts = parseWorkerConfig('services/sts/wrangler.jsonc', {
      name: 'sts',
      observability: { enabled: true },
      env: {
        qa: { name: 'sts-qa', observability: { traces: { enabled: true } } },
        local: { name: 'sts-local', observability: { traces: { enabled: false } } },
      },
    });
    const bindsSts = consumer({
      observability: undefined,
      services: [stsBinding('sts')],
      previews: { observability: { traces: { enabled: true } } },
    });
    const unrelated = parseWorkerConfig('services/other/wrangler.jsonc', {
      name: 'other',
      observability: { enabled: true },
    });
    const why =
      'it must be false, as a trace records outbound URLs and Durable Object SQL bindings';
    expect(problemsOf(sts, bindsSts, unrelated)).toEqual([
      `services/sts/wrangler.jsonc (top level): observability.traces.enabled resolves to undefined; ${why}`,
      `services/sts/wrangler.jsonc (env.qa): observability.traces.enabled resolves to true; ${why}`,
      `${PATH} (top level): observability.traces.enabled resolves to undefined; ${why}`,
      `${PATH} (top level) previews: observability.traces.enabled resolves to true; ${why}`,
    ]);
  });

  it('keeps production secrets of the shared store out of the non-production blocks of a config that binds STS', () => {
    const store = '342a86d9e3a94da698e82d0c6e2a36f0';
    const secrets = [
      { binding: 'A', store_id: store, secret_name: 'O11Y_SLACK_WEBHOOK_PAGE' },
      { binding: 'B', store_id: store, secret_name: 'O11Y_SLACK_WEBHOOK_PAGE_DEV' },
      { binding: 'C', store_id: 'another-store', secret_name: 'O11Y_SLACK_WEBHOOK_PAGE' },
    ];
    const config = consumer({
      services: [stsBinding('sts')],
      secrets_store_secrets: secrets,
      previews: {
        secrets_store_secrets: [{ binding: 'P', store_id: store, secret_name: 'O11Y_TOKEN' }],
      },
      env: { local: { services: [stsBinding('sts-local')], secrets_store_secrets: secrets } },
    });
    const unrelated = parseWorkerConfig('services/other/wrangler.jsonc', {
      name: 'other',
      env: { local: { secrets_store_secrets: secrets } },
    });
    const rule =
      'a non-production block reads only a _DEV, _DEVELOPMENT, _LOCAL or _TEST secret there';
    expect(problemsOf(config, unrelated)).toEqual([
      `${PATH} (top level) previews: P reads O11Y_TOKEN from the production Secrets Store; ${rule}`,
      `${PATH} (env.local): A reads O11Y_SLACK_WEBHOOK_PAGE from the production Secrets Store; ${rule}`,
    ]);
  });

  it('runs no production schedule from a non-production block of a config that binds STS', () => {
    const config = consumer({
      services: [stsBinding('sts')],
      triggers: { crons: ['* * * * *'] },
      env: {
        local: { services: [stsBinding('sts-local')] },
        dev: { triggers: { crons: ['*/5 * * * *'] } },
        ci: { triggers: { crons: [] } },
      },
    });
    expect(problemsOf(config)).toEqual([
      `${PATH} (env.local) inherits the production crons ["* * * * *"]; set triggers.crons to []`,
      `${PATH} (env.dev) sets triggers.crons ["*/5 * * * *"]; only production may run schedules, so set []`,
    ]);
    const withoutCrons = consumer({
      services: [stsBinding('sts')],
      env: { local: { services: [stsBinding('sts-local')] } },
    });
    expect(problemsOf(withoutCrons)).toEqual([]);
  });
});

describe('audit relay OIDC audience', () => {
  const PATH = 'services/audit-relay/wrangler.jsonc';
  const URL = 'https://eu.infisical.example';
  const IDENTITY = '00000000-0000-4000-8000-000000000001';
  const AUDIENCE = `${URL}/identities/${IDENTITY}`;
  const vars = {
    INFISICAL_AUDIT_URL: URL,
    INFISICAL_AUDIT_IDENTITY_ID: IDENTITY,
  };
  const oidc = (audience = AUDIENCE) => [{ binding: 'INFISICAL_AUDIT_OIDC', audience }];
  const relay = (extra: Record<string, unknown> = {}) =>
    parseWorkerConfig(PATH, { name: 'audit-relay', vars, oidc_tokens: oidc(), ...extra });

  it('accepts a matching audience and strips trailing slashes from the base URL', () => {
    expect(auditRelayOidcProblems([relay()])).toEqual([]);
    expect(
      auditRelayOidcProblems([relay({ vars: { ...vars, INFISICAL_AUDIT_URL: `${URL}///` } })])
    ).toEqual([]);
  });

  it('rejects a stale identity ID or base URL in the OIDC audience', () => {
    expect(
      auditRelayOidcProblems([
        relay({
          oidc_tokens: oidc(`${URL}/identities/00000000-0000-4000-8000-000000000002`),
        }),
      ])
    ).toEqual([
      `${PATH} (top level): INFISICAL_AUDIT_OIDC audience is ${URL}/identities/00000000-0000-4000-8000-000000000002, expected ${AUDIENCE}`,
    ]);
    expect(
      auditRelayOidcProblems([
        relay({ oidc_tokens: oidc(`https://old.infisical.example/identities/${IDENTITY}`) }),
      ])
    ).toEqual([
      `${PATH} (top level): INFISICAL_AUDIT_OIDC audience is https://old.infisical.example/identities/${IDENTITY}, expected ${AUDIENCE}`,
    ]);
  });

  it('requires exactly one INFISICAL_AUDIT_OIDC binding', () => {
    expect(auditRelayOidcProblems([relay({ oidc_tokens: [] })])).toEqual([
      `${PATH} (top level): expected exactly one oidc_tokens entry with binding INFISICAL_AUDIT_OIDC, found 0`,
    ]);
    expect(
      auditRelayOidcProblems([
        relay({
          oidc_tokens: [...oidc(), { binding: 'INFISICAL_AUDIT_OIDC', audience: AUDIENCE }],
        }),
      ])
    ).toEqual([
      `${PATH} (top level): expected exactly one oidc_tokens entry with binding INFISICAL_AUDIT_OIDC, found 2`,
    ]);
  });

  it('rejects missing, non-string or blank runtime vars', () => {
    expect(auditRelayOidcProblems([relay({ vars: {} })])).toEqual([
      `${PATH} (top level): INFISICAL_AUDIT_URL must be a non-empty string`,
      `${PATH} (top level): INFISICAL_AUDIT_IDENTITY_ID must be a non-empty string`,
    ]);
    expect(
      auditRelayOidcProblems([
        relay({ vars: { INFISICAL_AUDIT_URL: '   ', INFISICAL_AUDIT_IDENTITY_ID: 42 } }),
      ])
    ).toEqual([
      `${PATH} (top level): INFISICAL_AUDIT_URL must be a non-empty string`,
      `${PATH} (top level): INFISICAL_AUDIT_IDENTITY_ID must be a non-empty string`,
    ]);
  });

  it('checks only the top-level production block', () => {
    expect(
      auditRelayOidcProblems([
        relay({
          env: {
            local: {
              name: 'audit-relay-local',
              vars: { INFISICAL_AUDIT_URL: 'https://old.infisical.example' },
            },
          },
        }),
      ])
    ).toEqual([]);
  });
});

describe('deployment lists', () => {
  const stsConfig = (localEnvironment: string) =>
    parseWorkerConfig('services/sts/wrangler.jsonc', {
      name: 'sts',
      vars: { STS_ENVIRONMENT: 'production' },
      env: {
        local: { name: 'sts-local', vars: { STS_ENVIRONMENT: localEnvironment } },
      },
    });

  it('requires the STS config to deploy exactly the listed names and environments', () => {
    expect(internalWorkerProblems([stsConfig('development')])).toEqual([]);
    expect(internalWorkerProblems([stsConfig('production')])).toEqual([
      'services/sts/wrangler.jsonc deploys sts-local=production, sts=production; STS_DEPLOYMENTS lists sts-local=development, sts=production',
    ]);
    expect(internalWorkerProblems([])).toEqual(['expected one config named sts, found 0']);
  });

  it('requires an audit-relay config, once it exists, to deploy exactly the listed names', () => {
    const relay = parseWorkerConfig('services/audit-relay/wrangler.jsonc', {
      name: 'audit-relay',
      env: { dev: {} },
    });
    expect(internalWorkerProblems([stsConfig('development'), relay])).toEqual([
      'services/audit-relay/wrangler.jsonc deploys audit-relay, audit-relay-dev; AUDIT_RELAY_DEPLOYMENTS lists audit-relay, audit-relay-local',
    ]);
  });

  it('ties every worker-binding policy to a config here that binds STS, or to a listed external workload', () => {
    const bound = consumer({ services: [stsBinding('sts')] });
    const unbound = parseWorkerConfig('services/other/wrangler.jsonc', { name: 'other' });
    const fly = PolicySchema.parse({
      workload: 'flyer',
      environments: ALL_ENVIRONMENTS,
      identity: { kind: 'fly-oidc', org: 'kilo', orgId: '10', app: 'flyer', appId: '20' },
      secrets: [],
    });
    const policies = [
      workerBindingPolicy('consumer'),
      workerBindingPolicy('other'),
      workerBindingPolicy('absent'),
      workerBindingPolicy('bouncer-watch', ['production']),
      workerBindingPolicy('factory', ['production']),
      workerBindingPolicy('factory-vault', ['production']),
      fly,
    ];
    const hint = 'list it in EXTERNAL_WORKLOADS if another repository holds its config';
    expect(workerBindingPolicyProblems([bound, unbound], policies)).toEqual([
      `policy other has no config here that binds STS as other; ${hint}`,
      `policy absent has no config here that binds STS as absent; ${hint}`,
    ]);
    expect(workerBindingPolicyProblems([bound], [workerBindingPolicy('consumer')])).toEqual([
      'EXTERNAL_WORKLOADS lists bouncer-watch (Kilo-Org/bouncer), which has no worker-binding policy',
      'EXTERNAL_WORKLOADS lists factory (Kilo-Org/factory), which has no worker-binding policy',
      'EXTERNAL_WORKLOADS lists factory-vault (Kilo-Org/factory), which has no worker-binding policy',
    ]);
  });

  it('rejects foreign Durable Object and Hyperdrive bindings into internal-read-proxy', () => {
    const foreignDo = parseWorkerConfig('services/rogue/wrangler.jsonc', {
      name: 'rogue',
      durable_objects: {
        bindings: [
          { name: 'LEDGER', class_name: 'TokenLedgerDO', script_name: 'internal-read-proxy' },
        ],
      },
    });
    const foreignHd = parseWorkerConfig('services/rogue2/wrangler.jsonc', {
      name: 'rogue2',
      hyperdrive: [{ binding: 'DB', id: '001d353b5f8241fa888b66056e674db1' }],
    });
    expect(workerConfigProblems([foreignDo], []).join('\n')).toContain('internal-read-proxy');
    expect(workerConfigProblems([foreignHd], []).join('\n')).toContain(
      '001d353b5f8241fa888b66056e674db1'
    );
  });
});
