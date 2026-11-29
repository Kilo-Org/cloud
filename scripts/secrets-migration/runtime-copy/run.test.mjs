// Synthetic proof for the runtime copier driver (../runtime-copy-run.mjs) and its matrix
// workflow, for the checked-in table's Notifications entry. A simulated account (scripts,
// deployments, versions, store, copier, cron ticks) drives every branch. Each tick runs the real
// core `runTick` against the fake Infisical, so the receipts are the copier's own, and every gate
// is the real core gate. No provider, credential or real value is involved.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  OPERATOR_META,
  OPERATOR_SCHEMA,
  RENDER_CONFIG,
  ROLLOUT_WORKFLOWS,
  StopError,
  TIMING,
  activeRollouts,
  childEnv,
  cleanup,
  cloudflare,
  exitCode,
  github,
  jsonObjectSplitter,
  planDispatch,
  planRun,
  receiptsOf,
  rolloutRunsDuring,
  run,
  runChild,
  stopChild,
  targetOf,
} from '../runtime-copy-run.mjs';
import {
  OIDC_AUDIENCE,
  OIDC_CLAIMS,
  WORKER_SOURCES,
  copyEnvironment,
  moduleHashes,
  oidcBinding,
} from './checks.mjs';
import {
  BATCH,
  DISPATCH_SHA,
  DISPATCH_RUN_ID,
  IDENTITY_ID,
  JWT,
  OIDC_REQUEST_TOKEN,
  OIDC_URL,
  FIXTURE,
  armedCopierBindings,
  copierSettingsResult,
  fakeGateNamespace,
  fakeInfisical,
  fakeJwt,
  fakeOidc,
  fakeProviders,
  iso,
  leakForms,
  makeEnv,
  syntheticValues,
  unarmedCopierBindings,
} from './fakes.mjs';
import { CRON, RECEIPT_SCHEMA, WRITER_SECRET, runTick, tableOf } from './src/core.mjs';
import { TABLE } from './src/table.mjs';

const NAME_MAP = WORKER_SOURCES.notifications.names;
const TARGET = targetOf('notifications', FIXTURE);
const { copier: COPIER, targets: BATCH_TARGETS } = TARGET;

const T0 = Date.parse('2026-11-27T18:00:00Z');
const SHA = DISPATCH_SHA;
const STORE_ID = BATCH.rows[0].storeId;
const PRINCIPAL = 'synthetic-reader-principal';
const ns = () => randomUUID().replaceAll('-', '');
const CF_TOKEN_ID = 'b'.repeat(32);
const CF_EXPIRES = iso(T0 + 90 * 60_000);
const SOURCE_VERSION = 'e5a46300-3e14-47b2-a801-1d4df9dd4845';
const ENVIRONMENT_ID = 68;
const APPROVAL_PATH = `/repos/Kilo-Org/cloud/actions/runs/${DISPATCH_RUN_ID}/approvals`;
const ACCOUNT_RESOURCE = `com.cloudflare.api.account.${BATCH.accountId}`;

const approval = (worker = TARGET.worker) => ({
  state: 'approved',
  user: { id: 42, type: 'User' },
  environments: [{ id: ENVIRONMENT_ID, name: copyEnvironment(worker) }],
});

const environmentReadback = worker => ({
  id: String(ENVIRONMENT_ID),
  name: copyEnvironment(worker),
  canAdminsBypass: false,
  protectedBranches: false,
  customBranchPolicies: true,
  branchPolicies: ['branch:main'],
  reviewerRules: [{ reviewerIds: [OIDC_CLAIMS.actor_id, '42'], preventSelfReview: true }],
  secretNames: [
    'RUNTIME_COPY_CLOUDFLARE_API_TOKEN',
    'RUNTIME_COPY_OIDC_IDENTITY_ID',
    'RUNTIME_COPY_OPERATOR_PREFLIGHT',
  ],
  shadowedSecretNames: [],
});

const cloudflareReadback = () => ({
  approval: {
    reference: 'operator/approved-policy-1',
    tokenId: CF_TOKEN_ID,
    expiresAt: CF_EXPIRES,
  },
  effectivePolicy: {
    tokenId: CF_TOKEN_ID,
    expiresAt: CF_EXPIRES,
    policies: [
      {
        effect: 'allow',
        resources: { [ACCOUNT_RESOURCE]: '*' },
        permissionGroups: ['Workers Scripts Write', 'Secrets Store Write'],
      },
      {
        effect: 'allow',
        resources: { [ACCOUNT_RESOURCE]: { 'com.cloudflare.api.account.zone.*': '*' } },
        permissionGroups: ['Zone Read', 'Workers Routes Read'],
      },
    ],
  },
  exclusiveWindowEndsAt: CF_EXPIRES,
  sourceVersionId: SOURCE_VERSION,
});

function operatorMeta(overrides = {}, target = TARGET) {
  const { batch } = target;
  return {
    schema: OPERATOR_SCHEMA,
    batch: batch.id,
    commit: SHA,
    githubRunId: DISPATCH_RUN_ID,
    githubEnvironment: environmentReadback(batch.sourceScript),
    cloudflare: cloudflareReadback(),
    sourceScript: batch.sourceScript,
    targets: [...target.targets],
    readAt: iso(T0 - 5 * 60_000),
    allowedReaders: [PRINCIPAL],
    infisical: {
      names: Object.fromEntries(batch.rows.map(row => [row.secretPath, []])),
      syncs: [],
      imports: [],
      readers: [{ principal: PRINCIPAL, environment: 'production', paths: ['/shared'] }],
      approvalPolicies: [],
    },
    writer: {
      identityId: IDENTITY_ID,
      authMethod: 'oidc-auth',
      universalAuthPresent: false,
      oidc: oidcBinding(batch.sourceScript, SHA, DISPATCH_RUN_ID),
      permissions: batch.rows.map(r => ({
        action: 'create',
        environment: 'production',
        secretPath: r.secretPath,
        secretName: r.secretKey,
      })),
      auth: {
        accessTokenTTL: 2700,
        accessTokenMaxTTL: 2700,
        accessTokenNumUsesLimit: batch.rows.length + 1,
      },
    },
    ...overrides,
  };
}

function baseEnv(overrides = {}) {
  return {
    GITHUB_REPOSITORY: 'Kilo-Org/cloud',
    GITHUB_REPOSITORY_ID: OIDC_CLAIMS.repository_id,
    GITHUB_ACTOR_ID: OIDC_CLAIMS.actor_id,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_SHA: SHA,
    EXPECTED_COMMIT: SHA,
    GITHUB_RUN_ID: DISPATCH_RUN_ID,
    GITHUB_RUN_ATTEMPT: '1',
    RUNNER_TEMP: '/tmp/runner-temp',
    COPY_WORKER: 'notifications',
    GITHUB_TOKEN: 'synthetic-github-token',
    CLOUDFLARE_API_TOKEN: 'synthetic-cloudflare-token',
    M65_INFISICAL_IDENTITY_ID: IDENTITY_ID,
    ACTIONS_ID_TOKEN_REQUEST_URL: OIDC_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: OIDC_REQUEST_TOKEN,
    [OPERATOR_META]: JSON.stringify(operatorMeta()),
    PATH: '/usr/bin:/bin',
    HOME: '/tmp',
    ...overrides,
  };
}

const sourceBindings = (names = NAME_MAP) => [
  ...names.map(r => ({
    name: r.binding,
    type: 'secrets_store_secret',
    store_id: r.storeId,
    secret_name: r.secretName,
  })),
  { name: 'WORKER_ENV', type: 'plain_text', text: 'production' },
];

/**
 * A simulated account. `o` switches failure modes; `world.calls` records every effect. Copier
 * versions keep their own bindings, as `GET .../versions/<id>` returns them.
 */
function makeWorld(o = {}) {
  const table = o.table ?? FIXTURE;
  const { batch, copier: copierScript, source } = targetOf(o.worker ?? 'notifications', table);
  const sourceNames = WORKER_SOURCES[source].names;
  const values = syntheticValues(batch);
  const infisical = fakeInfisical({ batch, ...o.infisical });
  const oidcCalls = o.oidcCalls ?? [];
  const oidc = fakeOidc({
    jwt: o.jwt ?? fakeJwt({}, source),
    status: o.oidcStatus,
    calls: oidcCalls,
  });
  const fetchImpl = fakeProviders(infisical, oidc);
  const gate = fakeGateNamespace();
  const clock = { t: T0, now: () => clock.t };
  const calls = [];
  const readLog = [];
  const scripts = new Map([
    [
      source,
      {
        versions: [{ version_id: SOURCE_VERSION, percentage: 100 }],
        bindings: sourceBindings(sourceNames),
      },
    ],
    ['other-a', { versions: [{ version_id: randomUUID(), percentage: 100 }], bindings: [] }],
    [
      'other-b',
      {
        versions: [
          { version_id: randomUUID(), percentage: 90 },
          { version_id: randomUUID(), percentage: 10 },
        ],
        bindings: [],
      },
    ],
  ]);
  if (o.copierPreexists)
    scripts.set(copierScript, {
      versions: [{ version_id: randomUUID(), percentage: 100 }],
      bindings: [],
    });
  o.setup?.(scripts);
  const storeSecrets = sourceNames.map(r => ({
    id: ns(),
    name: r.secretName,
    status: 'active',
    scopes: ['workers'],
  }));
  let copier = null;
  let snapshots = 0;
  let sourceReads = 0;
  let storeReads = 0;
  const world = {
    values,
    infisical,
    oidc,
    oidcCalls,
    fetch: (url, init) => {
      calls.push(['provider', new URL(url).pathname]);
      return fetchImpl(url, init);
    },
    masked: [],
    gate,
    clock,
    calls,
    readLog,
    scripts,
    table,
    o,
    secretInputs: [],
  };

  const fail = name => {
    if (o.cfFail?.[name]) throw new StopError(o.cfFail[name]);
  };
  const newCopierVersion = bindings => {
    copier.version = randomUUID();
    copier.versions.set(copier.version, bindings);
    copier.armed = bindings.some(b => b.name === WRITER_SECRET);
  };

  world.cf = {
    async verifyAccountToken() {
      calls.push(['cf', 'verifyAccountToken']);
      return { id: CF_TOKEN_ID, status: 'active', expires_on: CF_EXPIRES, ...o.tokenVerify };
    },
    async deploymentVersions(name, opts) {
      if (name === source && opts?.timeoutMs !== undefined) {
        calls.push(['cf', 'snapshot']);
        o.onSnapshot?.(world, ++snapshots);
      }
      fail('deploymentVersions');
      o.onDeploymentVersions?.(world, name);
      const versions =
        name === copierScript && copier
          ? [{ version_id: copier.version, percentage: 100 }]
          : structuredClone(scripts.get(name)?.versions ?? null);
      return versions?.sort((a, b) => a.version_id.localeCompare(b.version_id)) ?? null;
    },
    async version(name, versionId) {
      calls.push(['cf', 'version', name]);
      if (name === copierScript && copier?.versions.has(versionId)) {
        return { id: versionId, bindings: structuredClone(copier.versions.get(versionId)) };
      }
      const s = scripts.get(name);
      if (!s?.versions.some(v => v.version_id === versionId)) {
        throw new StopError('cloudflare_api_error');
      }
      const bindings =
        name === source
          ? (o.onSourceVersion?.(++sourceReads, s.bindings) ?? s.bindings)
          : s.bindings;
      return { id: versionId, bindings: structuredClone(bindings) };
    },
    async scriptSettings(name) {
      fail('scriptSettings');
      if (name === copierScript && copier) return { ...copierSettingsResult(), ...o.settingsPatch };
      // The source's settings always look right; the gates must read its serving version.
      const s = scripts.get(name);
      return s ? { bindings: s.bindings } : null;
    },
    async scriptStatus(name) {
      return (name === copierScript && copier) || scripts.has(name) ? 200 : 404;
    },
    async schedules() {
      return [CRON];
    },
    async subdomain() {
      return { enabled: false, previews_enabled: false };
    },
    async moduleHashes() {
      return moduleHashes();
    },
    async doNamespaces(name) {
      return copier && name === copierScript
        ? [{ id: copier.namespace, script: copierScript, class: 'M65Gate' }]
        : [];
    },
    async domains() {
      return [];
    },
    async routes() {
      return [];
    },
    async queueConsumers() {
      return [];
    },
    async workflows() {
      return [];
    },
    async storeSecrets(storeId) {
      fail('storeSecrets');
      assert.equal(storeId, STORE_ID);
      return structuredClone(o.onStoreSecrets?.(++storeReads, storeSecrets) ?? storeSecrets);
    },
    async deleteScript(name) {
      calls.push(['cf', 'deleteScript', name]);
      assert.equal(name, copierScript);
      fail('deleteScript');
      copier = null;
    },
  };

  world.gh = {
    async reviewHistory(runId) {
      calls.push(['gh', 'reviewHistory', runId]);
      assert.equal(runId, DISPATCH_RUN_ID);
      return [approval(source)];
    },
    async activeRuns(workflow) {
      calls.push(['gh', 'activeRuns', workflow]);
      return o.activeRuns?.(workflow, world) ?? 0;
    },
    async runsCreated(workflow, from, to) {
      calls.push(['gh', 'runsCreated', workflow, from, to]);
      return { total: 0, runs: [] };
    },
  };

  world.printed = [];
  world.printTable = text => world.printed.push(text);
  world.node = async args => {
    calls.push(['node', args[0]]);
    assert.equal(args[0], RENDER_CONFIG);
    const flags = Object.fromEntries(
      args.slice(1).reduce((a, v, i, all) => (i % 2 ? a : [...a, [v, all[i + 1]]]), [])
    );
    world.pins = {
      M65_RUN_ID: flags['--run-id'],
      M65_BATCH: flags['--batch'],
      M65_NOT_BEFORE: flags['--not-before'],
      M65_NOT_AFTER: flags['--not-after'],
      M65_INFISICAL_IDENTITY_ID: flags['--identity-id'],
      M65_TOKEN_EXPIRES_AT: flags['--token-expires-at'],
    };
    world.out = flags['--out'];
    return {
      code: 0,
      output: `${JSON.stringify({
        configPath: flags['--out'],
        configSha256: 'f'.repeat(64),
        name: copierScript,
        cron: CRON,
        notBefore: flags['--not-before'],
        notAfter: flags['--not-after'],
      })}\n`,
    };
  };

  /** `o.deploy` / `o.put`: `{code, lands, bindings}`; defaults are a clean landed write. */
  world.wrangler = async (args, opts = {}) => {
    calls.push(['wrangler', ...args]);
    world.writes = [
      ...(world.writes ?? []),
      { verb: args[0], at: clock.t, ...opts, stdin: undefined },
    ];
    clock.t += 20_000;
    if (args[0] === 'deploy') {
      const { code = 0, lands = true, pins = world.pins } = o.deploy ?? {};
      if (lands) {
        copier = { deployedAt: clock.t, pins: world.pins, namespace: ns(), versions: new Map() };
        newCopierVersion(unarmedCopierBindings(pins, copier.namespace, batch));
      }
      return { code, output: code ? 'X [code: 10021]' : '' };
    }
    if (args[0] === 'secret') {
      world.secretInputs.push(opts.stdin);
      o.onPut?.(world);
      const { code = 0, lands = true, extra = [] } = o.put ?? {};
      if (lands) {
        copier.armedAt = clock.t;
        newCopierVersion([...armedCopierBindings(copier.pins, copier.namespace, batch), ...extra]);
      }
      return { code, output: '' };
    }
    throw new Error(`unexpected wrangler ${args[0]}`);
  };

  world.replaceCopierVersion = () => {
    copier.version = randomUUID();
  };

  world.startTail = () => ({
    async next(deadline) {
      if (!copier || o.noTicks || (o.ticksStopAfterArm && copier.armed)) {
        clock.t = Math.max(clock.t, deadline);
        return null;
      }
      const first = copier.deployedAt + (o.propagationMs ?? 3 * 60_000);
      const t = Math.ceil(Math.max(clock.t, first) / 60_000) * 60_000;
      const stopAt = o.ticksStopAtWindow ? Date.parse(copier.pins.M65_NOT_BEFORE) : Infinity;
      if (t > deadline || t >= stopAt) {
        clock.t = Math.max(clock.t, deadline);
        return null;
      }
      clock.t = t + 1_000;
      const env = makeEnv({
        values,
        gate,
        notBefore: copier.pins.M65_NOT_BEFORE,
        notAfter: copier.pins.M65_NOT_AFTER,
        armed: copier.armed,
        token: world.secretInputs.at(-1),
        batch,
        readLog,
        extra: {
          M65_RUN_ID: copier.pins.M65_RUN_ID,
          M65_INFISICAL_IDENTITY_ID: copier.pins.M65_INFISICAL_IDENTITY_ID,
          M65_TOKEN_EXPIRES_AT: copier.pins.M65_TOKEN_EXPIRES_AT,
          CF_VERSION_METADATA: { id: copier.version, tag: '', timestamp: iso(copier.deployedAt) },
        },
      });
      const receipt = await runTick({
        env,
        cron: CRON,
        scheduledTime: t,
        now: () => clock.t,
        fetchImpl: infisical.fetch,
        batch,
      });
      return {
        outcome: 'ok',
        scriptName: copierScript,
        event: { cron: CRON, scheduledTime: t },
        logs: [{ message: [JSON.stringify(receipt)], level: 'log', timestamp: clock.t }],
        exceptions: o.exceptions ? [{ name: 'Error', message: 'synthetic' }] : [],
      };
    },
    async stop() {
      calls.push(['tail', 'stop']);
      return 'exited';
    },
  });
  return world;
}

function ioOf(world, o = {}, env = baseEnv()) {
  return {
    env,
    clock: world.clock,
    cf: world.cf,
    gh: world.gh,
    node: world.node,
    wrangler: world.wrangler,
    startTail: world.startTail,
    fetchImpl: world.fetch,
    mask: line => world.masked.push(line),
    headSha: o.headSha ?? SHA,
    log: () => {},
    printTable: world.printTable,
    nameTable: o.nameTable,
    table: world.table,
    signal: o.signal,
    sleep: async () => {},
  };
}

async function drive(o = {}, envOverrides = {}) {
  const world = makeWorld(o);
  const logs = [];
  const env = baseEnv(envOverrides);
  const report = await run({
    ...ioOf(world, o, env),
    log: line => logs.push(JSON.stringify(line)),
  });
  const text = JSON.stringify(report) + logs.join('\n') + world.printed.join('\n');
  const leaked = leakForms(world.values, [
    ...world.oidcCalls.map(c => c.auth ?? ''),
    ...world.infisical.issued,
    OIDC_REQUEST_TOKEN,
    'synthetic-github-token',
    'synthetic-cloudflare-token',
  ]).filter(f => text.includes(f));
  return { world, report, env, leaked, text };
}

/** Effects in order: Wrangler verbs, with the REST cleanup delete reported as `delete`. */
const wranglerVerbs = world =>
  world.calls
    .filter(c => c[0] === 'wrangler' || (c[0] === 'cf' && c[1] === 'deleteScript'))
    .map(c => (c[0] === 'wrangler' ? c[1] : 'delete'));

const callIndex = (world, ...match) =>
  world.calls.findIndex(c => match.every((m, i) => c[i] === m));

/** Nothing was armed: no `secret put`, no Infisical create, no source read. */
function assertNeverArmed(world) {
  assert.ok(!wranglerVerbs(world).includes('secret'));
  assert.deepEqual(world.secretInputs, []);
  assert.equal(world.infisical.creates, 0);
  assert.equal(world.readLog.length, 0);
}

test('happy path: unarmed preflight, then arm, one copy, cleanup; Cloudflare half complete', async () => {
  const { world, report, env, leaked } = await drive();
  assert.equal(report.status, 'cloudflare_complete', JSON.stringify(report.gates));
  assert.equal(exitCode(report), 0);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.deepEqual(world.secretInputs, world.infisical.issued);
  assert.deepEqual(world.masked, [JWT, ...world.infisical.issued]);
  assert.ok(world.calls.every(c => !c.includes(world.infisical.issued[0])));
  assert.equal(env[WRITER_SECRET], undefined);
  assert.equal(env[OPERATOR_META], undefined);
  assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined);
  assert.equal(env.ACTIONS_ID_TOKEN_REQUEST_URL, undefined);
  assert.equal(world.oidcCalls[0].audience, OIDC_AUDIENCE);
  assert.equal(world.infisical.logins, 1);
  assert.deepEqual(report.driverRevoke, { revoke: 200, status: 401, revoked: true });
  assert.deepEqual(report.rowResults, [
    {
      target: BATCH_TARGETS[0],
      created: 'yes',
      bytesParity: true,
      serializationParity: true,
      echo: 'equal',
      reason: null,
    },
  ]);
  assert.equal(world.infisical.creates, 1);
  assert.deepEqual([...world.infisical.store.keys()], [...BATCH_TARGETS]);
  assert.deepEqual(report.batchTargets, [
    '/workloads/notifications/NOTIFICATIONS_EXPO_ACCESS_TOKEN',
  ]);
  assert.equal(world.gate.state.outcome, 'complete');
  assert.equal(report.finalReceipt.schema, RECEIPT_SCHEMA);
  assert.equal(report.finalReceipt.gate, 'consumed_now');
  assert.equal(report.finalReceipt.versionId, report.armedVersion);
  assert.notEqual(report.armedVersion, report.unarmedVersion);
  assert.equal(report.preflightPins.versionId, report.armedVersion);
  assert.equal(report.preflightPins.unarmedVersionId, report.unarmedVersion);
  assert.equal(report.deployWrite, 'proved');
  assert.equal(report.armWrite, 'proved');
  assert.equal(report.unresolved, undefined);
  // The earliest eligible tick: the first minute at least the 24-minute lead ahead.
  assert.equal(report.notBefore, iso(T0 + 24 * 60_000));
  assert.deepEqual(
    report.phases.map(p => p.name),
    [
      'name_table',
      'verify_environment_approval',
      'github_guards',
      'verify_cloudflare_token',
      'snapshot_before',
      'verify_source',
      'render',
      'deploy_unarmed',
      'await_unarmed_readiness',
      'preflight_gate',
      'guards_before_arm',
      'arm',
      'arm_readback',
      'await_armed_readiness',
      'await_result',
      'postrun_cloudflare_gate',
    ]
  );
  assert.deepEqual(
    report.gates.map(g => [g.gate, g.ok]),
    [
      ['table', true],
      ['source-preflight', true],
      ['preflight', true],
      ['preflight-armed', true],
      ['postrun-cloudflare', true],
    ]
  );
  // The source's serving version was read from the version itself, before and after the run.
  assert.ok(world.calls.filter(c => c[1] === 'version' && c[2] === 'notifications').length >= 2);
  const put = world.writes.find(w => w.verb === 'secret');
  assert.ok(put.timeoutMs > 0);
  assert.ok(put.timeoutMs <= Date.parse(report.notBefore) - 2 * 60_000 - put.at);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.equal(report.cleanup.gateNamespacePresent, false);
  assert.deepEqual(report.cleanup.drift, []);
  assert.equal(report.cleanup.rolloutRuns, undefined);
  assert.equal(report.cleanup.gate.ok, true);
  assert.ok(callIndex(world, 'cf', 'deleteScript') < callIndex(world, 'tail', 'stop'));
  assert.equal(report.tail.stop, 'exited');
  assert.ok(
    Date.parse(report.phases.find(p => p.name === 'arm').at) < Date.parse(report.notBefore)
  );
  assert.equal(world.printed.length, 1);
  const lines = world.printed[0].split('\n');
  assert.equal(
    lines[0],
    'old binding name | store secret_name (if any) | STS lookup name (= Infisical target) | policy entry'
  );
  assert.equal(lines.length, NAME_MAP.length + 1, 'all four lookup names are proved and printed');
  assert.ok(lines.slice(1).every(l => l.split(' | ').length === 4));
  assert.deepEqual(leaked, []);
});

test('the confirmed Session Ingest table reaches the real copy core with one Create-only row', async () => {
  const target = targetOf('session-ingest', TABLE);
  const { world, report, leaked } = await drive(
    { table: TABLE, worker: target.worker },
    { COPY_WORKER: target.worker, [OPERATOR_META]: JSON.stringify(operatorMeta({}, target)) }
  );
  assert.equal(exitCode(report), 0, JSON.stringify(report));
  assert.deepEqual(report.monitoredWorkers, ['session-ingest']);
  assert.deepEqual(world.readLog, ['SESSION_SHARE_JWT_SECRET_PROD']);
  assert.deepEqual(report.rowResults, [
    {
      target: '/workloads/session-ingest/SESSION_SHARE_JWT_SECRET',
      created: 'yes',
      bytesParity: true,
      serializationParity: true,
      echo: 'equal',
      reason: null,
    },
  ]);
  assert.deepEqual([...world.infisical.store.keys()], target.targets);
  assert.equal(
    world.infisical.store.get(target.targets[0]),
    world.values.SESSION_SHARE_JWT_SECRET_PROD
  );
  assert.deepEqual(leaked, []);
});

// The combined table's Auto Routing batch binds /shared/O11Y_CF_AE_API_TOKEN, and Kilo Ops is the
// other reviewed table Worker that binds the same Store entry as CF_ANALYTICS_API_KEY. A live
// serving version for Kilo Ops is the M142 parity metadata both gates read.
const kiloOpsScript = ({
  version = randomUUID(),
  storeId = STORE_ID,
  secretName = 'O11Y_CF_AE_API_TOKEN',
  percentage = 100,
} = {}) => ({
  versions: [{ version_id: version, percentage }],
  bindings: [
    {
      name: 'CF_ANALYTICS_API_KEY',
      type: 'secrets_store_secret',
      store_id: storeId,
      secret_name: secretName,
    },
  ],
});

const AUTO_ROUTING = targetOf('auto-routing', TABLE);

test('Auto Routing: the combined table admits the shared analytics binder and pins it through cleanup', async () => {
  const deploymentReads = new Set();
  const { world, report, leaked } = await drive(
    {
      table: TABLE,
      worker: AUTO_ROUTING.worker,
      setup: scripts => scripts.set('kilo-ops', kiloOpsScript()),
      onDeploymentVersions: (_world, name) => deploymentReads.add(name),
    },
    {
      COPY_WORKER: AUTO_ROUTING.worker,
      [OPERATOR_META]: JSON.stringify(operatorMeta({}, AUTO_ROUTING)),
    }
  );
  assert.equal(report.status, 'cloudflare_complete', JSON.stringify(report.gates));
  assert.equal(exitCode(report), 0);
  assert.deepEqual(
    report.gates.map(g => [g.gate, g.ok]),
    [
      ['table', true],
      ['source-preflight', true],
      ['preflight', true],
      ['preflight-armed', true],
      ['postrun-cloudflare', true],
    ]
  );
  // One environment, one source version, one writer and this batch's two shared Creates.
  assert.equal(world.infisical.logins, 1);
  assert.deepEqual(world.readLog, ['O11Y_CF_AE_API_TOKEN', 'AUTO_ROUTING_DECISION_SECRET']);
  assert.deepEqual([...world.infisical.store.keys()], [...AUTO_ROUTING.targets]);
  assert.deepEqual(
    report.rowResults.map(r => [r.target, r.created]),
    AUTO_ROUTING.targets.map(t => [t, 'yes'])
  );
  // The snapshots cover the selected source and its actual shared binder, no unrelated Worker.
  assert.deepEqual(report.monitoredWorkers, ['auto-routing', 'kilo-ops']);
  assert.deepEqual([...deploymentReads].sort(), ['auto-routing', 'kilo-ops', AUTO_ROUTING.copier]);
  const snapshots = world.calls.filter(c => c[0] === 'cf' && c[1] === 'snapshot');
  assert.equal(snapshots.length, 3, 'before, pre-arm and cleanup');
  assert.deepEqual(report.cleanup.drift, []);
  assert.ok(
    world.calls.some(c => c[0] === 'cf' && c[1] === 'version' && c[2] === 'kilo-ops'),
    'the source gate reads the binder serving version'
  );
  assert.deepEqual(leaked, []);
});

test('Auto Routing: a mismatched shared binder blocks the source gate before any copier deploy', async () => {
  for (const [opts, code] of [
    [{}, 'shared_parity_live_differs_O11Y_CF_AE_API_TOKEN'],
    [
      {
        setup: scripts => scripts.set('kilo-ops', kiloOpsScript({ storeId: '0'.repeat(32) })),
      },
      'shared_parity_live_differs_O11Y_CF_AE_API_TOKEN',
    ],
    [
      {
        setup: scripts =>
          scripts.set('kilo-ops', kiloOpsScript({ secretName: 'O11Y_CF_AE_API_TOKEN_STAGING' })),
      },
      'shared_parity_live_differs_O11Y_CF_AE_API_TOKEN',
    ],
    [
      { setup: scripts => scripts.set('kilo-ops', kiloOpsScript({ percentage: 50 })) },
      'shared_parity_live_differs_O11Y_CF_AE_API_TOKEN',
    ],
  ]) {
    const { world, report, leaked } = await drive(
      { table: TABLE, worker: AUTO_ROUTING.worker, ...opts },
      {
        COPY_WORKER: AUTO_ROUTING.worker,
        [OPERATOR_META]: JSON.stringify(operatorMeta({}, AUTO_ROUTING)),
      }
    );
    assert.equal(report.stopReason, 'source_preflight_failed', JSON.stringify(report.gates));
    assert.deepEqual(report.gates.at(-1).failures, [code]);
    assert.deepEqual(wranglerVerbs(world), []);
    assert.equal(world.infisical.creates, 0);
    assert.equal(world.readLog.length, 0);
    assert.ok(!report.phases.some(p => p.name === 'deploy_unarmed'));
    assert.equal(report.driverRevoke.revoked, true);
    assert.deepEqual(leaked, []);
  }
});

test('Auto Routing: binder deployment drift after the first snapshot blocks before arming', async () => {
  const { world, report } = await drive(
    {
      table: TABLE,
      worker: AUTO_ROUTING.worker,
      setup: scripts => scripts.set('kilo-ops', kiloOpsScript()),
      onSnapshot: (w, n) => {
        if (n === 2) w.scripts.set('kilo-ops', kiloOpsScript());
      },
    },
    {
      COPY_WORKER: AUTO_ROUTING.worker,
      [OPERATOR_META]: JSON.stringify(operatorMeta({}, AUTO_ROUTING)),
    }
  );
  assert.equal(report.stopReason, 'drift_before_arm');
  assert.deepEqual(report.drift, ['kilo-ops']);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.deepEqual(report.cleanup.drift, ['kilo-ops']);
  assert.equal(report.cleanup.gate.ok, false);
  assert.equal(exitCode(report), 1);
});

test('a declined or parity-failed Create is reported by target, without retry or successful exit', async () => {
  for (const [infisical, created, echo, reason] of [
    [{ preexisting: BATCH_TARGETS }, 'no', null, 'create_http_400'],
    [{ normalize: v => v.toUpperCase() }, 'yes', 'differs', 'stored_echo_mismatch'],
  ]) {
    const { world, report, leaked } = await drive({ infisical });
    assert.deepEqual(
      [report.status, exitCode(report), world.infisical.creates],
      ['incomplete', 1, 1]
    );
    assert.deepEqual(report.rowResults, [
      {
        target: BATCH_TARGETS[0],
        created,
        bytesParity: true,
        serializationParity: true,
        echo,
        reason,
      },
    ]);
    assert.deepEqual(report.driverRevoke, { revoke: 200, status: 401, revoked: true });
    if (created === 'no')
      assert.equal(world.infisical.store.get(BATCH_TARGETS[0]), 'pre-existing-synthetic');
    assert.deepEqual(leaked, []);
  }
});

test('whole run with the real GitHub client never requests environment settings', async t => {
  // The only job-token reads are the exact-run approval and the rollout guard.
  const scenarios = {
    happy: [{}, 'cloudflare_complete'],
    // Drift also lists rollout runs during cleanup, so every GitHub read of the driver is covered.
    drift: [
      {
        onSnapshot: (w, n) => {
          if (n === 2)
            w.scripts.get('notifications').versions = [
              { version_id: randomUUID(), percentage: 100 },
            ];
        },
      },
      null,
    ],
  };
  for (const [name, [o, status]] of Object.entries(scenarios)) {
    await t.test(name, async () => {
      const urls = [];
      const fetchImpl = async url => {
        urls.push(new URL(url));
        if (new URL(url).pathname === APPROVAL_PATH) return Response.json([approval()]);
        return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), {
          status: 200,
        });
      };
      const world = makeWorld(o);
      world.gh = github({ token: 'synthetic-github-token', fetchImpl });
      const report = await run({ ...ioOf(world, o, baseEnv()), log: () => {} });
      if (status) assert.equal(report.status, status, JSON.stringify(report.gates));
      else assert.equal(report.stopReason, 'drift_before_arm');
      assert.ok(urls.length >= ROLLOUT_WORKFLOWS.length);
      assert.equal(urls[0].pathname, APPROVAL_PATH);
      if (name === 'drift') assert.ok(urls.some(u => u.searchParams.has('created')));
      for (const u of urls) {
        assert.ok(!/\/environments\b|deployment-branch-policies/.test(u.pathname), u.pathname);
        if (u.pathname === APPROVAL_PATH) continue;
        assert.match(u.pathname, /^\/repos\/Kilo-Org\/cloud\/actions\/workflows\/[\w.-]+\/runs$/);
      }
      assert.equal(urls.filter(u => u.pathname === APPROVAL_PATH).length, 1);
    });
  }
});

test('window: the earliest minute tick that both the lead and the token expiry allow', () => {
  const at = (expiresMs, nowMs = T0) => planRun(baseEnv(), nowMs, expiresMs);
  const lead = at(T0 + 45 * 60_000);
  assert.equal(lead.notBefore, T0 + 24 * 60_000);
  assert.equal(lead.notAfter, T0 + 39 * 60_000);
  const byExpiry = at(T0 + 60 * 60_000);
  assert.equal(byExpiry.notBefore, T0 + 30 * 60_000);
  assert.equal(byExpiry.notAfter, T0 + 45 * 60_000);
  const seconds = at(T0 + 60 * 60_000, T0 + 10_000);
  assert.equal(seconds.notBefore, T0 + 30 * 60_000);
  // Boundaries: the earliest expiry a 24-minute lead allows, and the 60-minute custody horizon.
  assert.equal(at(T0 + 40 * 60_000).notBefore, T0 + 24 * 60_000);
  assert.deepEqual(at(T0 + 40 * 60_000 - 1_000), { problem: 'writer_expiry_too_soon' });
  assert.deepEqual(at(T0 + 61 * 60_000, T0 + 60_000).notBefore, T0 + 31 * 60_000);
  assert.deepEqual(at(T0 + 60 * 60_000 + 1_000), { problem: 'writer_expiry_too_far' });
  assert.deepEqual(at(T0 + 75 * 60_000), { problem: 'writer_expiry_too_far' });
  assert.deepEqual(at(NaN), { problem: 'writer_expiry_unreadable' });
  for (const p of [lead, byExpiry]) {
    assert.ok(p.armDeadline < p.putDeadline && p.putDeadline < p.armedReadyDeadline);
    assert.ok(p.armedReadyDeadline < p.notBefore);
    assert.equal(p.cleanupDeadline, T0 + TIMING.stepLimitMs - TIMING.cleanupSlackMs);
  }
});

test('context and operator refusals make no provider, GitHub or process call', async t => {
  const cases = [
    [{ GITHUB_REF: 'refs/heads/feature' }, 'ref'],
    [{ COPY_WORKER: 'not-in-table' }, 'worker'],
    [{ COPY_WORKER: '__proto__' }, 'worker'],
    [{ COPY_WORKER: '' }, 'worker'],
    [{ COPY_WORKER: 'notifications,notifications' }, 'worker'],
    [{ COPY_WORKER: 'notifications notifications' }, 'worker'],
    [{ COPY_WORKER: ' notifications' }, 'worker'],
    [{ COPY_WORKER: 'Notifications' }, 'worker'],
    [{ COPY_WORKER: ['notifications'] }, 'worker'],
    [{ COPY_WORKER: ['notifications', 'notifications'] }, 'worker'],
    [{ GITHUB_RUN_ID: 'wrong' }, 'run_id'],
    [{ CLOUDFLARE_API_TOKEN: '' }, 'cloudflare_token'],
    [{ GITHUB_REPOSITORY: 'someone/cloud' }, 'repository'],
    [{ GITHUB_REPOSITORY_ID: '1' }, 'repository'],
    [{ GITHUB_ACTOR_ID: '1' }, 'actor_id'],
    [{ GITHUB_RUN_ATTEMPT: '2' }, 'run_attempt'],
    [{ GITHUB_EVENT_NAME: 'push' }, 'event'],
    [{ EXPECTED_COMMIT: 'd'.repeat(40) }, 'expected_commit'],
    [{ GITHUB_TOKEN: '' }, 'github_token'],
    [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: '' }, 'oidc_request'],
    [{ ACTIONS_ID_TOKEN_REQUEST_URL: '' }, 'oidc_request'],
    [{ [OPERATOR_META]: '' }, 'operator_meta'],
    [{ M65_INFISICAL_IDENTITY_ID: 'not-a-uuid' }, 'identity_id'],
    [{ M65_INFISICAL_IDENTITY_ID: '' }, 'identity_id'],
    [{ [OPERATOR_META]: JSON.stringify(operatorMeta(), null, 2) }, 'operator_meta_not_compact'],
    [
      { [OPERATOR_META]: JSON.stringify(operatorMeta({ commit: 'e'.repeat(40) })) },
      'operator_meta_commit',
    ],
    [{ GITHUB_RUN_ID: '4243' }, 'operator_meta_run'],
    [
      { [OPERATOR_META]: JSON.stringify(operatorMeta({ readAt: iso(T0 - 31 * 60_000) })) },
      'operator_meta_stale',
    ],
    [
      { [OPERATOR_META]: JSON.stringify(operatorMeta({ targets: BATCH_TARGETS.slice(1) })) },
      'operator_meta_targets',
    ],
    [{ [OPERATOR_META]: JSON.stringify({ ...operatorMeta(), extra: true }) }, 'operator_meta_keys'],
    [
      {
        [OPERATOR_META]: JSON.stringify(
          operatorMeta({ writer: { ...operatorMeta().writer, identityId: randomUUID() } })
        ),
      },
      'operator_meta_identity',
    ],
    [
      {
        [OPERATOR_META]: JSON.stringify(
          operatorMeta({
            writer: { ...operatorMeta().writer, oidc: { subject: 'repo:x' } },
          })
        ),
      },
      'operator_meta_shape',
    ],
  ];
  for (const [env, problem] of cases) {
    await t.test(problem, async () => {
      const { world, report } = await drive({}, env);
      assert.equal(report.status, 'refused');
      assert.deepEqual(report.problems, [problem]);
      assert.deepEqual(world.calls, []);
      assert.deepEqual(world.oidcCalls, []);
      assert.deepEqual(world.infisical.calls, []);
      assert.equal(exitCode(report), 1);
    });
  }
  await t.test('checkout_head', async () => {
    const { world, report } = await drive({ headSha: 'b'.repeat(40) });
    assert.deepEqual(report.problems, ['checkout_head']);
    assert.deepEqual(world.calls, []);
  });
});

test('missing or weak environment protection and cloud grants refuse before mint', async () => {
  const env = environmentReadback(TARGET.worker);
  const review = env.reviewerRules[0];
  for (const githubEnvironment of [
    null,
    { ...env, id: null },
    { ...env, name: 'production' },
    { ...env, canAdminsBypass: true },
    { ...env, protectedBranches: true },
    { ...env, customBranchPolicies: false },
    { ...env, branchPolicies: ['branch:*'] },
    { ...env, reviewerRules: [] },
    { ...env, reviewerRules: [review, review] },
    { ...env, reviewerRules: [{ ...review, preventSelfReview: false }] },
    { ...env, reviewerRules: [{ ...review, reviewerIds: [OIDC_CLAIMS.actor_id] }] },
    { ...env, reviewerRules: [{ ...review, reviewerIds: ['42', '43'] }] },
    { ...env, secretNames: env.secretNames.slice(1) },
    { ...env, shadowedSecretNames: [env.secretNames[0]] },
  ]) {
    const meta = operatorMeta({ githubEnvironment });
    const { world, report } = await drive({}, { [OPERATOR_META]: JSON.stringify(meta) });
    assert.deepEqual(report.problems, ['operator_environment_unproved']);
    assert.deepEqual(world.calls, []);
  }
  const correct = cloudflareReadback();
  const [account, zone] = correct.effectivePolicy.policies;
  for (const change of [
    c => (c.approval.reference = ''),
    c => (c.approval.tokenId = null),
    c => (c.effectivePolicy.tokenId = 'a'.repeat(32)),
    c => (c.effectivePolicy.expiresAt = null),
    c => (c.effectivePolicy.expiresAt = iso(T0 + 80 * 60_000)),
    c => (c.effectivePolicy.policies = [account]),
    c => (c.effectivePolicy.policies[0].permissionGroups = ['Workers Scripts Write']),
    c => c.effectivePolicy.policies[0].permissionGroups.push('Account API Tokens Read'),
    c => c.effectivePolicy.policies[0].permissionGroups.push('Workers Scripts Write'),
    c => (c.effectivePolicy.policies[1].permissionGroups = ['Zone Read']),
    c => (c.effectivePolicy.policies = [account, zone, zone]),
    c => (c.effectivePolicy.policies[0].resources = { 'com.cloudflare.api.account.*': '*' }),
    c => (c.effectivePolicy.policies[1].resources = { 'com.cloudflare.api.account.zone.*': '*' }),
    c => (c.effectivePolicy.policies[1].effect = 'deny'),
    c => (c.approval.expiresAt = c.effectivePolicy.expiresAt = iso(T0 + 60 * 60_000)),
    c => (c.approval.expiresAt = c.effectivePolicy.expiresAt = iso(T0 + 91 * 60_000)),
    c => (c.exclusiveWindowEndsAt = iso(T0 + 60 * 60_000)),
    c => (c.sourceVersionId = null),
  ]) {
    const cloudflare = cloudflareReadback();
    change(cloudflare);
    const { world, report } = await drive(
      {},
      { [OPERATOR_META]: JSON.stringify(operatorMeta({ cloudflare })) }
    );
    assert.deepEqual(report.problems, ['operator_cloudflare_unproved']);
    assert.deepEqual(world.calls, []);
  }
});

test('only an exact-run approval from an eligible independent human reaches OIDC', async () => {
  const allow = approval();
  const env = allow.environments[0];
  const cases = [
    [[]],
    [[allow, allow]],
    [[{ ...allow, state: 'pending' }]],
    [[{ ...allow, state: 'rejected' }]],
    [[{ ...allow, user: { id: Number(OIDC_CLAIMS.actor_id), type: 'User' } }]],
    [[{ ...allow, user: { id: 43, type: 'User' } }]],
    [[{ ...allow, user: { id: 42, type: 'Bot' } }]],
    [[{ ...allow, environments: [{ ...env, id: env.id + 1 }] }]],
    [[{ ...allow, environments: [{ ...env, name: 'production' }] }]],
    [[{ ...allow, environments: [env, env] }]],
    [null],
    [new Response(null, { status: 403 }), 'environment_approval_unreadable', 'http_403'],
    [new Response(null, { status: 404 }), 'environment_approval_unreadable', 'http_404'],
    [new Response('{'), 'environment_approval_unreadable', 'body'],
    [new Error('synthetic transport'), 'environment_approval_unreadable', 'transport'],
  ];
  for (const [body, reason = 'environment_approval_unproved', cause] of cases) {
    const world = makeWorld();
    const requests = [];
    const gh = github({
      token: 'synthetic-job-token',
      async fetchImpl(url, init) {
        requests.push(new URL(url).pathname);
        assert.equal(init.redirect, 'manual');
        assert.equal(init.headers.authorization, 'Bearer synthetic-job-token');
        if (body instanceof Error) throw body;
        return body instanceof Response ? body : Response.json(body);
      },
    });
    const report = await run({ ...ioOf(world), gh });
    assert.deepEqual(requests, [APPROVAL_PATH]);
    assert.equal(report.stopReason, reason);
    assert.deepEqual(report.stopDetail, cause ? { cause } : undefined);
    assert.deepEqual(world.calls, [], 'no OIDC, Cloudflare or process call');
  }
});

test('Cloudflare must verify the exact active token and source deployment before any deploy', async () => {
  for (const tokenVerify of [
    { status: 'disabled' },
    { id: 'a'.repeat(32) },
    { expires_on: undefined },
    { expires_on: iso(T0 + 89 * 60_000) },
  ]) {
    const { world, report } = await drive({ tokenVerify });
    assert.equal(report.stopReason, 'cloudflare_token_unproved');
    assert.deepEqual(wranglerVerbs(world), []);
    assert.equal(report.driverRevoke.revoked, true);
  }
  for (const versions of [
    [{ version_id: randomUUID(), percentage: 100 }],
    [
      { version_id: SOURCE_VERSION, percentage: 50 },
      { version_id: randomUUID(), percentage: 50 },
    ],
    [],
  ]) {
    const { world, report } = await drive({
      setup: scripts => (scripts.get('notifications').versions = versions),
    });
    assert.equal(report.stopReason, 'source_version_unproved');
    assert.deepEqual(wranglerVerbs(world), []);
    assert.equal(report.driverRevoke.revoked, true);
  }
});
test('an active rollout at start stops before deploy; one before arming deletes the unarmed copier', async () => {
  const atStart = await drive({ activeRuns: w => (w === 'deploy-production.yml' ? 1 : 0) });
  assert.equal(atStart.report.stopReason, 'rollout_active');
  assert.deepEqual(atStart.report.activeRollouts, ['deploy-production.yml']);
  assert.deepEqual(wranglerVerbs(atStart.world), []);

  let checks = 0;
  const beforeArm = await drive({
    activeRuns: w => (w === ROLLOUT_WORKFLOWS[0] && ++checks > 1 ? 1 : 0),
  });
  assert.equal(beforeArm.report.stopReason, 'rollout_active_before_arm');
  assert.deepEqual(
    beforeArm.report.gates.map(g => [g.gate, g.ok]),
    [
      ['table', true],
      ['source-preflight', true],
      ['preflight', true],
    ]
  );
  assert.deepEqual(wranglerVerbs(beforeArm.world), ['deploy', 'delete']);
  assertNeverArmed(beforeArm.world);
  assert.equal(beforeArm.report.cleanup.gate.ok, true);
});

test('an existing copier script is never deployed over or deleted', async () => {
  const { world, report } = await drive({ copierPreexists: true });
  assert.equal(report.stopReason, 'copier_exists');
  assert.deepEqual(wranglerVerbs(world), []);
  assert.equal(report.cleanup.note, 'not_created');
});

test('no readiness tick before the arm deadline: never armed, closed copier deleted', async () => {
  const { world, report } = await drive({ propagationMs: 30 * 60_000 });
  assert.equal(report.stopReason, 'held_no_readiness_tick');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.equal(report.cleanup.beforeNotBefore, true);
});

test('the copier never deploys when the Store read is denied', async () => {
  const { world, report } = await drive({ cfFail: { storeSecrets: 'cloudflare_unauthorized' } });
  assert.equal(report.stopReason, 'cloudflare_unauthorized');
  assert.equal(report.phases.at(-1).name, 'verify_source');
  assert.deepEqual(wranglerVerbs(world), []);
  assertNeverArmed(world);
});

test('the copier never deploys with wrong live bindings or an ineligible Store entry', async () => {
  for (const [opts, code] of [
    [{ onSourceVersion: (_n, bindings) => bindings.slice(1) }, 'source_live_bindings_differ'],
    [{ onStoreSecrets: () => [] }, 'store_secret_EXPO_ACCESS_TOKEN'],
    [
      { onStoreSecrets: (_n, items) => items.map(item => ({ ...item, status: 'inactive' })) },
      'store_secret_EXPO_ACCESS_TOKEN',
    ],
    [
      { onStoreSecrets: (_n, items) => items.map(item => ({ ...item, scopes: ['ai-gateway'] })) },
      'store_secret_EXPO_ACCESS_TOKEN',
    ],
    [{ onStoreSecrets: (_n, items) => [...items, ...items] }, 'store_secret_EXPO_ACCESS_TOKEN'],
  ]) {
    const { world, report } = await drive(opts);
    assert.equal(report.stopReason, 'source_preflight_failed');
    assert.deepEqual(report.gates.at(-1).failures, [code]);
    assert.deepEqual(wranglerVerbs(world), []);
    assert.equal(report.driverRevoke.revoked, true);
  }
});

test('an active Store entry replaced after deploy never reaches arm', async () => {
  const { world, report } = await drive({
    onStoreSecrets: (n, items) => (n === 2 ? items.map(item => ({ ...item, id: ns() })) : items),
  });
  assert.equal(report.stopReason, 'source_or_store_changed_before_arm');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
});

test('deployment drift before arming stops without arming; drift lists rollout runs', async () => {
  const { world, report } = await drive({
    onSnapshot: (w, n) => {
      if (n === 2)
        w.scripts.get('notifications').versions = [{ version_id: randomUUID(), percentage: 100 }];
    },
  });
  assert.equal(report.stopReason, 'drift_before_arm');
  assert.deepEqual(report.drift, ['notifications']);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.deepEqual(report.cleanup.drift, ['notifications']);
  assert.equal(report.cleanup.gate.ok, false);
  assert.deepEqual(
    report.cleanup.rolloutRuns.map(r => r.workflow),
    [...ROLLOUT_WORKFLOWS]
  );
  const listed = world.calls.filter(c => c[1] === 'runsCreated');
  assert.equal(listed.length, ROLLOUT_WORKFLOWS.length);
  for (const [, , , from, to] of listed) {
    assert.ok(Date.parse(from) <= T0 + 1_000 && Date.parse(to) >= Date.parse(from));
  }
  assert.ok(callIndex(world, 'cf', 'deleteScript') < callIndex(world, 'gh', 'runsCreated'));
  assert.equal(exitCode(report), 1);
});

test('an unrelated Worker may deploy without holding the copier or failing cleanup', async () => {
  const { report, world } = await drive({
    onSnapshot(w, n) {
      if (n === 2 || n === 3)
        w.scripts.get('other-a').versions = [{ version_id: randomUUID(), percentage: 100 }];
    },
    onDeploymentVersions(_world, name) {
      assert.ok(!name.startsWith('other-'), 'no unrelated deployment read');
    },
  });
  assert.equal(exitCode(report), 0);
  assert.deepEqual(report.cleanup.drift, []);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
});

test('every unarmed preflight refusal stops before `secret put` and deletes the copier', async t => {
  const meta = mutate => {
    const m = operatorMeta();
    mutate(m);
    return { [OPERATOR_META]: JSON.stringify(m) };
  };
  const cases = [
    [
      'sync covers a target',
      {},
      meta(m =>
        m.infisical.syncs.push({ environment: 'production', path: '/workloads/notifications' })
      ),
      f => f.includes('infisical_sync_covers_target'),
    ],
    [
      'import covers a target',
      {},
      meta(m =>
        m.infisical.imports.push({
          environment: 'production',
          importPath: '/workloads/notifications',
        })
      ),
      f => f.includes('infisical_import_covers_target'),
    ],
    [
      'reader outside the allowed list',
      {},
      meta(m =>
        m.infisical.readers.push({
          principal: 'synthetic-unlisted-reader',
          environment: 'production',
          paths: ['/workloads/notifications'],
        })
      ),
      f => f.includes('infisical_reader_not_allowed'),
    ],
    [
      'target already present',
      {},
      meta(m => m.infisical.names['/workloads/notifications'].push(BATCH.rows[0].secretKey)),
      f => f.some(x => x.startsWith('target_present_or_unread_')),
    ],
    [
      'source serving version bindings differ while its settings look right',
      { onSourceVersion: (n, bindings) => (n === 2 ? bindings.slice(1) : bindings) },
      {},
      f => f.some(x => x.startsWith('source_')),
    ],
    [
      'copier traces turned on',
      {
        settingsPatch: {
          observability: {
            ...copierSettingsResult().observability,
            traces: { ...copierSettingsResult().observability.traces, enabled: true },
          },
        },
      },
      {},
      f => f.includes('copier_setting_observability'),
    ],
  ];
  for (const [name, o, env, expected] of cases) {
    await t.test(name, async () => {
      const { world, report, text } = await drive(o, env);
      assert.equal(report.stopReason, 'preflight_gate_failed');
      const failures = report.gates.find(g => g.gate === 'preflight').failures;
      assert.ok(expected(failures), JSON.stringify(failures));
      assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
      assertNeverArmed(world);
      assert.equal(world.infisical.logins, 1);
      assert.equal(report.driverRevoke.revoked, true);
      assert.equal(report.cleanup.beforeNotBefore, true);
      assert.equal(report.cleanup.scriptStatus, 404);
      assert.ok(!text.includes('synthetic-unlisted-reader'));
      assert.equal(exitCode(report), 1);
    });
  }
});

test('a preflight refusal never arms, even when the cleanup delete is refused', async () => {
  const meta = operatorMeta();
  meta.infisical.syncs = [{ environment: 'production', path: '/workloads/notifications' }];
  const { world, report } = await drive(
    { cfFail: { deleteScript: 'cloudflare_api_error' } },
    { [OPERATOR_META]: JSON.stringify(meta) }
  );
  assert.equal(report.stopReason, 'preflight_gate_failed');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.equal(report.cleanup.attempted, true);
  assert.equal(report.cleanup.deleted, false);
  assert.deepEqual(report.cleanup.errors, ['delete:cloudflare_api_error']);
  assert.equal(report.cleanup.scriptStatus, 200);
  assert.equal(report.armWrite, undefined);
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(exitCode(report), 1);
});

test('a passing preflight that reaches the final guard at the arm deadline never arms', async () => {
  const { world, report } = await drive({
    onSnapshot: (w, n) => {
      if (n === 2) w.clock.t = T0 + 18 * 60_000;
    },
  });
  assert.equal(report.gates.find(g => g.gate === 'preflight').ok, true);
  assert.equal(report.stopReason, 'held_arm_deadline');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.equal(report.cleanup.scriptStatus, 404);
});

test('a copier version that changed after the preflight is never armed or deleted', async () => {
  const { world, report } = await drive({
    onSnapshot: (w, n) => {
      if (n === 2) w.replaceCopierVersion();
    },
  });
  assert.equal(report.stopReason, 'copier_changed_before_arm');
  assertNeverArmed(world);
  assert.ok(!wranglerVerbs(world).includes('delete'));
  assert.equal(report.cleanup.note, 'unattributable_versions');
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted']);
});
test('a put that fails after landing is unproved: the attributed armed copier is deleted, never retried', async () => {
  const { world, report } = await drive({ put: { code: -1, lands: true } });
  assert.equal(report.stopReason, 'secret_put_unproved');
  assert.equal(report.armWrite, 'unproved');
  assert.ok(report.armedVersion);
  assert.deepEqual(world.secretInputs, world.infisical.issued);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.deepEqual(report.unresolved, ['secret_put_unproved']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(world.readLog.length, 0);
  assert.equal(exitCode(report), 1);
});

test('a put that fails without landing is still unproved; only the unarmed copier is deleted', async () => {
  const { world, report } = await drive({ put: { code: -1, lands: false } });
  assert.equal(report.stopReason, 'secret_put_unproved');
  assert.equal(report.armedVersion, undefined);
  assert.equal(report.gates.at(-1).gate, 'preflight-armed');
  assert.equal(report.gates.at(-1).ok, false);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.deepEqual(report.unresolved, ['secret_put_unproved']);
});

test('a landed put whose armed readback fails is still deleted by cleanup when it carries the run pins', async () => {
  const { world, report } = await drive({
    put: { extra: [{ name: 'EXTRA', type: 'plain_text', text: 'x' }] },
  });
  assert.equal(report.stopReason, 'arm_readback_refused');
  assert.ok(report.gates.at(-1).failures.includes('armed_bindings_not_writer_only'));
  assert.equal(report.armWrite, 'unproved');
  assert.equal(report.armedVersion, undefined, 'never counted as armed');
  assert.equal(report.preflightPins, undefined, 'never pins the post-run gate');
  assert.ok(report.cleanupAttributedVersion);
  assert.deepEqual(world.secretInputs, world.infisical.issued);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.equal(report.cleanup.gate.ok, true);
  assert.deepEqual(report.unresolved, ['secret_put_unproved']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(world.readLog.length, 0);
  assert.equal(world.infisical.creates, 0);
  assert.equal(exitCode(report), 1);
});

test('a post-put version without exactly this run pins is never deleted', async () => {
  const { world, report } = await drive({
    put: { extra: [{ name: 'M65_RUN_ID', type: 'plain_text', text: 'm65-gh-someone-else-1' }] },
  });
  assert.equal(report.stopReason, 'arm_readback_refused');
  assert.equal(report.armedVersion, undefined);
  assert.equal(report.cleanupAttributedVersion, undefined);
  assert.ok(!wranglerVerbs(world).includes('delete'));
  assert.equal(report.cleanup.note, 'unattributable_versions');
  assert.deepEqual(report.unresolved, ['secret_put_unproved', 'copier_not_proved_deleted']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(world.readLog.length, 0);
});

test('a failed deploy that landed is attributed by run pins and deleted; never armed', async () => {
  const { world, report } = await drive({ deploy: { code: 1, lands: true } });
  assert.equal(report.stopReason, 'wrangler_deploy_failed');
  assert.deepEqual(report.errorCodes, ['[code: 10021]']);
  assert.equal(report.deployWrite, 'unproved');
  assert.ok(report.unarmedVersion);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.equal(report.unresolved, undefined);
});

test('a failed deploy that did not land leaves nothing to delete', async () => {
  const { world, report } = await drive({ deploy: { code: 1, lands: false } });
  assert.equal(report.stopReason, 'wrangler_deploy_failed');
  assert.deepEqual(wranglerVerbs(world), ['deploy']);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.equal(report.cleanup.gate.ok, true);
});

test('a deployed version without the pins of this run is never recorded or deleted', async () => {
  const { world, report } = await drive({
    deploy: {
      pins: {
        M65_RUN_ID: 'm65-gh-someone-else-1',
        M65_NOT_BEFORE: iso(T0 + 24 * 60_000),
        M65_NOT_AFTER: iso(T0 + 39 * 60_000),
        M65_INFISICAL_IDENTITY_ID: IDENTITY_ID,
        M65_TOKEN_EXPIRES_AT: String(T0 + 45 * 60_000),
      },
    },
  });
  assert.equal(report.stopReason, 'copier_deployment_unattributable');
  assert.equal(report.unarmedVersion, undefined);
  assert.deepEqual(wranglerVerbs(world), ['deploy']);
  assert.equal(report.cleanup.note, 'unattributable_versions');
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted']);
});

test('no armed readiness receipt before not-before: deleted before the window, nothing read', async () => {
  const { world, report } = await drive({ ticksStopAfterArm: true });
  assert.equal(report.stopReason, 'held_no_armed_readiness');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(report.cleanup.beforeNotBefore, true);
  assert.equal(world.readLog.length, 0);
  assert.equal(exitCode(report), 1);
});

test('a missing final receipt is unobserved, not complete; the copier is still deleted', async () => {
  const { world, report } = await drive({ ticksStopAtWindow: true });
  assert.equal(report.stopReason, 'result_unobserved');
  assert.equal(report.finalReceipt, undefined);
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(report.cleanup.beforeNotBefore, false);
  assert.ok(Date.parse(report.cleanup.at) >= Date.parse(report.notAfter));
  assert.equal(exitCode(report), 1);
});

test('a copier version this run did not record is left in place and reported', async () => {
  const world = makeWorld({ propagationMs: 30 * 60_000 });
  const startTail = world.startTail;
  world.startTail = clock => {
    world.replaceCopierVersion();
    return startTail(clock);
  };
  const report = await run(ioOf(world));
  assert.equal(report.stopReason, 'held_no_readiness_tick');
  assert.equal(report.cleanup.note, 'unattributable_versions');
  assert.equal(report.cleanup.scriptStatus, 200);
  assert.ok(!wranglerVerbs(world).includes('delete'));
  assert.equal(exitCode(report), 1);
});

test('a refused cleanup delete is reported and fails the run; it is never forced or retried', async () => {
  const { world, report } = await drive({ cfFail: { deleteScript: 'cloudflare_api_error' } });
  assert.equal(report.status, 'cloudflare_complete');
  assert.equal(report.cleanup.attempted, true);
  assert.equal(report.cleanup.deleted, false);
  assert.deepEqual(report.cleanup.errors, ['delete:cloudflare_api_error']);
  assert.equal(report.cleanup.scriptStatus, 200);
  assert.equal(report.cleanup.gate.ok, false);
  assert.equal(world.calls.filter(c => c[1] === 'deleteScript').length, 1);
  // The token was already revoked, but copier deletion is still not established.
  assert.equal(report.cleanup.beforeNotBefore, false);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted']);
  assert.equal(exitCode(report), 1);
});

test('a concurrent tick cannot end the wait while the winning tick is still creating', async () => {
  const entered = Promise.withResolvers();
  const continueCreate = Promise.withResolvers();
  const world = makeWorld({
    infisical: {
      async onCreate() {
        entered.resolve();
        await continueCreate.promise;
      },
    },
  });
  const startTail = world.startTail;
  let winner;
  let sawPending = false;
  world.startTail = clock => {
    const tail = startTail(clock);
    return {
      stop: tail.stop,
      async next(deadline) {
        if (winner) {
          assert.equal(callIndex(world, 'provider', '/api/v1/auth/token/revoke'), -1);
          assert.equal(callIndex(world, 'cf', 'deleteScript'), -1);
          continueCreate.resolve();
          return winner;
        }
        const tick = tail.next(deadline);
        const result = await Promise.race([
          tick.then(event => ({ event })),
          entered.promise.then(() => ({ creating: true })),
        ]);
        if (!result.creating) return result.event;
        winner = tick;
        const noisy = await tail.next(deadline);
        const [pending] = receiptsOf(noisy, world.pins.M65_RUN_ID, BATCH).receipts;
        assert.deepEqual([pending.gate, pending.prior], ['already_consumed', null]);
        sawPending = true;
        return noisy;
      },
    };
  };
  try {
    const report = await run(ioOf(world));
    assert.equal(sawPending, true);
    assert.equal(report.finalReceipt?.gate, 'consumed_now');
    assert.equal(report.rowResults?.[0]?.echo, 'equal');
    assert.equal(exitCode(report), 0);
  } finally {
    continueCreate.resolve();
    await winner;
  }
});

test('the complete receipt seen only as a later idle marker is not accepted as proof', async () => {
  const world = makeWorld();
  const startTail = world.startTail;
  let dropped = false;
  let sawPrior = false;
  world.startTail = clock => {
    const tail = startTail(clock);
    return {
      stop: tail.stop,
      async next(deadline) {
        const event = await tail.next(deadline);
        const line = event?.logs[0].message[0];
        const receipt = line && JSON.parse(line);
        if (receipt?.prior === 'complete') sawPrior = true;
        if (!dropped && receipt?.gate === 'consumed_now') {
          dropped = true;
          return this.next(deadline);
        }
        return event;
      },
    };
  };
  const report = await run(ioOf(world));
  assert.equal(sawPrior, true);
  assert.equal(report.stopReason, 'result_unobserved');
  assert.equal(report.finalReceipt, undefined);
  assert.equal(report.cleanup.scriptStatus, 404);
  assert.equal(exitCode(report), 1);
});

test('a stop signal ends the readiness wait, refuses arming, and cleans up before the tail stops', async () => {
  const world = makeWorld();
  const controller = new AbortController();
  world.startTail = () => ({
    next() {
      controller.abort();
      return new Promise(() => {});
    },
    async stop() {
      world.calls.push(['tail', 'stop']);
      return 'killed';
    },
  });
  const report = await run(ioOf(world, { signal: controller.signal }));
  assert.equal(report.stopReason, 'stopped_by_signal');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'delete']);
  assertNeverArmed(world);
  assert.ok(callIndex(world, 'cf', 'deleteScript') < callIndex(world, 'tail', 'stop'));
  assert.equal(report.tail.stop, 'killed');
  // After the signal: one read and one delete, no status read, so deletion is left unproved.
  assert.deepEqual([report.cleanup.deleted, report.cleanup.scriptStatus], [true, null]);
  assert.equal(report.cleanup.aborted, true);
  assert.deepEqual([report.cleanup.drift, report.cleanup.gateNamespacePresent], [null, undefined]);
  const afterDelete = world.calls.slice(callIndex(world, 'cf', 'deleteScript') + 1);
  assert.ok(!afterDelete.some(c => c[1] === 'snapshot' || c[1] === 'runsCreated'));
  assert.equal(report.cleanup.gate.ok, false, 'an aborted cleanup never passes the gate');
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted', 'stopped_by_signal']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(report.driverRevoke.revoked, true);
  assert.ok(
    callIndex(world, 'provider', '/api/v1/auth/token/revoke') <
      callIndex(world, 'cf', 'deleteScript')
  );
  assert.equal(exitCode(report), 1);
});

/** Wraps a fake Cloudflare client to record each call and its per-call timeout, in order. */
function traced(cf, log) {
  return Object.fromEntries(
    Object.entries(cf).map(([k, f]) => [
      k,
      (...a) => {
        const o = a.find(x => x !== null && typeof x === 'object' && 'timeoutMs' in x);
        log.push([k, o?.timeoutMs]);
        return f(...a);
      },
    ])
  );
}

test('a stop during secret put reads the put result once with the short timeout, then deletes', async () => {
  const controller = new AbortController();
  const log = [];
  const world = makeWorld({
    onPut: () => {
      controller.abort();
      log.push(['put']);
    },
  });
  world.cf = traced(world.cf, log);
  const report = await run(ioOf(world, { signal: controller.signal }));
  assert.equal(report.stopReason, 'stopped_by_signal');
  assert.equal(report.armWrite, 'proved');
  assert.ok(report.armedVersion, 'the landed put is attributed');
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  const q = TIMING.abortCallTimeoutMs;
  assert.deepEqual(log.slice(log.findIndex(e => e[0] === 'put') + 1), [
    ['deploymentVersions', q],
    ['version', q],
    ['moduleHashes', q],
    ['deploymentVersions', q],
    ['deleteScript', q],
  ]);
  assert.equal(world.readLog.length, 0);
  assert.deepEqual(report.unresolved, ['copier_not_proved_deleted', 'stopped_by_signal']);
  assert.equal(report.operatorAction, 'read_back_copier_then_reconcile');
  assert.equal(report.driverRevoke.revoked, true);
});

test('a stop signal before the first phase admits nothing', async () => {
  const world = makeWorld();
  const controller = new AbortController();
  controller.abort();
  const report = await run(ioOf(world, { signal: controller.signal }));
  assert.equal(report.stopReason, 'stopped_by_signal');
  assert.deepEqual(world.calls, []);
  assert.deepEqual(world.oidcCalls, []);
  assert.deepEqual(world.infisical.calls, []);
  assert.equal(report.operatorAction, undefined);
});

test('an aborted cleanup reads once with the short timeout, never retries, and skips status', async () => {
  const id = randomUUID();
  const q = TIMING.abortCallTimeoutMs;
  const seen = [];
  const io = cf => ({
    cf,
    gh: {},
    clock: { now: () => T0 },
    sleep: async () => seen.push(['sleep']),
  });
  const state = {
    created: true,
    recorded: new Set([id]),
    before: {},
    since: T0,
    aborted: true,
    copier: COPIER,
    source: 'notifications',
  };
  const flaky = await cleanup(
    io({
      async deploymentVersions(_name, opts) {
        seen.push(['read', opts?.timeoutMs]);
        throw new StopError('cloudflare_transport');
      },
      async deleteScript() {
        seen.push(['delete']);
      },
    }),
    { ...state, plan: { notBefore: T0 + 60_000 } }
  );
  assert.deepEqual(seen, [['read', q]], 'one read, no retry sleep, no delete');
  assert.deepEqual(flaky.errors, ['read:cloudflare_transport']);
  seen.length = 0;
  const deleted = await cleanup(
    io({
      async deploymentVersions(_name, opts) {
        seen.push(['read', opts?.timeoutMs]);
        return [{ version_id: id, percentage: 100 }];
      },
      async deleteScript(_name, opts) {
        seen.push(['delete', opts?.timeoutMs]);
      },
      async scriptStatus() {
        seen.push(['status']);
        return 404;
      },
      async doNamespaces() {
        seen.push(['namespaces']);
        return [];
      },
    }),
    { ...state, plan: { notBefore: T0 + 60_000 } }
  );
  assert.deepEqual(seen, [
    ['read', q],
    ['delete', q],
  ]);
  assert.deepEqual([deleted.deleted, deleted.scriptStatus, deleted.gate.ok], [true, null, false]);
  assert.equal(deleted.beforeNotBefore, true);
  // Not created: the timing comes from the plan; an unknown plan counts as before not-before.
  const late = await cleanup(io({}), { created: false, plan: { notBefore: T0 - 1 } });
  const unknown = await cleanup(io({}), { created: false });
  assert.deepEqual(
    [late.note, late.beforeNotBefore, unknown.beforeNotBefore],
    ['not_created', false, true]
  );
});

test('cleanup survives malformed provider data, reports it, and never deletes on a failed read', async () => {
  const calls = [];
  const cf = {
    async deploymentVersions() {
      calls.push('read');
      throw new TypeError('synthetic malformed response');
    },
    async deleteScript() {
      calls.push('delete');
    },
  };
  const result = await cleanup(
    { cf, gh: {}, clock: { now: () => T0 }, sleep: async () => {} },
    {
      created: true,
      recorded: new Set([randomUUID()]),
      before: {},
      plan: { notBefore: T0 + 60_000 },
      since: T0,
      copier: COPIER,
      source: 'notifications',
    }
  );
  assert.deepEqual(calls, ['read']);
  assert.deepEqual(result.errors, ['read:internal']);
  assert.equal(result.attempted, false);
  assert.equal(result.scriptStatus, null);
  assert.equal(result.gate.ok, false);
});

test('a transient cleanup read is read once more; the delete itself is never repeated', async () => {
  const id = randomUUID();
  let reads = 0;
  let present = true;
  const calls = [];
  const cf = {
    async deploymentVersions() {
      if (++reads === 1) throw new StopError('cloudflare_transport');
      return present ? [{ version_id: id, percentage: 100 }] : null;
    },
    async deleteScript() {
      calls.push('delete');
      present = false;
    },
    async scriptStatus() {
      return present ? 200 : 404;
    },
    async doNamespaces() {
      return [];
    },
  };
  const result = await cleanup(
    { cf, gh: {}, clock: { now: () => T0 }, sleep: async () => {} },
    {
      created: true,
      recorded: new Set([id]),
      before: {},
      plan: { notBefore: T0 },
      since: T0,
      copier: COPIER,
      source: 'notifications',
    }
  );
  assert.deepEqual(calls, ['delete']);
  assert.equal(result.deleted, true);
  assert.equal(result.scriptStatus, 404);
  assert.equal(result.errors, undefined);
  assert.equal(result.gate.ok, true);
});

test('tail splitter reads indented events across chunks and skips banners', () => {
  const events = [];
  const split = jsonObjectSplitter(e => events.push(e));
  const a = JSON.stringify({ logs: [{ message: ['{"x": "} {"}'] }], exceptions: [] }, null, 4);
  const b = JSON.stringify({ logs: [], note: 'quote \\" brace }' }, null, 4);
  const text = `Successfully created tail\n${a}\nConnected\n${b}\n`;
  for (let i = 0; i < text.length; i += 7) split(text.slice(i, i + 7));
  assert.equal(events.length, 2);
  assert.deepEqual(events[1].note, 'quote \\" brace }');
});

test('receipts are filtered by run id and exact schema; exceptions are only counted', async () => {
  const gate = fakeGateNamespace();
  const receipt = await runTick({
    env: makeEnv({
      values: syntheticValues(),
      gate,
      notBefore: iso(T0 + 3_600_000),
      notAfter: iso(T0 + 4_000_000),
      armed: false,
    }),
    cron: CRON,
    scheduledTime: T0,
    now: () => T0,
    fetchImpl: async () => new Response(null, { status: 599 }),
    batch: BATCH,
  });
  const line = JSON.stringify(receipt);
  const event = {
    logs: [{ message: [line, 'plain text', JSON.stringify({ ...receipt, extra: 1 })] }],
    exceptions: [{ message: 'synthetic' }],
  };
  const mine = receiptsOf(event, receipt.runId, BATCH);
  assert.equal(mine.receipts.length, 1);
  assert.equal(mine.exceptions, 1);
  assert.equal(receiptsOf(event, 'm65-another-run-0001', BATCH).receipts.length, 0);
});

test('child processes inherit no writer secret, operator readback or GitHub token; no Wrangler log', () => {
  const env = baseEnv();
  const plain = childEnv(env);
  const wrangler = childEnv(env, { cloudflare: true });
  assert.deepEqual(Object.keys(plain).sort(), [
    'CI',
    'HOME',
    'PATH',
    'WRANGLER_SEND_METRICS',
    'WRANGLER_WRITE_LOGS',
    'XDG_CONFIG_HOME',
  ]);
  assert.deepEqual(Object.keys(wrangler).sort(), [
    'CI',
    'CLOUDFLARE_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'HOME',
    'PATH',
    'WRANGLER_SEND_METRICS',
    'WRANGLER_WRITE_LOGS',
    'XDG_CONFIG_HOME',
  ]);
  // M124: every Wrangler child (deploy, secret put, tail) runs with log files off.
  assert.equal(wrangler.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(plain.WRANGLER_WRITE_LOGS, 'false');
  assert.equal(wrangler.CLOUDFLARE_ACCOUNT_ID, BATCH.accountId);
  assert.equal(wrangler.HOME, '/tmp/runner-temp/runtime-copy-isolated-home');
  assert.notEqual(wrangler.HOME, env.HOME);
  assert.ok(wrangler.XDG_CONFIG_HOME.startsWith(wrangler.HOME));
});

test('a refused name table stops before any network call and prints nothing', async () => {
  const { world, report } = await drive({
    nameTable: () => ({
      gate: 'table',
      ok: false,
      failures: ['policy_targets_differ'],
      table: 'x',
    }),
  });
  assert.equal(report.stopReason, 'name_table_refused');
  assert.deepEqual(report.gates, [
    { gate: 'table', ok: false, failures: ['policy_targets_differ'] },
  ]);
  assert.deepEqual(world.calls, []);
  assert.deepEqual(world.printed, []);
});

test('Cloudflare client: denials, absence, versions, pages, module hashes and an empty delete', async () => {
  const seen = [];
  const json = (result, info) =>
    new Response(JSON.stringify({ success: true, result, result_info: info }), { status: 200 });
  const versionId = randomUUID();
  // Raw multipart bytes as the provider sends them: file parts and a part without a filename,
  // with LF, CRLF and non-ASCII bytes. (A FormData built here would normalize a string part's LF
  // to CRLF when serialized, which is the round-2 fixture defect, not provider behaviour.)
  const parts = {
    'worker.mjs': ['file', 'export default {};\n// lf only\n'],
    'core.mjs': ['field', 'export const synthetic = "ü";\nexport const two = 2;\n'],
    'table.mjs': ['file', 'export const mixed = 1;\r\n// crlf then lf\n'],
    metadata: ['field', '{"synthetic":true}'],
  };
  const boundary = 'm84-synthetic-boundary';
  const multipart = Buffer.concat([
    ...Object.entries(parts).map(([name, [kind, text]]) =>
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${name}"${kind === 'file' ? `; filename="${name}"\r\nContent-Type: application/javascript+module` : ''}\r\n\r\n`
        ),
        Buffer.from(text, 'utf8'),
        Buffer.from('\r\n'),
      ])
    ),
    Buffer.from(`--${boundary}--\r\n`),
  ]);
  const sha = text => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
  const fetchImpl = async (url, init) => {
    seen.push(`${init.method} ${url}`);
    const u = new URL(url);
    if (init.method === 'DELETE') {
      assert.equal(u.searchParams.get('force'), 'false');
      return new Response(null, { status: 200 });
    }
    if (u.pathname.endsWith('/missing/deployments')) return new Response('{}', { status: 404 });
    if (u.pathname === `/client/v4/accounts/${BATCH.accountId}/tokens/verify`) {
      return json({ id: CF_TOKEN_ID, status: 'active', expires_on: CF_EXPIRES });
    }
    if (u.pathname.endsWith('/x/deployments')) {
      return json({
        deployments: [
          {
            versions: [
              { version_id: 'v2', percentage: 10 },
              { version_id: 'v1', percentage: 90 },
            ],
          },
        ],
      });
    }
    if (u.pathname.endsWith('/bad/deployments'))
      return json({ deployments: [{ versions: [null] }] });
    if (u.pathname.endsWith(`/x/versions/${versionId}`)) {
      return json({
        id: versionId,
        number: 3,
        resources: { bindings: [{ name: 'A', type: 'plain_text', text: 'a' }] },
      });
    }
    if (u.pathname.endsWith('/durable_objects/namespaces')) {
      const page = Number(u.searchParams.get('page'));
      return json([{ id: `n${page}`, script: page === 2 ? COPIER : 'other', class: 'M65Gate' }], {
        total_pages: 2,
      });
    }
    if (u.pathname.endsWith('/content/v2')) {
      return new Response(multipart, {
        status: 200,
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      });
    }
    if (u.pathname.endsWith('/denied/settings')) return new Response('{}', { status: 403 });
    return new Response('{}', { status: 500 });
  };
  const cf = cloudflare({ token: 'synthetic', accountId: BATCH.accountId, fetchImpl });
  assert.deepEqual(await cf.verifyAccountToken(), {
    id: CF_TOKEN_ID,
    status: 'active',
    expires_on: CF_EXPIRES,
  });
  assert.equal(await cf.deploymentVersions('missing'), null);
  assert.deepEqual(await cf.deploymentVersions('x'), [
    { version_id: 'v1', percentage: 90 },
    { version_id: 'v2', percentage: 10 },
  ]);
  await assert.rejects(cf.deploymentVersions('bad'), e => e.reason === 'cloudflare_unreadable');
  assert.deepEqual(await cf.version('x', versionId), {
    id: versionId,
    bindings: [{ name: 'A', type: 'plain_text', text: 'a' }],
  });
  assert.deepEqual(await cf.doNamespaces(COPIER), [{ id: 'n2', script: COPIER, class: 'M65Gate' }]);
  const hashes = await cf.moduleHashes(COPIER);
  assert.deepEqual(Object.keys(hashes).sort(), ['core.mjs', 'metadata', 'table.mjs', 'worker.mjs']);
  for (const m of ['worker.mjs', 'core.mjs', 'table.mjs']) {
    assert.equal(hashes[m], sha(parts[m][1]), `${m}: digest of the exact uploaded bytes`);
  }
  assert.equal(hashes.metadata, 'unexpected');
  // The tracked modules hash the same way: the module check compares like with like.
  const tracked = moduleHashes();
  const form = new FormData();
  for (const m of Object.keys(tracked)) {
    form.append(m, new File([readFileSync(new URL(`./src/${m}`, import.meta.url))], m));
  }
  const roundTrip = cloudflare({
    token: 'synthetic',
    accountId: BATCH.accountId,
    fetchImpl: async () => new Response(form, { status: 200 }),
  });
  assert.deepEqual(await roundTrip.moduleHashes(COPIER), tracked);
  // Why the fixture is raw bytes: a FormData string part is CRLF-normalized on serialization.
  const normalized = new FormData();
  normalized.append('core.mjs', parts['core.mjs'][1]);
  const echoed = (await new Response(normalized).formData()).get('core.mjs');
  assert.notEqual(sha(echoed), sha(parts['core.mjs'][1]));
  assert.equal(echoed, parts['core.mjs'][1].replaceAll('\n', '\r\n'));
  await assert.rejects(cf.scriptSettings('denied'), e => e.reason === 'cloudflare_unauthorized');
  await cf.deleteScript(COPIER);
  assert.ok(
    seen.includes(
      `DELETE https://api.cloudflare.com/client/v4/accounts/${BATCH.accountId}/workers/scripts/${COPIER}?force=false`
    )
  );
  assert.ok(seen.every(u => !u.includes('synthetic')));
});

test('GitHub client: a missing rollout workflow is unreadable, never zero; run lists are bounded', async () => {
  const seen = [];
  const fetchImpl = async url => {
    const u = new URL(url);
    seen.push(u);
    if (u.pathname.endsWith('/deploy-staging.yml/runs')) return new Response('{}', { status: 404 });
    if (u.searchParams.has('created')) {
      return new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 7,
              status: 'completed',
              conclusion: 'success',
              created_at: '2026-11-27T18:05:00Z',
              updated_at: '2026-11-27T18:09:00Z',
              head_commit: { message: 'not reported' },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
  };
  const gh = github({ token: 'synthetic', fetchImpl });
  await assert.rejects(
    activeRollouts(gh),
    e => e.reason === 'rollout_workflow_unreadable: deploy-staging.yml: http_404'
  );
  assert.deepEqual(await gh.runsCreated('deploy-production.yml', 'A', 'B'), {
    total: 1,
    runs: [
      {
        id: 7,
        status: 'completed',
        conclusion: 'success',
        createdAt: '2026-11-27T18:05:00Z',
        updatedAt: '2026-11-27T18:09:00Z',
      },
    ],
  });
  const listed = seen.at(-1);
  assert.equal(listed.searchParams.get('created'), 'A..B');
  assert.equal(listed.searchParams.get('per_page'), '20');
  assert.equal(await rolloutRunsDuring(gh, T0, T0 + 60_000), 'unreadable');
});

test('rollout guard: every listed workflow exists, and a non-200 answer refuses naming the workflow', async () => {
  for (const workflow of ROLLOUT_WORKFLOWS) {
    assert.ok(
      existsSync(new URL(`../../../.github/workflows/${workflow}`, import.meta.url)),
      `${workflow} is not in .github/workflows`
    );
  }
  const answer = (status, text = JSON.stringify({ total_count: 0, workflow_runs: [] })) =>
    github({
      token: 'synthetic',
      fetchImpl: async url => {
        const path = new URL(url).pathname;
        if (path === APPROVAL_PATH) return Response.json([approval()]);
        return path.endsWith(`/${ROLLOUT_WORKFLOWS[1]}/runs`)
          ? new Response(text, { status })
          : Response.json({ total_count: 0, workflow_runs: [] });
      },
    });
  for (const [gh, detail] of [
    [answer(403), 'http_403'],
    [answer(500), 'http_500'],
    [answer(301), 'http_301'],
    [answer(200, 'not json'), 'body'],
    [answer(200, '{}'), 'body'],
  ]) {
    await assert.rejects(
      gh.activeRuns(ROLLOUT_WORKFLOWS[1]),
      e => e.reason === `rollout_workflow_unreadable: ${ROLLOUT_WORKFLOWS[1]}: ${detail}`
    );
  }
  const offline = github({
    token: 'synthetic',
    fetchImpl: async () => {
      throw new TypeError('synthetic transport failure');
    },
  });
  await assert.rejects(
    offline.activeRuns(ROLLOUT_WORKFLOWS[0]),
    e => e.reason === `rollout_workflow_unreadable: ${ROLLOUT_WORKFLOWS[0]}: transport`
  );

  // In the driver: a 403 for one workflow stops the entry by that name before any Cloudflare call.
  const world = makeWorld();
  const report = await run({ ...ioOf(world), gh: answer(403), log: () => {} });
  const expected = `rollout_workflow_unreadable: ${ROLLOUT_WORKFLOWS[1]}: http_403`;
  assert.equal(report.stopReason, expected);
  assert.equal(world.calls.filter(c => c[0] === 'cf' || c[0] === 'wrangler').length, 0);
  assert.equal(report.cleanup.note, 'not_created');
});

test('a child that ignores its stop signal is killed within the bound', async () => {
  const stubborn =
    "process.on('SIGINT',()=>{});process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.stdout.write('ready')";
  const child = spawn(process.execPath, ['-e', stubborn], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(r => child.stdout.once('data', r));
  assert.equal(await stopChild(child, 300), 'killed');
  const started = Date.now();
  const timedOut = await runChild(process.execPath, ['-e', stubborn], {
    env: { PATH: process.env.PATH },
    timeoutMs: 300,
    graceMs: 300,
  });
  assert.equal(timedOut.code, -1);
  assert.equal(timedOut.stopped, 'timeout');
  // SIGTERM may land before the child installs its handler; either way the result is bounded.
  assert.ok(['exited', 'killed'].includes(timedOut.exit));
  assert.ok(Date.now() - started < 5_000);
  // A stop signal cuts the grace to about one second, whatever grace the caller asked for.
  const controller = new AbortController();
  const pending = runChild(process.execPath, ['-e', stubborn], {
    env: { PATH: process.env.PATH },
    timeoutMs: 60_000,
    graceMs: 30_000,
    signal: controller.signal,
  });
  await new Promise(r => setTimeout(r, 300));
  const abortedAt = Date.now();
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.stopped, 'signal');
  assert.ok(Date.now() - abortedAt < 3_000, 'about one second per stage, not 30 s');
  const missing = await runChild('/nonexistent/m84-synthetic-binary', [], { timeoutMs: 1_000 });
  assert.equal(missing.code, -1);
  const ok = await runChild(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
    env: { PATH: process.env.PATH },
    stdin: 'echo',
    timeoutMs: 5_000,
  });
  assert.deepEqual(ok, { code: 0, output: 'echo' });
});

test('workflow: one guarded copy job with credentials only in the driver', () => {
  const { load } = createRequire(import.meta.url)('js-yaml');
  const text = readFileSync(
    new URL('../../../.github/workflows/runtime-copy.yml', import.meta.url),
    'utf8'
  );
  const wf = load(text);
  assert.deepEqual(Object.keys(wf.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(wf.on.workflow_dispatch.inputs), ['expected_commit', 'worker']);
  assert.deepEqual(wf.on.workflow_dispatch.inputs.worker, {
    description: 'Exact reviewed Worker in the row table, one name only',
    required: true,
    type: 'string',
  });
  assert.deepEqual(wf.permissions, {});
  // M124: Wrangler writes no log file anywhere in the workflow.
  assert.deepEqual(wf.env, { WRANGLER_WRITE_LOGS: 'false', WRANGLER_SEND_METRICS: 'false' });
  // The lock belongs to the protected copy job, never to the whole workflow.
  assert.equal(wf.concurrency, undefined);
  assert.deepEqual(Object.keys(wf.jobs), ['plan', 'copy']);
  const guardIf =
    "github.repository == 'Kilo-Org/cloud' && github.repository_id == '1145038391' && github.ref == 'refs/heads/main' && github.event_name == 'workflow_dispatch' && github.actor_id == '4062236' && github.run_attempt == '1'";

  const plan = wf.jobs.plan;
  assert.equal(plan.if, guardIf);
  assert.equal(plan.environment, undefined);
  assert.deepEqual(plan.permissions, { contents: 'read' });
  assert.ok(!JSON.stringify(plan).includes('secrets.'));
  assert.deepEqual(plan.outputs, {
    worker: '${{ steps.plan.outputs.worker }}',
    lock: '${{ steps.plan.outputs.lock }}',
  });
  const planStep = plan.steps.at(-1);
  assert.equal(planStep.id, 'plan');
  assert.equal(planStep.run, 'node scripts/secrets-migration/runtime-copy-run.mjs --plan');
  assert.deepEqual(Object.keys(planStep.env), ['EXPECTED_COMMIT', 'COPY_WORKER']);
  assert.equal(planStep.env.COPY_WORKER, '${{ inputs.worker }}');

  const job = wf.jobs.copy;
  assert.equal(job.needs, 'plan');
  assert.equal(job.if, guardIf);
  assert.equal(job.strategy, undefined);
  assert.deepEqual(job.concurrency, {
    group: '${{ needs.plan.outputs.lock }}',
    'cancel-in-progress': false,
    queue: 'max',
  });
  assert.equal(job.environment, 'runtime-copy-${{ needs.plan.outputs.worker }}');
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(job.permissions, { contents: 'read', actions: 'read', 'id-token': 'write' });
  for (const step of job.steps) {
    if (step.uses) assert.match(step.uses, /^[\w./-]+@[0-9a-f]{40}$/);
    if (step.run) assert.ok(!step.run.includes('${{'), `${step.name} interpolates into run`);
  }
  const checkout = job.steps.find(s => String(s.uses).startsWith('actions/checkout@'));
  assert.equal(checkout.with['persist-credentials'], false);
  // The install restores setup-node's pnpm cache first (scripts/typecheck-ci.test.mjs rule).
  const install = job.steps.findIndex(s => /\bpnpm\b.*\binstall\b/.test(s.run ?? ''));
  const warm = job.steps.findIndex(
    s => String(s.uses).startsWith('actions/setup-node@') && s.with?.cache === 'pnpm'
  );
  assert.ok(warm >= 0 && warm < install, 'pnpm cache restored before the install');
  assert.equal(
    job.steps[install].run,
    "pnpm install --frozen-lockfile --ignore-scripts --filter '{.}'",
    'no install lifecycle scripts in the copy job'
  );

  const driver = job.steps.at(-1);
  assert.deepEqual(driver, {
    name: 'Run the copier',
    env: {
      EXPECTED_COMMIT: '${{ inputs.expected_commit }}',
      GITHUB_TOKEN: '${{ github.token }}',
      COPY_WORKER: '${{ needs.plan.outputs.worker }}',
      CLOUDFLARE_API_TOKEN: '${{ secrets.RUNTIME_COPY_CLOUDFLARE_API_TOKEN }}',
      M65_INFISICAL_IDENTITY_ID: '${{ secrets.RUNTIME_COPY_OIDC_IDENTITY_ID }}',
      M65_OPERATOR_PREFLIGHT: '${{ secrets.RUNTIME_COPY_OPERATOR_PREFLIGHT }}',
    },
    run: 'node scripts/secrets-migration/runtime-copy-run.mjs',
  });
  assert.equal(job['timeout-minutes'], 80);
  assert.deepEqual(
    job.steps.filter(s => JSON.stringify(s).includes('secrets.')),
    [driver]
  );
  assert.ok(!/DEPLOY_TOKEN_SOURCE|sts-deploy-token|INFISICAL_CLIENT_/.test(JSON.stringify(job)));
  assert.ok(!/deploy-workers-|deploy-production/.test(JSON.stringify(job.concurrency)));
  assert.ok(!text.includes('upload-artifact'));
});

test('the workflow delegates environment readback to the operator, not the job token', async () => {
  const text = readFileSync(
    new URL('../../../.github/workflows/runtime-copy.yml', import.meta.url),
    'utf8'
  );
  const driver = readFileSync(new URL('../runtime-copy-run.mjs', import.meta.url), 'utf8');
  for (const source of [text, driver]) {
    assert.ok(!/\/environments\b/.test(source), 'no environments API path');
    assert.ok(!source.includes('deployment-branch-policies'));
  }
  // Only the copy driver holds the GitHub job token, for approval evidence and rollout checks.
  const { load } = createRequire(import.meta.url)('js-yaml');
  const wf = load(text);
  assert.ok(!JSON.stringify(wf.jobs.plan).includes('github.token'));
  assert.deepEqual(
    wf.jobs.copy.steps.filter(s => JSON.stringify(s).includes('github.token')).map(s => s.name),
    ['Run the copier']
  );

  // The real adapter reads only review history and workflow runs. The plan is offline.
  const seen = [];
  const recordingFetch = async url => {
    seen.push(new URL(url).pathname);
    if (seen.at(-1) === APPROVAL_PATH) return Response.json([approval()]);
    return new Response(JSON.stringify({ total_count: 0, workflow_runs: [] }), { status: 200 });
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = recordingFetch;
  try {
    const plan = planDispatch({ env: baseEnv(), headSha: SHA, table: FIXTURE });
    assert.equal(plan.ok, true, JSON.stringify(plan.failures));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(seen, [], 'the plan makes no request');

  const gh = github({ token: 'synthetic-github-token', fetchImpl: recordingFetch });
  assert.deepEqual(Object.keys(gh).sort(), ['activeRuns', 'reviewHistory', 'runsCreated']);
  const world = makeWorld();
  const report = await run({ ...ioOf(world), gh, log: () => {} });
  assert.equal(report.status, 'cloudflare_complete', JSON.stringify(report.gates));
  assert.deepEqual(
    await rolloutRunsDuring(gh, T0, T0 + 60_000),
    ROLLOUT_WORKFLOWS.map(workflow => ({ workflow, total: 0, runs: [] }))
  );
  assert.equal(seen[0], APPROVAL_PATH);
  for (const path of seen) {
    assert.ok(!/\/environments\b|deployment-branch-policies/.test(path), path);
    if (path === APPROVAL_PATH) continue;
    assert.match(path, /^\/repos\/Kilo-Org\/cloud\/actions\/workflows\/[\w.-]+\.yml\/runs$/);
  }
});

test('plan job: admits one selected Worker and refuses dispatch drift offline', async t => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('the plan makes no network call');
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  // The plan job holds no token.
  const env = baseEnv();
  delete env.GITHUB_TOKEN;
  assert.deepEqual(planDispatch({ env, headSha: SHA, table: FIXTURE }), {
    gate: 'plan',
    ok: true,
    failures: [],
    worker: 'notifications',
    lock: 'runtime-copy-notifications',
  });
  // A table that carries several Workers admits the one selected key: the dispatch names a Worker,
  // not a one-Worker table.
  const multiple = tableOf([...TABLE.rows, ...FIXTURE.rows]);
  assert.deepEqual(multiple.problems, []);
  assert.deepEqual(planDispatch({ env, headSha: SHA, table: multiple }), {
    gate: 'plan',
    ok: true,
    failures: [],
    worker: 'notifications',
    lock: 'runtime-copy-notifications',
  });
  const offline = planDispatch({
    env: { ...env, GITHUB_REF: 'refs/heads/feature' },
    headSha: SHA,
    table: FIXTURE,
  });
  assert.deepEqual([offline.ok, offline.failures, offline.worker], [false, ['ref'], null]);
  // A dispatch without the input emits no worker and no lock.
  const noWorker = { ...env };
  delete noWorker.COPY_WORKER;
  assert.deepEqual(planDispatch({ env: noWorker, headSha: SHA, table: FIXTURE }), {
    gate: 'plan',
    ok: false,
    failures: ['worker'],
    worker: null,
    lock: null,
  });
  const commit = planDispatch({
    env: { ...env, EXPECTED_COMMIT: 'd'.repeat(40) },
    headSha: SHA,
    table: FIXTURE,
  });
  assert.deepEqual([commit.ok, commit.failures, commit.worker], [false, ['expected_commit'], null]);
});

test('operator writer policy refuses mismatched or non-scalar claims before requesting a JWT', async () => {
  for (const [mutate, problem] of [
    [w => (w.oidc.claims.workflow_sha = 'd'.repeat(40)), 'writer_identity_not_bound'],
    [w => (w.oidc.claims.actor_id = [OIDC_CLAIMS.actor_id]), 'writer_identity_not_bound'],
    [w => delete w.oidc.claims.run_attempt, 'writer_identity_not_bound'],
    [w => delete w.oidc.claims.run_id, 'writer_identity_not_bound'],
    [w => (w.oidc.claims.run_id = '4243'), 'writer_identity_not_bound'],
    [w => (w.oidc.claims.environment = 'production'), 'writer_identity_not_bound'],
    [w => (w.permissions[0].secretName = '*'), 'writer_permissions_not_exact'],
    [w => (w.auth.accessTokenNumUsesLimit = 0), 'writer_auth_not_bounded'],
  ]) {
    const operator = operatorMeta();
    mutate(operator.writer);
    const { world, report } = await drive({}, { [OPERATOR_META]: JSON.stringify(operator) });
    assert.deepEqual([report.status, report.problems], ['refused', [problem]]);
    assert.deepEqual(world.calls, []);
  }
});

test('refused or unreadable OIDC requests never reach Cloudflare', async () => {
  for (const [opts, env, problem, loginCalls] of [
    [
      {},
      {
        ACTIONS_ID_TOKEN_REQUEST_URL:
          'https://pipelines.actions.githubusercontent.com.bad.invalid/',
      },
      'oidc_request',
      0,
    ],
    [{ oidcStatus: 403 }, {}, 'oidc_jwt_http_403', 0],
    [{ oidcStatus: 307 }, {}, 'oidc_jwt_http_307', 0],
    [{ jwt: 'synthetic.invalid.signature' }, {}, 'oidc_jwt_unreadable', 0],
    [{ infisical: { loginStatus: 401 } }, {}, 'oidc_login_http_401', 1],
    [{ infisical: { loginBody: {} } }, {}, 'oidc_login_token_malformed', 1],
  ]) {
    const { report, world } = await drive(opts, env);
    assert.deepEqual([report.status, report.problems], ['refused', [problem]]);
    assert.ok(world.calls.slice(1).every(c => c[0] === 'provider'));
    assert.equal(world.infisical.calls.length, loginCalls);
  }
});

test('uncertain login response requires disabling the writer and reconciling issuance', async () => {
  for (const [infisical, problem] of [
    [{ lostLoginResponse: true }, 'oidc_login_unreadable'],
    [{ loginStatus: 401 }, 'oidc_login_http_401'],
    [{ loginStatus: 503 }, 'oidc_login_http_503'],
    [{ loginBody: {} }, 'oidc_login_token_malformed'],
  ]) {
    const { world, report, leaked } = await drive({ infisical });
    assert.deepEqual(report.problems, [problem]);
    assert.deepEqual(report.unresolved, ['writer_issuance_unproved']);
    assert.equal(report.operatorAction, 'disable_writer_and_reconcile_issuance_before_retry');
    assert.equal(report.identityId, IDENTITY_ID);
    assert.ok(
      world.calls.slice(1).every(c => c[0] === 'provider'),
      'no Cloudflare action'
    );
    assert.equal(world.infisical.calls.length, 1, 'no retry of the exchange');
    assert.deepEqual(leaked, []);
  }
});

test('every bound JWT claim, the commit, and the run ID are mandatory and exact', async () => {
  const claims = [
    ...Object.keys(OIDC_CLAIMS),
    'iss',
    'sub',
    'aud',
    'environment',
    'sha',
    'workflow_sha',
    'run_id',
  ];
  for (const key of claims) {
    for (const value of [undefined, '*', ['1']]) {
      const { world, report } = await drive({ jwt: fakeJwt({ [key]: value }) });
      assert.deepEqual(report.problems, ['oidc_jwt_claims_mismatch'], key);
      assert.equal(world.oidcCalls.length, 1);
      assert.deepEqual(world.infisical.calls, []);
      assert.ok(world.calls.slice(1).every(c => c[0] === 'provider'));
    }
  }
});

test('a token returned with wrong TTL bounds or type is revoked before any Cloudflare call', async () => {
  for (const [infisical, problem] of [
    [{ ttl: 2699 }, 'oidc_login_ttl_unbounded'],
    [{ ttl: 2701 }, 'oidc_login_ttl_unbounded'],
    [{ ttl: '2700' }, 'oidc_login_ttl_unbounded'],
    [{ maxTtl: 0 }, 'oidc_login_ttl_unbounded'],
    [{ maxTtl: 3600 }, 'oidc_login_ttl_unbounded'],
    [{ tokenType: 'unknown' }, 'oidc_login_token_type'],
  ]) {
    const { world, report, leaked } = await drive({ infisical });
    assert.deepEqual([report.status, report.problems], ['refused', [problem]]);
    assert.deepEqual(report.driverRevoke, { revoke: 200, status: 401, revoked: true });
    assert.ok(world.calls.slice(1).every(c => c[0] === 'provider'));
    assert.equal(world.infisical.tokens.get(world.infisical.issued[0]).revoked, true);
    assert.deepEqual(leaked, []);
  }
});

test('an exhausted token is denied but cannot masquerade as a confirmed revoke', async () => {
  const { world, report } = await drive({ infisical: { revokeStatus: 500 } });
  assert.equal(world.infisical.creates, 1);
  assert.equal(report.finalReceipt.outcome, 'copied_revoke_unproven');
  assert.deepEqual(report.driverRevoke, { revoke: 500, status: 401, revoked: false });
  assert.deepEqual(report.unresolved, ['driver_revoke_unproved']);
  assert.equal(exitCode(report), 1);
});

test('cleanup deadline: the snapshot stops reading, drift is not_read_by_deadline, the gate fails', async () => {
  const id = randomUUID();
  const names = Array.from({ length: 30 }, (_, i) => `w-${String(i).padStart(2, '0')}`);
  const world = (startMs, deadlineMs) => {
    const clock = { t: startMs, now: () => clock.t };
    const reads = [];
    let present = true;
    const cf = {
      async deploymentVersions(name, opts) {
        reads.push([name, opts?.timeoutMs]);
        if (name === COPIER) return present ? [{ version_id: id, percentage: 100 }] : null;
        clock.t += 10_000;
        return [{ version_id: randomUUID(), percentage: 100 }];
      },
      async deleteScript(_name, opts) {
        reads.push(['delete', opts?.timeoutMs]);
        present = false;
      },
      async scriptStatus() {
        return present ? 200 : 404;
      },
      async doNamespaces() {
        return [];
      },
    };
    const state = {
      created: true,
      recorded: new Set([id]),
      before: Object.fromEntries(names.map(name => [name, null])),
      plan: { notBefore: T0 - 1, cleanupDeadline: deadlineMs },
      since: T0,
      copier: COPIER,
      source: 'notifications',
    };
    return { io: { cf, gh: {}, clock, sleep: async () => {} }, state, reads };
  };

  // The deadline falls inside the snapshot: the copier is deleted, the snapshot stops reading.
  const mid = world(T0, T0 + 60_000);
  const cut = await cleanup(mid.io, mid.state);
  assert.deepEqual(
    [cut.deleted, cut.scriptStatus, cut.drift, cut.deadlineReached, cut.gate.ok],
    [true, 404, 'not_read_by_deadline', true, false]
  );
  assert.deepEqual(cut.errors, ['snapshot:deadline']);
  const scanned = mid.reads.filter(([n]) => n.startsWith('w-'));
  assert.ok(scanned.length > 0 && scanned.length < names.length, `${scanned.length} reads`);
  assert.ok(
    mid.reads.every(([, t]) => t <= 60_000),
    'every read capped at the time left'
  );

  // Already past the deadline: one read and one delete with the short timeout, nothing else.
  const late = world(T0 + 2 * 60_000, T0 + 60_000);
  const after = await cleanup(late.io, late.state);
  const q = TIMING.abortCallTimeoutMs;
  assert.deepEqual(late.reads, [
    [COPIER, q],
    ['delete', q],
  ]);
  assert.deepEqual(
    [after.deleted, after.drift, after.deadlineReached, after.errors, after.gate.ok],
    [true, 'not_read_by_deadline', true, ['status:deadline', 'snapshot:deadline'], false]
  );
});

test('a cleanup deadline retains the copy result but fails the entry', async () => {
  const { world, report } = await drive({
    onSnapshot: (w, n) => {
      if (n === 3) w.clock.t = T0 + TIMING.stepLimitMs;
    },
  });
  assert.ok(report.finalReceipt, 'the copy itself completed');
  assert.deepEqual(
    [report.status, report.stopReason, report.firstStopReason],
    ['stopped', 'cleanup_deadline', undefined]
  );
  assert.deepEqual(
    [report.cleanup.scriptStatus, report.cleanup.drift, report.cleanup.gate.ok],
    [404, 'not_read_by_deadline', false]
  );
  assert.deepEqual(wranglerVerbs(world), ['deploy', 'secret', 'delete']);
  assert.equal(JSON.parse(JSON.stringify(report)).stopReason, 'cleanup_deadline');
  assert.equal(exitCode(report), 1);
});

test('the in-run snapshots (before, and the pre-arm drift check) read one transient error again', async () => {
  // Scan 1 is the before snapshot and 2 the pre-arm one; a failing scan's retry takes the next
  // number, so either way the run makes four scans (cleanup included).
  for (const failing of [1, 2]) {
    const { world, report } = await drive({
      onSnapshot: (_w, n) => {
        if (n === failing) throw new StopError('cloudflare_transport');
      },
    });
    assert.equal(report.status, 'cloudflare_complete', `${failing}: ${report.stopReason}`);
    assert.equal(exitCode(report), 0);
    assert.equal(world.calls.filter(c => c[1] === 'snapshot').length, 4, `${failing}`);
  }
  // A second failure of the same scan is not retried again.
  const { report } = await drive({
    onSnapshot: (_w, n) => {
      if (n === 1 || n === 2) throw new StopError('cloudflare_transport');
    },
  });
  assert.deepEqual([report.status, report.stopReason], ['stopped', 'cloudflare_transport']);
});
