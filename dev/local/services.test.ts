import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { LOCAL_AI_GATEWAY_BASE_PORT } from '../../apps/web/ai-gateway-rewrites.mjs';
import { authDir, localAuthOrigins, readLocalPortOffset } from './auth/paths';
import { rewriteLocalBasePorts } from './local-ports';
import {
  applyPortOffset,
  candidatePortOffsets,
  clearDevLogs,
  computePortOffset,
  excludeServices,
  getAlwaysOnGroupIds,
  getService,
  parseServiceList,
  portOffset,
  readPersistedPortOffset,
  resolveGroups,
  resolveDeletionMockSessionEnv,
  resolveFakeLlmWorkerPort,
  resolveSessionNextAuthUrl,
  resolveTargets,
  serviceCommand,
  services,
  planTunnelRestart,
  writePersistedPortOffset,
} from './services';

import { resolvedDefaultPorts } from './cli';
import { buildStartCommand } from './runner';
import { restartSelection } from './manifest';

test('uses an automatic port offset for secondary worktrees by default', () => {
  assert.equal(
    computePortOffset({ explicit: undefined, isPrimary: false, slug: 'mobile-context-info' }),
    1100
  );
});

test('never assigns default ports to a secondary worktree', () => {
  assert.equal(computePortOffset({ explicit: 'auto', isPrimary: false, slug: 'd' }), 5000);
});

void test('auth validates explicit session offsets', () => {
  assert.equal(readLocalPortOffset({ KILO_PORT_OFFSET: '5000' }), 5000);
  assert.equal(readLocalPortOffset({ KILO_PORT_OFFSET: '0' }), 0);
  for (const invalid of ['5001', 'invalid', ' 100', ' ', '0x10', '1e2', '+100', '100.0', '']) {
    assert.throws(() => readLocalPortOffset({ KILO_PORT_OFFSET: invalid }));
  }
});

test('local URL rewriting covers every offset service in the dev stack', () => {
  for (const { name, port } of services.values()) {
    if (port === 0 || name === 'kiloclaw-docker-tcp') continue;
    const base = name === 'nextjs' ? 3000 : port - portOffset;
    assert.equal(
      rewriteLocalBasePorts(`http://localhost:${base}`, 100),
      `http://localhost:${base + 100}`,
      name
    );
  }
});

test('local URL rewriting preserves paths, hosts, schemes, and unrelated ports', () => {
  const urls =
    'https://127.0.0.1:8901/kms,ws://localhost:8821?key=1,wss://host.docker.internal:8794#chat,http://{label}.kiloclaw.localhost:8795';
  assert.equal(
    rewriteLocalBasePorts(urls, 100),
    'https://127.0.0.1:9001/kms,ws://localhost:8921?key=1,wss://host.docker.internal:8894#chat,http://{label}.kiloclaw.localhost:8895'
  );
  assert.equal(rewriteLocalBasePorts(urls, 0), urls);
  for (const url of [
    'http://localhost:23750',
    'https://localhost:9901',
    'http://localhost:87950',
    'http://localhost:8795@example.org',
    'http://example.test:3000',
    'ftp://localhost:3000',
  ]) {
    assert.equal(rewriteLocalBasePorts(url, 100), url);
  }
});

test('keeps the primary worktree on the default ports', () => {
  assert.equal(computePortOffset({ explicit: undefined, isPrimary: true, slug: 'cloud' }), 0);
});

test('honors an explicit port offset', () => {
  assert.equal(computePortOffset({ explicit: '1200', isPrimary: false, slug: 'anything' }), 1200);
});

test('prefers the persisted manifest offset over the slug hash', () => {
  assert.equal(
    computePortOffset({
      explicit: undefined,
      persisted: 700,
      isPrimary: false,
      slug: 'mobile-context-info',
    }),
    700
  );
  // Stability beats reshuffling: a probed offset sticks for the primary too.
  assert.equal(
    computePortOffset({ explicit: undefined, persisted: 700, isPrimary: true, slug: 'cloud' }),
    700
  );
});

test('an explicit port offset beats the persisted manifest offset', () => {
  assert.equal(
    computePortOffset({ explicit: '1200', persisted: 700, isPrimary: false, slug: 'anything' }),
    1200
  );
});

void test('standalone auth follows the manifest and then the offset selected by a re-probe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-manifest-'));
  try {
    const manifestPath = path.join(dir, 'dev', 'logs', 'manifest.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, '{"portOffset":"garbage"}');
    assert.equal(readPersistedPortOffset(dir), undefined);
    assert.equal(readPersistedPortOffset(path.join(dir, 'missing')), undefined);

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ session: 'kilo-dev', portOffset: 700, services: [] })
    );
    fs.writeFileSync(path.join(dir, 'dev', 'logs', 'port-offset'), '   \n');
    assert.equal(readPersistedPortOffset(dir), 700);
    fs.writeFileSync(path.join(dir, 'dev', 'logs', 'port-offset'), '9999\n');
    assert.equal(readPersistedPortOffset(dir), 700);
    assert.equal(readLocalPortOffset({}, dir), 700);
    assert.equal(readLocalPortOffset({ KILO_PORT_OFFSET: 'auto' }, dir), 700);

    writePersistedPortOffset(dir, 900);
    assert.deepEqual(localAuthOrigins(readLocalPortOffset({ KILO_PORT_OFFSET: 'auto' }, dir)), {
      stsOrigin: 'http://localhost:9725',
      managerOrigin: 'http://localhost:9726',
      utsOrigin: 'http://localhost:9700',
      feedOrigin: 'http://localhost:9701',
      identityDbPort: 56332,
    });
    assert.equal(readLocalPortOffset({}, dir), 900);
    assert.equal(readLocalPortOffset({ KILO_PORT_OFFSET: '0' }, dir), 0);
    assert.equal(readLocalPortOffset({ KILO_PORT_OFFSET: '1200' }, dir), 1200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('persists the selected offset before a stack manifest exists', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-port-offset-'));
  try {
    writePersistedPortOffset(dir, 900);
    assert.equal(readPersistedPortOffset(dir), 900);
    assert.equal(fs.readFileSync(path.join(dir, 'dev/logs/port-offset'), 'utf8'), '900\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('log cleanup preserves startup coordination state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kilo-log-cleanup-'));
  const logs = path.join(dir, 'dev/logs');
  try {
    fs.mkdirSync(path.join(logs, 'start.lock'), { recursive: true });
    fs.writeFileSync(path.join(logs, 'port-offset'), '900\n');
    fs.writeFileSync(path.join(logs, 'service.log'), 'old\n');
    clearDevLogs(dir);
    assert.equal(fs.readFileSync(path.join(logs, 'port-offset'), 'utf8'), '900\n');
    assert.ok(fs.existsSync(path.join(logs, 'start.lock')));
    assert.ok(!fs.existsSync(path.join(logs, 'service.log')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('candidate offsets step by 100 and wrap within the valid range', () => {
  const candidates = candidatePortOffsets(4900);
  assert.equal(candidates[0], 5000);
  assert.equal(candidates[1], 100);
  assert.equal(candidates.length, 49);
  assert.ok(!candidates.includes(4900));
  assert.ok(!candidates.includes(0));
});

test('points NEXTAUTH_URL at the offset port when the web app runs without a tunnel', () => {
  const url = resolveSessionNextAuthUrl({
    portOffset: 2900,
    serviceNames: ['nextjs', 'postgres', 'redis'],
    nextjsPort: 5900,
  });
  assert.equal(url, 'http://localhost:5900');
});

test('leaves NEXTAUTH_URL to .env.local when there is no port offset', () => {
  const url = resolveSessionNextAuthUrl({
    portOffset: 0,
    serviceNames: ['nextjs'],
    nextjsPort: 3000,
  });
  assert.equal(url, undefined);
});

test('does not override NEXTAUTH_URL when a tunnel rewrites it to a public origin', () => {
  const url = resolveSessionNextAuthUrl({
    portOffset: 2900,
    serviceNames: ['nextjs', 'kiloclaw-tunnel'],
    nextjsPort: 5900,
  });
  assert.equal(url, undefined);
});

test('skips NEXTAUTH_URL when the web app is not being started', () => {
  const url = resolveSessionNextAuthUrl({
    portOffset: 2900,
    serviceNames: ['postgres', 'redis'],
    nextjsPort: 5900,
  });
  assert.equal(url, undefined);
});

test('keeps public tunnels out of default and agents starts', () => {
  const service = getService('cloud-agent-public-tunnels');
  assert.equal(service.group, 'cloud-agent-public-tunnels');
  assert.equal(service.type, 'process');
  assert.equal(service.port, 0);
  assert.match(service.command.join(' '), /start-public-tunnels\.ts/);
  assert.equal(service.command.includes(String(8811 + portOffset)), false);

  const alwaysOn = resolveGroups(getAlwaysOnGroupIds());
  assert.ok(!alwaysOn.includes('cloud-agent-public-tunnels'));
  assert.ok(!resolveTargets(['agents']).includes('cloud-agent-public-tunnels'));
  assert.ok(!resolveTargets(['cloud-agent']).includes('cloud-agent-public-tunnels'));
  assert.ok(!resolveTargets(['all']).includes('cloud-agent-public-tunnels'));
  assert.ok(resolveTargets(['cloud-agent-public-tunnels']).includes('cloud-agent-public-tunnels'));
});

test('keeps auto routing workers in their own opt-in group', () => {
  const service = getService('auto-routing');

  assert.equal(service.group, 'auto-routing');
  assert.equal(service.type, 'worker');
  assert.equal(service.dir, 'services/auto-routing');
  assert.equal(service.port, 8810 + portOffset);
  assert.match(service.command.join(' '), /pnpm run dev/);

  const benchmark = getService('auto-routing-benchmark');
  assert.equal(benchmark.group, 'auto-routing');
  assert.equal(benchmark.type, 'worker');
  assert.equal(benchmark.dir, 'services/auto-routing-benchmark');
  assert.equal(benchmark.port - service.port, 4);

  const alwaysOn = resolveGroups(getAlwaysOnGroupIds());
  assert.ok(!alwaysOn.includes('auto-routing'));
  assert.ok(!alwaysOn.includes('auto-routing-benchmark'));
});

test('runs the AI gateway app with the core services', () => {
  const service = getService('ai-gateway');

  assert.equal(service.group, 'core');
  assert.equal(service.type, 'nextjs');
  assert.equal(service.dir, 'apps/ai-gateway');
  assert.equal(service.port, LOCAL_AI_GATEWAY_BASE_PORT + portOffset);
  assert.deepEqual(service.command, [
    'env',
    `AI_GATEWAY_PORT=${LOCAL_AI_GATEWAY_BASE_PORT + portOffset}`,
    `AI_GATEWAY_WEB_PORT=${getService('nextjs').port}`,
    `STS_URL=http://localhost:${getService('sts').port}`,
    `STS_LOCAL_IDENTITY_FILE=${path.join(authDir, 'ai-gateway.identity')}`,
    `O11Y_SERVICE_URL=http://localhost:${getService('cloudflare-o11y').port}`,
    'STS_LOCAL_WORKLOAD=ai-gateway',
    'pnpm',
    'run',
    'dev',
  ]);
  assert.deepEqual(service.dependsOn, ['postgres', 'redis', 'redis-http', 'uts-feed']);
  assert.ok(resolveGroups(getAlwaysOnGroupIds()).includes('ai-gateway'));
});

test('publishes the e2e default ports at the requested offset without moving the active stack', () => {
  const originalOffset = portOffset;
  const originalNextjsPort = getService('nextjs').port;
  try {
    const ports = resolvedDefaultPorts(100);
    assert.equal(ports.nextjs, 3100);
    assert.equal(ports['ai-gateway'], LOCAL_AI_GATEWAY_BASE_PORT + 100);
    assert.equal(ports.uts, 8900);
    assert.equal(ports['cloud-agent-next'], 8894);
    assert.equal(ports['cloudflare-session-ingest'], 8921);
    assert.equal(portOffset, originalOffset);
    assert.equal(getService('nextjs').port, originalNextjsPort);
  } finally {
    applyPortOffset(originalOffset);
  }
});

test('restores the active offset and service ports when applying the requested offset throws', () => {
  const originalOffset = portOffset;
  const originalNextjsPort = getService('nextjs').port;
  const originalPort = process.env.PORT;
  try {
    process.env.PORT = 'not-a-port';
    assert.throws(() => resolvedDefaultPorts(originalOffset + 100), /Invalid PORT/);
    assert.equal(portOffset, originalOffset);
    assert.equal(getService('nextjs').port, originalNextjsPort);
  } finally {
    if (originalPort === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = originalPort;
    }
    applyPortOffset(originalOffset);
  }
});

test('a restart derives its selection from the manifest the stack wrote', () => {
  // Covers `restartSelection`, the derivation `dev:restart` uses, and the command
  // it feeds: the same `buildStartCommand` output a relaunch types into the pane
  // and a recreate rebuilds from.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-manifest-selection-'));
  try {
    fs.mkdirSync(path.join(root, 'dev', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'dev', 'logs', 'manifest.json'),
      JSON.stringify({
        session: 'kilo-dev-test',
        portOffset,
        wranglerRegistryPath: path.join(root, 'dev', 'logs', 'wrangler-registry.json'),
        services: [{ name: 'nextjs', port: 3000 + portOffset, group: 'core', type: 'nextjs' }],
      })
    );

    assert.deepEqual(restartSelection(root), ['nextjs']);
    assert.equal(
      buildStartCommand('nextjs', restartSelection(root)),
      buildStartCommand('nextjs', resolveTargets(['app']))
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a restart without a manifest derives the always-on core selection', () => {
  // A start interrupted before `writeManifest` (dev/logs cleared, crash) leaves
  // a live session with no record of what it started. Every start runs the
  // always-on core group, so the fallback derives that selection.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-manifest-missing-'));
  try {
    const fallback = restartSelection(root);
    assert.ok(Array.isArray(fallback));
    assert.ok(fallback.length > 0);
    assert.deepEqual(fallback, resolveGroups(getAlwaysOnGroupIds()));
    assert.ok(fallback.includes('nextjs'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an empty manifest services list derives the fallback like a missing file', () => {
  // `readManifest` accepts `{ services: [] }`; an empty selection is just as
  // useless to command-building as no manifest — and a start interrupted after
  // mkdir but before the entries were appended can leave one. Take the core
  // selection then too.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-manifest-empty-'));
  try {
    fs.mkdirSync(path.join(root, 'dev', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'dev', 'logs', 'manifest.json'),
      JSON.stringify({ session: 'kilo-dev-test', portOffset, services: [] })
    );
    assert.deepEqual(restartSelection(root), resolveGroups(getAlwaysOnGroupIds()));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('starts the BYOK KMS service on its own port before the web app', () => {
  const kms = getService('local-kms');
  const service = getService('byok-kms');

  assert.equal(kms.type, 'infra');
  assert.equal(kms.port, 8900 + portOffset);
  assert.equal(service.group, 'core');
  assert.equal(service.type, 'process');
  assert.equal(service.port, 8901 + portOffset);
  assert.deepEqual(service.dependsOn, ['local-kms']);
  assert.deepEqual(service.command, [
    'env',
    `BYOK_KMS_SERVICE_PORT=${8901 + portOffset}`,
    `BYOK_KMS_ENDPOINT=http://127.0.0.1:${8900 + portOffset}`,
    'node',
    '--import',
    'tsx',
    'dev/byok-kms/server.ts',
  ]);
  assert.ok(getService('nextjs').dependsOn.includes('byok-kms'));
});

test('starts the AI gateway app before the web app that rewrites to it', () => {
  const web = getService('nextjs');
  const gateway = getService('ai-gateway');

  assert.ok(web.dependsOn.includes('ai-gateway'));
  assert.deepEqual(web.command, [
    'env',
    `AI_GATEWAY_URL=http://localhost:${gateway.port}`,
    `STS_URL=http://localhost:${getService('sts').port}`,
    `STS_LOCAL_IDENTITY_FILE=${path.join(authDir, 'web.identity')}`,
    `O11Y_SERVICE_URL=http://localhost:${getService('cloudflare-o11y').port}`,
    'STS_LOCAL_WORKLOAD=web',
    'pnpm',
    'run',
    'dev',
  ]);

  const appTargets = resolveTargets(['app']);
  assert.ok(appTargets.includes('ai-gateway'));
  assert.ok(appTargets.indexOf('ai-gateway') < appTargets.indexOf('nextjs'));
});

test('moves the web app and gateway cross-references with the port offset', () => {
  const originalOffset = portOffset;
  const originalPort = process.env.PORT;
  try {
    delete process.env.PORT;
    applyPortOffset(4200);
    assert.deepEqual(getService('nextjs').command.slice(0, 2), [
      'env',
      'AI_GATEWAY_URL=http://localhost:7210',
    ]);
    assert.ok(getService('ai-gateway').command.includes('AI_GATEWAY_WEB_PORT=7200'));
    assert.equal(getService('local-secret-manager').port, 13026);
    assert.equal(getService('sts').port, 13025);
    assert.equal(getService('uts').port, 13000);
    assert.equal(getService('uts-feed').port, 13001);
    const o11y = getService('cloudflare-o11y');
    const origin = 'http://localhost:13029';
    assert.equal(o11y.port, 13029);
    assert.ok(o11y.command.includes(`STS_RESOURCE_ORIGIN:${origin}`));
    assert.ok(
      o11y.command.includes('STS_BROKER_CALLER_HMAC_KEY:synthetic-local-sts-broker-caller-key-o11y')
    );
    for (const app of ['nextjs', 'ai-gateway']) {
      assert.ok(getService(app).command.includes('STS_URL=http://localhost:13025'));
      assert.ok(getService(app).command.includes(`O11Y_SERVICE_URL=${origin}`));
    }
  } finally {
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;
    applyPortOffset(originalOffset);
  }
});

test('registers user data export with worktree-aware ports and dependencies', () => {
  const service = getService('user-data-export');

  assert.equal(service.group, 'data-export');
  assert.equal(service.type, 'worker');
  assert.equal(service.dir, 'services/user-data-export');
  assert.equal(service.port, 8818 + portOffset);
  assert.deepEqual(service.dependsOn, ['postgres', 'nextjs']);
  // `cloudflare-scim-sync` is opt-in (`cloud-agent-extras`), so a data-export
  // start resolves the core graph only.
  assert.deepEqual(resolveTargets(['data-export']), [
    'local-secret-manager',
    'local-kms',
    'postgres',
    'redis',
    'stripe',
    'sts',
    'byok-kms',
    'redis-http',
    'uts',
    'cloudflare-git-token-service',
    'uts-feed',
    'ai-gateway',
    'cloudflare-session-ingest',
    'nextjs',
    'user-data-export',
  ]);
});

test('starts the session-ingest worker whenever the web app starts', () => {
  // The web app mints web tickets through Session Ingest
  // (`activeSessions.createWebTicket` / `getToken`), so starting the web stack
  // must pull the worker in transitively — otherwise the mutation fetches a
  // dead SESSION_INGEST_WORKER_URL and every web-ticket run gets a 412
  // PRECONDITION_FAILED. Same precedent as mobile -> latency-ingest.
  const appTargets = resolveTargets(['app']);

  assert.ok(
    appTargets.includes('cloudflare-session-ingest'),
    `expected cloudflare-session-ingest in app start targets, got: ${appTargets.join(', ')}`
  );

  const worker = getService('cloudflare-session-ingest');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/session-ingest');
  assert.equal(worker.port, 8821 + portOffset);
});

test('registers native session sync as an optional local service with an isolated database target', () => {
  const worker = getService('cloudflare-session-sync');
  assert.equal(worker.group, 'session-sync');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/session-sync');
  assert.equal(worker.port, 8817 + portOffset);
  assert.deepEqual(worker.dependsOn, ['postgres', 'uts-feed']);
  assert.deepEqual(resolveTargets(['cloudflare-session-sync']), [
    'local-secret-manager',
    'postgres',
    'sts',
    'uts',
    'uts-feed',
    'cloudflare-session-sync',
  ]);
  assert.ok(resolveTargets(['session-sync']).includes('cloudflare-session-sync'));
  assert.ok(resolveTargets(['agents']).includes('cloudflare-session-sync'));
  const originalOffset = portOffset;
  try {
    applyPortOffset(4200);
    const offsetWorker = getService('cloudflare-session-sync');
    assert.equal(offsetWorker.port, 13017);
    assert.ok(
      offsetWorker.command.includes(
        'CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgres://postgres:postgres@localhost:9632/postgres'
      )
    );
  } finally {
    applyPortOffset(originalOffset);
  }
});

test('starts the git-token worker whenever the web app starts', () => {
  // Every code-review read and write resolves the caller's provider credential
  // through git-token-service, so starting the web stack must pull the worker in
  // transitively — otherwise the fetch hits a dead GIT_TOKEN_SERVICE_API_URL and
  // a connected provider renders as a service outage with no rows.
  const appTargets = resolveTargets(['app']);

  assert.ok(
    appTargets.includes('cloudflare-git-token-service'),
    `expected cloudflare-git-token-service in app start targets, got: ${appTargets.join(', ')}`
  );
  assert.ok(
    appTargets.indexOf('cloudflare-git-token-service') < appTargets.indexOf('nextjs'),
    `expected cloudflare-git-token-service before nextjs, got: ${appTargets.join(', ')}`
  );

  const worker = getService('cloudflare-git-token-service');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/git-token-service');
  assert.equal(worker.port, 8802 + portOffset);
});

test('starts kilo-mcp with the default cloud-agent start', () => {
  // A subagent-enabled session calls the MCP server through
  // CLOUD_AGENT_MCP_URL_OVERRIDE, which the dev-vars example and the
  // public-tunnels profile point at the local kilo-mcp.
  assert.ok(resolveTargets(['cloud-agent']).includes('kilo-mcp'));
  assert.ok(resolveTargets(['kilo-mcp']).includes('kilo-mcp'));

  const worker = getService('kilo-mcp');
  assert.equal(worker.group, 'cloud-agent');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/kilo-mcp');
  assert.equal(worker.port, 8815 + portOffset);
});

test('points both user data export Hyperdrive bindings at the offset database', () => {
  const initialOffset = portOffset;
  try {
    applyPortOffset(1200);
    const command = getService('user-data-export').command.join(' ');
    assert.match(
      command,
      /CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_PRIMARY_STATE_DB=.*localhost:6632/
    );
    assert.match(
      command,
      /CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_EXPORT_WAREHOUSE_DB=.*localhost:6632\/data_export/
    );
  } finally {
    applyPortOffset(initialOffset);
  }
});

test('keeps auto routing package dev script compatible with local launcher flags', () => {
  const service = getService('auto-routing');
  const packageJson = JSON.parse(fs.readFileSync(`${service.dir}/package.json`, 'utf-8')) as {
    scripts?: { dev?: string };
  };
  const scriptFlags = packageJson.scripts?.dev?.split(/\s+/) ?? [];
  const launcherFlags = service.command;

  assert.equal(scriptFlags.filter(part => part === '--ip').length, 0);
  assert.equal(scriptFlags.filter(part => part === '--env').length, 0);
  assert.equal(scriptFlags.filter(part => part === '-e').length, 0);
  assert.equal(launcherFlags.filter(part => part === '--ip').length, 1);
});

test('starts event-service with the default cloud-agent start', () => {
  // The app layout opens its Event Service connection on mount for presence
  // subscriptions, and notifications binds the Worker to suppress pushes while
  // the user views a session.
  assert.ok(resolveTargets(['cloud-agent']).includes('event-service'));
  assert.ok(resolveTargets(['event-service']).includes('event-service'));

  const worker = getService('event-service');
  assert.equal(worker.group, 'cloud-agent');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/event-service');
});

test('keeps optional cloud-agent companions out of the default start', () => {
  // A Cloud Agent turn reads none of these. They used to start with the
  // cloud-agent group (or, for SCIM sync, with every core start), which made
  // a local QA session pay for two Workers it never called.
  const targets = resolveTargets(['cloud-agent']);
  const optional = ['cloudflare-scim-sync', 'cloudflare-webhook-agent-ingest'];
  for (const name of optional) {
    assert.ok(
      !targets.includes(name),
      `expected ${name} to stay opt-in, got: ${targets.join(', ')}`
    );
  }
  assert.ok(!resolveGroups(getAlwaysOnGroupIds()).includes('cloudflare-scim-sync'));

  // Each one stays reachable by name, and the extras group starts them together.
  const extras = resolveTargets(['cloud-agent-extras']);
  for (const name of ['cloudflare-scim-sync', 'cloudflare-webhook-agent-ingest']) {
    assert.equal(getService(name).group, 'cloud-agent-extras');
    assert.ok(resolveTargets([name]).includes(name));
    assert.ok(extras.includes(name));
  }
  assert.ok(
    resolveTargets(['cloud-agent', 'cloudflare-webhook-agent-ingest']).includes(
      'cloudflare-webhook-agent-ingest'
    )
  );
  // notifications stays: session-ingest and cloud-agent-next bind it.
  assert.ok(targets.includes('notifications'));
});

test('starts the container usage meter whenever the cloud-agent group starts', () => {
  // Cloud Agent binds container-usage-meter via a service binding, which only
  // connects when the meter is registered in the same local Wrangler dev
  // registry. Starting the cloud-agent group must therefore always launch it.
  const cloudAgentTargets = resolveTargets(['cloud-agent']);
  assert.ok(
    cloudAgentTargets.includes('container-usage-meter'),
    `expected container-usage-meter in cloud-agent start targets, got: ${cloudAgentTargets.join(', ')}`
  );

  const meter = getService('container-usage-meter');
  assert.equal(meter.type, 'worker');
  assert.equal(meter.dir, 'services/container-usage-meter');
  assert.equal(meter.port, 8813 + portOffset);
});

test('binds the container usage meter under its unsuffixed Wrangler name', () => {
  // Producers bind to service "container-usage-meter" with no "-dev" suffix. The meter's dev script must not pass --env (which would
  // register it as a different name) and must accept the launcher's flags.
  const meter = getService('container-usage-meter');
  const packageJson = JSON.parse(fs.readFileSync(`${meter.dir}/package.json`, 'utf-8')) as {
    scripts?: { dev?: string };
  };
  const scriptFlags = packageJson.scripts?.dev?.split(/\s+/) ?? [];

  assert.equal(scriptFlags.filter(part => part === '--env').length, 0);
  assert.equal(scriptFlags.filter(part => part === '-e').length, 0);
  assert.equal(meter.command.filter(part => part === '--ip').length, 1);
});

test('starts the latency-ingest worker whenever the mobile stack starts', () => {
  // The mobile app POSTs its client-observed latency batches to the
  // latency-ingest worker in every dev session (LATENCY_INGEST_URL in the
  // mobile env resolves to its wrangler port), so starting the mobile service
  // must pull the worker in transitively — otherwise the app POSTs to a dead
  // listener and the ingest path cannot be observed locally.
  const mobileTargets = resolveTargets(['mobile']);

  assert.ok(
    mobileTargets.includes('latency-ingest'),
    `expected latency-ingest in mobile start targets, got: ${mobileTargets.join(', ')}`
  );

  const worker = getService('latency-ingest');
  assert.equal(worker.type, 'worker');
  assert.equal(worker.dir, 'services/latency-ingest');
  assert.equal(worker.port, 8816 + portOffset);
  assert.deepEqual(worker.dependsOn, ['uts-feed']);
});

test('starts Storybook with Storybook v10 port flags', () => {
  const service = getService('storybook');

  assert.deepEqual(service.command, ['pnpm', 'run', 'storybook', '-p', String(service.port)]);
});

test('registers deletion-mock as an opt-in loopback process', () => {
  const service = getService('deletion-mock');

  assert.equal(service.group, 'deletion-mock');
  assert.equal(service.type, 'process');
  assert.equal(service.dir, 'dev/local/scripts');
  assert.equal(service.port, 4010 + portOffset);
  assert.deepEqual(service.command, [
    'env',
    `PORT=${service.port}`,
    'node',
    '--import',
    'tsx',
    'deletion-provider-mock.ts',
  ]);

  const alwaysOn = resolveGroups(getAlwaysOnGroupIds());
  assert.ok(!alwaysOn.includes('deletion-mock'));
  assert.deepEqual(
    resolveTargets(['deletion-mock']).filter(name => name === 'deletion-mock'),
    ['deletion-mock']
  );
});

test('injects deletion-mock host overrides only when the service is selected', () => {
  assert.equal(
    resolveDeletionMockSessionEnv({
      serviceNames: ['nextjs'],
      mockPort: 4010,
      env: {},
    }),
    undefined
  );

  const env = resolveDeletionMockSessionEnv({
    serviceNames: ['nextjs', 'deletion-mock'],
    mockPort: 5210,
    env: {},
  });
  assert.deepEqual(env, {
    POSTHOG_HOST: 'http://127.0.0.1:5210',
    PYLON_HOST: 'http://127.0.0.1:5210',
    SUBSTACK_PUBLICATION_URL: 'http://127.0.0.1:5210',
    CUSTOMERIO_TRACK_BASE: 'http://127.0.0.1:5210',
    PYLON_API_KEY: 'deletion-mock',
    POSTHOG_PERSONAL_API_KEY: 'deletion-mock',
    POSTHOG_ENVIRONMENT_ID: 'deletion-mock',
  });
});

test('keeps existing deletion provider keys when injecting deletion-mock hosts', () => {
  const env = resolveDeletionMockSessionEnv({
    serviceNames: ['deletion-mock'],
    mockPort: 4010,
    env: {
      PYLON_API_KEY: 'real-pylon',
      POSTHOG_PERSONAL_API_KEY: 'real-posthog',
      POSTHOG_ENVIRONMENT_ID: 'proj-1',
    },
  });
  assert.equal(env?.PYLON_API_KEY, undefined);
  assert.equal(env?.POSTHOG_PERSONAL_API_KEY, undefined);
  assert.equal(env?.POSTHOG_ENVIRONMENT_ID, undefined);
  assert.equal(env?.POSTHOG_HOST, 'http://127.0.0.1:4010');
});

test('keeps the e2e internal secret out of the HTTP worker command string', () => {
  const command = getService('cloud-agent-next-http').command.join(' ');
  assert.doesNotMatch(command, /E2E_INTERNAL_API_SECRET/);
});

test('runs the HTTP e2e Worker from the rendered local config', () => {
  const service = getService('cloud-agent-next-http');
  assert.equal(service.group, 'cloud-agent-next-http');
  const command = service.command.join(' ');
  assert.match(command, /render-e2e-worker-config\.mjs --local/);
  assert.match(command, /--config \.wrangler\/wrangler\.e2e-local\.jsonc/);
  assert.match(
    command,
    /--var STS_BROKER_CALLER_HMAC_KEY:synthetic-local-sts-broker-caller-key-cloud-agent-next/
  );
  // `--env dev` must come from the package `dev` script only: the launcher
  // passing it too made wrangler reject the duplicate `--env dev --env dev`.
  assert.equal(service.command.includes('--env'), false);
  const packageJson = JSON.parse(fs.readFileSync(`${service.dir}/package.json`, 'utf-8')) as {
    scripts?: { dev?: string };
  };
  assert.match(packageJson.scripts?.dev ?? '', /--env dev/);
});

test('starts the fake LLM Worker from its strict local profile', () => {
  const service = getService('fake-llm-worker');
  const workerPort = resolveFakeLlmWorkerPort();
  assert.deepEqual(service.command, [
    'node',
    '--import',
    'tsx',
    '../../dev/local/auth/worker.ts',
    '--fake-llm',
    '--port',
    String(workerPort),
    '--inspector-port',
    String(workerPort + 10000),
  ]);
  // The strict profile renders `test/e2e/wrangler.fake-llm.jsonc` and takes
  // secrets from the local STS, so no secret value enters the shell command
  // (which tmux mirrors into dev/logs).
  assert.equal(service.command.includes('--var'), false);
  assert.equal(
    service.command.some(part => part.includes('SECRET')),
    false
  );
});

test('publishes the fake-LLM tunnel only when the fake Worker is selected', () => {
  const tunnels = getService('cloud-agent-public-tunnels');
  const scriptIndex = tunnels.command.findIndex(part => part.endsWith('start-public-tunnels.ts'));
  assert.notEqual(scriptIndex, -1);

  // A standalone tunnels start must not require a running fake Worker.
  const standalone = tunnels.command.slice(scriptIndex + 1);
  assert.equal(standalone.length, 4);
  for (const arg of standalone) assert.match(String(arg), /^\d+$/);
  assert.equal(tunnels.command.includes(String(resolveFakeLlmWorkerPort())), false);

  const withFake = serviceCommand('cloud-agent-public-tunnels', [
    'cloud-agent-public-tunnels',
    'fake-llm-worker',
  ]);
  const withFakeArgs = withFake.slice(scriptIndex + 1);
  assert.equal(withFakeArgs.length, 5);
  for (const arg of withFakeArgs) assert.match(String(arg), /^\d+$/);
  assert.equal(withFakeArgs[4], String(resolveFakeLlmWorkerPort()));

  const withoutFake = serviceCommand('cloud-agent-public-tunnels', ['cloud-agent-public-tunnels']);
  assert.equal(withoutFake.length, tunnels.command.length);
});

test('a tunnels restart keeps the live selection and reloads the HTTP worker', () => {
  const httpSelection = ['cloud-agent-next-http', 'fake-llm-worker', 'cloud-agent-public-tunnels'];
  const plan = planTunnelRestart(httpSelection);

  // `restartServiceInTmux` types this exact command into the pane, and the same
  // selection is forwarded when it has to recreate a vanished pane. Passing it
  // is what keeps the fifth (fake-LLM) tunnel port; without the selection the
  // restart falls back to the four-port form and publishes no fake tunnel.
  const command = buildStartCommand('cloud-agent-public-tunnels', plan.selection);
  const tokens = command.split(/\s+/);
  const scriptIndex = tokens.findIndex(token => token.endsWith('start-public-tunnels.ts'));
  assert.notEqual(scriptIndex, -1);
  const args = tokens.slice(scriptIndex + 1);
  assert.equal(args.length, 5);
  assert.equal(args[4], String(resolveFakeLlmWorkerPort()));

  // The post-capture reload must follow the selection too. The HTTP profile
  // renders the tunnel URLs into `.wrangler/.dev.vars`; reloading the plain
  // worker instead would leave the running HTTP Worker on dead copies.
  assert.equal(plan.reloadTarget, 'cloud-agent-next-http');
  assert.equal(
    planTunnelRestart(['cloud-agent-next', 'cloud-agent-public-tunnels']).reloadTarget,
    'cloud-agent-next'
  );
  assert.equal(planTunnelRestart(['cloud-agent-public-tunnels']).reloadTarget, undefined);
});

test('excludes unwanted services and reports dependents that lose them', () => {
  const selection = resolveTargets(['agents', 'fake-llm', 'cloud-agent-extras']);
  const exclusion = excludeServices(selection, ['cloudflare-session-sync', 'event-service']);

  assert.ok(!exclusion.serviceNames.includes('cloudflare-session-sync'));
  assert.ok(!exclusion.serviceNames.includes('event-service'));
  assert.ok(exclusion.serviceNames.includes('cloud-agent-next'));
  assert.deepEqual(exclusion.skipped.toSorted(), ['cloudflare-session-sync', 'event-service']);
  assert.deepEqual(exclusion.dependents.get('cloud-agent-next'), ['cloudflare-session-sync']);
});

test('ignores excluded services that are not selected', () => {
  const exclusion = excludeServices(['postgres', 'nextjs'], ['notifications']);

  assert.deepEqual(exclusion.serviceNames, ['postgres', 'nextjs']);
  assert.deepEqual(exclusion.skipped, []);
});

test('rejects unknown excluded services instead of starting everything', () => {
  assert.throws(() => excludeServices(['postgres'], ['notifcations']), /Unknown service/);
});

test('parses comma-separated service lists', () => {
  assert.deepEqual(parseServiceList(' notifications, event-service ,,'), [
    'notifications',
    'event-service',
  ]);
  assert.deepEqual(parseServiceList(undefined), []);
});
