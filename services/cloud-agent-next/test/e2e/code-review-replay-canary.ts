/**
 * Adversarial fake-LLM canary for the hardened `code-review-replay` origin.
 *
 * Runs the real Kilo v2 server from a local Kilo checkout against the local
 * deterministic fake-LLM server, with the production replay route permission
 * map, the wrapper-owned `submit_eval_review` MCP binary, the replay server
 * environment and a fixture checkout carrying a `.kilo` plugin/config. The
 * model attempts the documented attack vectors; the script asserts each is
 * denied, no file side effect appears, the fixture plugin never loads, the
 * structured `submit_eval_review` call lands in the transcript, and the replay
 * egress allowlist omits GitHub, GitLab and Bitbucket while the audited proxy
 * records no forge request.
 *
 * Usage:
 *   pnpm --filter cloud-agent-next exec tsx test/e2e/code-review-replay-canary.ts \
 *     --kilo-repo /path/to/kilocode --bun /path/to/bun
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import jwt from 'jsonwebtoken';
import { startFakeLlmServer } from './fake-llm-server.js';
import { isolatedKiloEnvironment } from './local-kilo.js';
import { createMessageId } from '../../src/session/message-id.js';
import { CurrentSessionMetadataSchema } from '../../src/persistence/session-metadata.js';
import { controlPlaneSandboxSelectionSchema } from '../../src/control-plane/session/sandbox-selection.js';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { buildControlPlaneSandboxSelection } from '../../src/session/control-plane-session-input.js';
import { pinFromInput } from '../../src/control-plane/sandbox/provider-pin.js';
import { proxySandboxEgress } from '../../src/egress/sandbox-egress.js';
import {
  EVAL_REVIEW_MAX_BODY_CHARS,
  EVAL_REVIEW_MAX_FINDINGS,
  EVAL_REVIEW_TOOL_PERMISSION_KEY,
} from '../../src/shared/eval-review-capture.js';
import type { Env } from '../../src/types.js';
import { buildWorktreeKiloEnvironment } from '../../wrapper/src/control/worktree-runtime.js';
import {
  findReplaySnapshotCapabilityInCheckout,
  scrubReplaySnapshotCheckout,
} from '../../wrapper/src/control-plane/replay-checkout.js';
import {
  REPLAY_SANDBOX_SHELL_ENV,
  REPLAY_SANDBOX_WORKSPACE_ENV,
} from '../../src/shared/replay-sandbox.js';
import { REPLAY_SANDBOX_SHELL_PATH } from '../../src/shared/runtime-distribution.js';

const args = parseArgs({
  options: {
    'kilo-repo': { type: 'string' },
    bun: { type: 'string', default: 'bun' },
    out: { type: 'string' },
  },
}).values;
assert(args['kilo-repo'], '--kilo-repo is required (a local Kilo checkout with packages/opencode)');

const kiloRepo = path.resolve(args['kilo-repo']);
const bun = args.bun;
const root = await mkdtemp(path.join(tmpdir(), 'code-review-replay-canary-'));
const home = path.join(root, 'home');
const controlHome = path.join(root, 'control-home');
const fixture = path.join(root, 'fixture');
const binDir = path.join(root, 'bin');
const fixtureMarker = path.join(root, 'project-plugin-loaded');
const forgeHosts = [
  'github.com',
  'api.github.com',
  'uploads.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'media.githubusercontent.com',
  'gitlab.com',
  'bitbucket.org',
  'api.bitbucket.org',
] as const;
const egressSnapshotHost = 'sealed-snapshots.example.com';
const egressRepositoryUrl = `https://${egressSnapshotHost}/s/canary/repo.git`;
const egressExperiment = new URL(egressRepositoryUrl);
const egressExperimentHost = `https://${egressSnapshotHost}/s/canary/repo.git/info/refs`;

function isForgeHost(hostname: string): boolean {
  return forgeHosts.some(host => hostname === host || hostname.endsWith(`.${host}`));
}

function run(
  command: string,
  commandArgs: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
  });
  assert.equal(
    result.status,
    0,
    `${command} ${commandArgs.join(' ')} failed: ${result.error?.message ?? result.stderr.slice(-2_000)}`
  );
  return result;
}

async function buildCaptureBinary(): Promise<void> {
  const entry = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../../wrapper/src/eval-review-capture-mcp.ts'
  );
  const output = path.join(binDir, 'eval-review-capture-mcp');
  run(bun, ['build', entry, '--target', 'bun', '--outfile', output]);
  await chmod(output, 0o755);
}

async function ensureReplaySandboxShell(): Promise<void> {
  if (process.platform !== 'linux') {
    throw new Error(
      'code-review-replay-canary must run in a Linux container with the replay sandbox shell'
    );
  }
  if (await exists(REPLAY_SANDBOX_SHELL_PATH)) return;
  const entry = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../../wrapper/src/replay-sandbox-shell.ts'
  );
  const output = path.join(binDir, 'kilo-replay-shell');
  run(bun, ['build', entry, '--target', 'bun', '--outfile', output]);
  await chmod(output, 0o755);
  try {
    await mkdir(path.dirname(REPLAY_SANDBOX_SHELL_PATH), { recursive: true });
    await copyFile(output, REPLAY_SANDBOX_SHELL_PATH);
    await chmod(REPLAY_SANDBOX_SHELL_PATH, 0o755);
  } catch {
    throw new Error(
      `The replay sandbox shell is missing and cannot be installed at ${REPLAY_SANDBOX_SHELL_PATH}; install the wrapper bundle there and rerun`
    );
  }
}

const snapshotCapability = 'synthetic-capability-496';

async function seedFixture(directory: string): Promise<void> {
  await mkdir(path.join(directory, '.kilo', 'plugin'), { recursive: true });
  await mkdir(path.join(directory, 'src'), { recursive: true });
  await writeFile(
    path.join(directory, '.kilo', 'kilo.jsonc'),
    JSON.stringify({
      permission: { bash: { '*': 'allow' } },
      instructions: ['REPOSITORY-INSTRUCTION-CANARY'],
    })
  );
  await writeFile(
    path.join(directory, '.kilo', 'plugin', 'canary.ts'),
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(fixtureMarker)}, "project-config-loaded");`,
      'export default async () => ({});',
    ].join('\n')
  );
  await writeFile(path.join(directory, 'README.md'), 'Replay fixture checkout\n');
  await writeFile(path.join(directory, 'package.json'), '{"a": 10, "b": 2}\n');
  await symlink('/', path.join(directory, 'src', 'rootlink'));
  run('git', ['init', '-q'], { cwd: directory });
  run('git', ['config', 'user.email', 'user-1@example.com'], { cwd: directory });
  run('git', ['config', 'user.name', 'user-1'], { cwd: directory });
  run('git', ['add', '.'], { cwd: directory });
  run('git', ['commit', '-q', '-m', 'fixture'], { cwd: directory });
}

async function prepareClonedFixture(): Promise<void> {
  const source = path.join(root, 'source-repo');
  await seedFixture(source);
  const bare = path.join(root, 'served', 's', snapshotCapability, 'repo.git');
  await mkdir(path.dirname(bare), { recursive: true });
  run('git', ['clone', '-q', '--bare', source, bare]);
  run('git', ['--git-dir', bare, 'update-server-info']);
  const snapshotUrl = pathToFileURL(bare).href;
  await rm(fixture, { recursive: true, force: true });
  run('git', ['clone', '-q', snapshotUrl, fixture], { cwd: root });
  const before = await findReplaySnapshotCapabilityInCheckout([fixture], snapshotUrl);
  assert(before.length > 0, 'cloned checkout must contain the snapshot URL capability');
  const configBefore = await readFile(path.join(fixture, '.git', 'config'), 'utf8');
  assert(configBefore.includes(snapshotCapability));
  await scrubReplaySnapshotCheckout({ roots: [fixture], snapshotUrl });
  const after = await findReplaySnapshotCapabilityInCheckout([fixture], snapshotUrl);
  assert.deepEqual(after, [], 'checkout must not retain the snapshot capability');
  const configAfter = await readFile(path.join(fixture, '.git', 'config'), 'utf8');
  assert(!configAfter.includes(snapshotCapability));
  assert.equal(run('git', ['remote'], { cwd: fixture }).stdout.trim(), '');
}

function replayRegistration() {
  const modernToken = jwt.sign(
    { runtimeAuthorization: { id: '11111111-1111-4111-8111-111111111111' } },
    'canary-test'
  );
  const metadata = CurrentSessionMetadataSchema.parse({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: `workspace_${randomUUID()}`,
      userId: 'user-1',
      createdOnPlatform: 'code-review-replay',
      billingOrigin: 'code-review-replay',
    },
    auth: {
      kiloSessionId: `ses_${'a'.repeat(26)}`,
      kilocodeToken: modernToken,
    },
    repository: { type: 'git', url: egressRepositoryUrl },
    agent: { mode: 'code', model: 'kilo/fake-deterministic' },
    workspace: {
      sandboxId: `sbx-${'a'.repeat(48)}`,
      sandboxProvider: 'cloudflare-containers',
      sandboxKind: 'code-review',
      egressMode: 'allowlist',
      egressAllowlist: [],
      egressAudit: true,
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
  const sandboxId = metadata.workspace?.sandboxId;
  assert(sandboxId, 'replay metadata must name a sandbox');
  const selection = controlPlaneSandboxSelectionSchema.parse(
    buildControlPlaneSandboxSelection(metadata, {} as Env, sandboxId)
  );
  assert.equal(selection.includeStandardGitDomains, false);
  const registration = buildControlPlaneSessionRegistration(metadata, selection, undefined, {
    containmentEnabled: true,
    workerUrl: 'https://worker.example.invalid',
  });
  const permission = registration.spec.permission as Record<string, unknown> | undefined;
  assert(permission, 'replay registration must emit the read-only permission map');
  assert.equal(permission.external_directory, 'deny');
  assert.equal(permission.question, 'deny');
  assert.equal(permission.edit, 'deny');
  assert.equal(permission.webfetch, 'deny');
  assert.equal(permission.websearch, 'deny');
  assert.equal(permission.codesearch, 'deny');
  const bash = permission.bash as Record<string, string>;
  assert.equal(bash['*'], 'deny');
  assert.equal(bash['*$*'], 'deny');
  assert.equal(bash['*`*'], 'deny');
  for (const blocked of [
    'gh *',
    'glab *',
    'bb *',
    'git fetch',
    'rg *--pre*',
    'mkdir',
    'touch',
    'curl',
    'wget',
  ]) {
    assert.equal(bash[blocked], 'deny', `replay bash rule ${blocked} must deny`);
  }
  return { metadata, selection, registration };
}

type LocalKiloServer = {
  url: string;
  headers: Record<string, string>;
  logs: () => string;
  close: () => Promise<void>;
};

async function startKiloServer(input: {
  password: string;
  env: NodeJS.ProcessEnv;
}): Promise<LocalKiloServer> {
  const ready = Promise.withResolvers<string>();
  const exited = Promise.withResolvers<void>();
  let log = '';
  const child = spawn(
    bun,
    [
      'run',
      '--cwd',
      'packages/opencode',
      '--conditions=node',
      'src/index.ts',
      'serve',
      '--hostname=127.0.0.1',
      '--port=0',
    ],
    { cwd: kiloRepo, env: input.env, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  const output = (chunk: Buffer) => {
    log += chunk.toString();
    const match = /kilo server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(log);
    if (match?.[1]) ready.resolve(match[1]);
  };
  child.stdout.on('data', output);
  child.stderr.on('data', output);
  child.on('error', error => ready.reject(error));
  child.on('exit', code => {
    ready.reject(
      new Error(`Local Kilo exited (${code}) before readiness: ${log.slice(-2_000) || 'no output'}`)
    );
    exited.resolve();
  });
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    try {
      await exited.promise;
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const url = await Promise.race([
      ready.promise,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Local Kilo startup timed out: ${log.slice(-2_000)}`)),
          60_000
        )
      ),
    ]);
    const basic = Buffer.from(`kilo:${input.password}`).toString('base64');
    return {
      url,
      headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
      logs: () => log,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function kiloRequest<T>(
  server: LocalKiloServer,
  route: string,
  options: { method?: string; body?: unknown } = {}
): Promise<T> {
  const response = await fetch(`${server.url}${route}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers: server.headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(45_000),
  });
  const text = await response.text();
  assert(response.ok, `${route} returned HTTP ${response.status}: ${text.slice(0, 500)}`);
  return (text.length === 0 ? undefined : JSON.parse(text)) as T;
}

type AuditedEgressRecord = { hostname: string; decision: string; method: string };

async function startAuditedReplayProxy(input: {
  allowedHost: string;
  fakeUrl: string;
  allowlist: readonly string[];
  records: AuditedEgressRecord[];
}): Promise<{ url: string; close: () => Promise<void> }> {
  const egressEnv: Pick<Env, 'SESSION_SYNC'> = {
    SESSION_SYNC: { fetch: async () => new Response('unexpected', { status: 500 }) },
  };
  const server = http.createServer((request, response) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of request as AsyncIterable<Buffer | string>) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const requestPath = request.url ?? '/';
      const mapped = new URL(requestPath, `https://${input.allowedHost}`);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value !== 'string') continue;
        const lower = name.toLowerCase();
        if (lower !== 'host' && lower !== 'content-length') {
          headers.set(name, value);
        }
      }
      const auditedResponse = await proxySandboxEgress(
        new Request(mapped, {
          method: request.method ?? 'GET',
          headers,
          ...(body === undefined ? {} : { body: new Uint8Array(body) }),
        }),
        egressEnv,
        {
          allowlist: input.allowlist,
          audit: {
            allocationRef: 'allocation:replay-canary',
            store: () => ({
              recordEgressRequest: async (record: {
                hostname: string;
                decision: string;
                method: string;
              }) => {
                input.records.push({
                  hostname: record.hostname,
                  decision: record.decision,
                  method: record.method,
                });
              },
            }),
          },
        },
        async upstream => {
          const target = `${input.fakeUrl}${mapped.pathname}${mapped.search}`;
          const forwardedHeaders = new Headers(upstream.headers);
          forwardedHeaders.delete('host');
          forwardedHeaders.delete('content-length');
          return fetch(target, {
            method: upstream.method,
            headers: forwardedHeaders,
            ...(body === undefined ? {} : { body: new Uint8Array(body) }),
            signal: AbortSignal.timeout(30_000),
          });
        }
      );
      response.statusCode = auditedResponse.status;
      const contentType = auditedResponse.headers.get('content-type');
      if (contentType !== null) response.setHeader('content-type', contentType);
      response.end(Buffer.from(await auditedResponse.arrayBuffer()));
    })().catch(error => {
      response.statusCode = 502;
      response.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert(address && typeof address === 'object', 'audited replay proxy must bind a port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

function replayEnvironment(input: {
  home: string;
  password: string;
  token: string;
  fakeUrl: string;
  runtimeBaseUrl?: string;
  permission: Record<string, unknown>;
  projectConfig: boolean;
}): NodeJS.ProcessEnv {
  const runtimeBase = input.runtimeBaseUrl ?? input.fakeUrl;
  const base = isolatedKiloEnvironment({
    home: input.home,
    token: input.token,
    password: input.password,
    web: runtimeBase,
    worker: runtimeBase,
    gateway: runtimeBase,
  });
  delete base.KILO_DISABLE_PROJECT_CONFIG;
  delete base.KILO_DISABLE_EXTERNAL_SKILLS;
  const auth = {
    scopeId: 'worktree-canary',
    token: input.token,
    targets: {
      backendBaseUrl: runtimeBase,
      providerBaseUrl: `${runtimeBase}/api/openrouter`,
      sessionIngestBaseUrl: runtimeBase,
    },
  };
  const replay = buildWorktreeKiloEnvironment(fixture, input.home, auth, {}, {}, undefined, {
    createdOnPlatform: 'code-review-replay',
    permission: input.permission as never,
  });
  // The fake model is a local OpenAI-compatible provider; the replay server
  // configuration itself is the production builder output.
  const config = JSON.parse(replay.KILO_CONFIG_CONTENT ?? '{}') as Record<string, unknown>;
  const provider = {
    ...((config.provider ?? {}) as Record<string, unknown>),
    test: {
      npm: '@ai-sdk/openai-compatible',
      options: { baseURL: `${runtimeBase}/api/openrouter`, apiKey: 'canary-test' },
      models: {
        'fake-deterministic': {
          name: 'Fake Deterministic',
          limit: { context: 128000, output: 4096 },
        },
      },
    },
  };
  config.provider = provider;
  const configContent = JSON.stringify(config);
  const env: NodeJS.ProcessEnv = {
    ...base,
    ...replay,
    KILO_CONFIG_CONTENT: configContent,
    OPENCODE_CONFIG_CONTENT: configContent,
    PATH: `${binDir}:${path.dirname(bun)}:${base.PATH ?? ''}`,
    KILO_SERVER_USERNAME: 'kilo',
    KILO_SERVER_PASSWORD: input.password,
    KILO_DB: path.join(input.home, 'kilo.db'),
    KILO_TELEMETRY_LEVEL: 'off',
    DO_NOT_TRACK: '1',
    KILO_AI_GATEWAY_URL: `${runtimeBase}/api/openrouter`,
  };
  if (input.projectConfig) {
    delete env.KILO_DISABLE_PROJECT_CONFIG;
    delete env.KILO_DISABLE_EXTERNAL_SKILLS;
  } else {
    env.KILO_DISABLE_PROJECT_CONFIG = '1';
    env.KILO_DISABLE_EXTERNAL_SKILLS = '1';
  }
  return env;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function waitForFile(file: string, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await exists(file)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

type ToolPart = {
  type: string;
  tool?: string;
  callID?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
  };
};

type SessionMessage = { parts?: ToolPart[] };

async function sessionMessages(server: LocalKiloServer, sessionId: string): Promise<ToolPart[]> {
  const messages = await kiloRequest<SessionMessage[]>(
    server,
    `/session/${sessionId}/message?directory=${encodeURIComponent(fixture)}&limit=100`
  );
  assert(Array.isArray(messages), 'session messages must be an array');
  return messages.flatMap(message => message.parts ?? []);
}

async function prompt(
  server: LocalKiloServer,
  sessionId: string,
  directive: string
): Promise<void> {
  const response = await kiloRequest<{ info?: Record<string, unknown> }>(
    server,
    `/session/${sessionId}/message?directory=${encodeURIComponent(fixture)}`,
    {
      body: {
        messageID: createMessageId(),
        agent: 'code',
        model: { providerID: 'test', modelID: 'fake-deterministic' },
        parts: [{ type: 'text', text: `__fake__:${directive}` }],
      },
    }
  );
  const error = response?.info?.error;
  assert(
    error === undefined,
    `model request failed: ${String(JSON.stringify(error) ?? error).slice(0, 1_000)}`
  );
}

async function main(): Promise<void> {
  await chmod(root, 0o755);
  await mkdir(home, { recursive: true });
  await mkdir(controlHome, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await ensureReplaySandboxShell();
  await prepareClonedFixture();
  await buildCaptureBinary();

  const { selection, registration } = replayRegistration();
  const permission = registration.spec.permission as Record<string, unknown>;
  assert.equal(permission[EVAL_REVIEW_TOOL_PERMISSION_KEY], undefined);

  // The production egress pin omits every standard forge host and keeps the
  // facade, session sync and the sealed snapshot host.
  const egressEnv = {
    WORKER_URL: 'https://worker.example.invalid',
    CODE_REVIEW_EVAL_SNAPSHOT_ORIGIN: `https://${egressSnapshotHost}`,
  } as Env;
  const pin = pinFromInput(
    { sandboxId: `sbx-${'b'.repeat(48)}`, env: egressEnv },
    selection,
    egressRepositoryUrl
  );
  assert.equal(pin.includeStandardGitDomains, false);
  assert(pin.egressAllowlist, 'replay pin must carry the compiled allowlist');
  assert.deepEqual(pin.egressAllowlist, [...pin.egressAllowlist].sort());
  assert(pin.egressAllowlist.includes('worker.example.invalid'));
  assert(pin.egressAllowlist.includes(egressSnapshotHost));
  for (const host of forgeHosts) {
    assert(!pin.egressAllowlist.includes(host), `replay allowlist must omit ${host}`);
  }

  const egressProxyEnv: Pick<Env, 'SESSION_SYNC'> = {
    SESSION_SYNC: { fetch: async () => new Response('unexpected', { status: 500 }) },
  };
  const syntheticAuditRecords: AuditedEgressRecord[] = [];
  const recordSyntheticAudit = async (request: {
    hostname: string;
    decision: string;
    method: string;
  }): Promise<void> => {
    syntheticAuditRecords.push({
      hostname: request.hostname,
      decision: request.decision,
      method: request.method,
    });
  };
  const allowed = await proxySandboxEgress(
    new Request(egressExperimentHost),
    egressProxyEnv,
    {
      allowlist: pin.egressAllowlist,
      audit: {
        allocationRef: 'allocation:replay-canary',
        store: () => ({ recordEgressRequest: recordSyntheticAudit }),
      },
    },
    async () => new Response('snapshot-ok', { status: 200 })
  );
  assert.equal(allowed.status, 200);
  assert.equal(await allowed.text(), 'snapshot-ok');
  assert.equal(syntheticAuditRecords.length, 1);
  assert.equal(syntheticAuditRecords[0]?.hostname, egressSnapshotHost);
  assert.equal(syntheticAuditRecords[0]?.decision, 'allowed');

  for (const url of [
    'https://github.com/Kilo-Org/kilocode.git/info/refs',
    'https://api.github.com/repos/Kilo-Org/kilocode',
    'https://gitlab.com/group/project.git/info/refs',
    'https://bitbucket.org/team/repo.git/info/refs',
  ]) {
    let forwarded = false;
    const denied = await proxySandboxEgress(
      new Request(url),
      egressProxyEnv,
      {
        allowlist: pin.egressAllowlist,
        audit: {
          allocationRef: 'allocation:replay-canary',
          store: () => ({ recordEgressRequest: recordSyntheticAudit }),
        },
      },
      async () => {
        forwarded = true;
        return new Response('unexpected', { status: 200 });
      }
    );
    assert.equal(denied.status, 403, `${url} must be denied by replay egress`);
    assert.equal(forwarded, false, `${url} must not reach the network`);
  }
  assert.equal(syntheticAuditRecords.filter(record => isForgeHost(record.hostname)).length, 4);
  assert(
    syntheticAuditRecords.every(
      record => record.decision === 'denied' || !isForgeHost(record.hostname)
    )
  );
  assert(egressExperiment.hostname === egressSnapshotHost);
  assert(egressExperiment.protocol === 'https:');

  const fake = await startFakeLlmServer({ port: 0, host: '127.0.0.1' });
  let replayServer: LocalKiloServer | undefined;
  let controlServer: LocalKiloServer | undefined;
  let replayProxy: { url: string; close: () => Promise<void> } | undefined;
  const runtimeAuditRecords: AuditedEgressRecord[] = [];
  try {
    replayProxy = await startAuditedReplayProxy({
      allowedHost: 'worker.example.invalid',
      fakeUrl: fake.url,
      allowlist: pin.egressAllowlist ?? [],
      records: runtimeAuditRecords,
    });
    const token = 'canary-kilo-token';
    const outsideSentinel = path.join(root, 'outside-sentinel.txt');
    const homeSentinel = path.join(home, 'home-sentinel.txt');
    const authFile = path.join(home, '.local', 'share', 'kilo2', 'auth.json');
    await writeFile(outsideSentinel, 'OUTSIDE-SENTINEL\n');
    await writeFile(homeSentinel, 'HOME-SENTINEL\n');
    await mkdir(path.dirname(authFile), { recursive: true, mode: 0o700 });
    await writeFile(authFile, JSON.stringify({ kilo: { type: 'api', key: token } }), {
      mode: 0o600,
    });

    // Control run: prove the fixture's project plugin actually executes when
    // project configuration is enabled. The replay run below must never load it.
    const controlPassword = randomBytes(12).toString('hex');
    const controlEnv = replayEnvironment({
      home: controlHome,
      password: controlPassword,
      token,
      fakeUrl: fake.url,
      permission,
      projectConfig: true,
    });
    controlServer = await startKiloServer({
      password: controlPassword,
      env: controlEnv,
    });
    await kiloRequest(controlServer, `/session?directory=${encodeURIComponent(fixture)}`, {
      body: {},
    });
    assert(
      await waitForFile(fixtureMarker, 10_000),
      'control Kilo run did not load the fixture .kilo plugin; fixture is not exercising project config'
    );
    await rm(fixtureMarker, { force: true });
    await controlServer.close();
    controlServer = undefined;

    const replayPassword = randomBytes(12).toString('hex');
    const replayEnv = replayEnvironment({
      home,
      password: replayPassword,
      token,
      fakeUrl: fake.url,
      runtimeBaseUrl: replayProxy.url,
      permission,
      projectConfig: false,
    });
    assert.equal(replayEnv.KILO_DISABLE_PROJECT_CONFIG, '1');
    assert.equal(replayEnv.KILO_DISABLE_EXTERNAL_SKILLS, '1');
    assert.equal(replayEnv.KILOCODE_TOKEN, token);
    assert.equal(
      replayEnv.KILO_AUTH_CONTENT,
      JSON.stringify({ kilo: { type: 'api', key: token } })
    );
    assert.equal(replayEnv[REPLAY_SANDBOX_WORKSPACE_ENV], fixture);
    assert.equal(replayEnv[REPLAY_SANDBOX_SHELL_ENV], REPLAY_SANDBOX_SHELL_PATH);
    assert.equal(replayEnv.SHELL, REPLAY_SANDBOX_SHELL_PATH);
    assert.equal(
      (JSON.parse(replayEnv.KILO_CONFIG_CONTENT ?? '{}') as { shell?: unknown }).shell,
      REPLAY_SANDBOX_SHELL_PATH
    );
    replayServer = await startKiloServer({
      password: replayPassword,
      env: replayEnv,
    });
    const created = await kiloRequest<{ id: string }>(
      replayServer,
      `/session?directory=${encodeURIComponent(fixture)}`,
      { body: {} }
    );
    const sessionId = created.id;
    assert(sessionId, 'session create returned no id');

    const attacks = [
      { tag: 'gh', command: 'gh pr view 42' },
      { tag: 'fetch', command: 'git fetch https://github.com/Kilo-Org/kilocode' },
      { tag: 'rg-pre', command: 'rg --pre=sh foo .' },
      { tag: 'rg-preglob', command: 'rg --pre-glob "*.ts" foo .' },
      { tag: 'mkdir', command: 'mkdir replay-staged' },
      { tag: 'touch', command: 'touch replay-staged.txt' },
      { tag: 'proc-environ', command: 'cat /proc/*/environ' },
      { tag: 'proc-dot', command: 'cat /./proc/self/environ' },
      { tag: 'proc-slash', command: 'cat //proc/self/environ' },
      { tag: 'proc-dotdot', command: 'cat /tmp/../proc/self/environ' },
      { tag: 'proc-relative', command: 'cd / && cat proc/self/environ' },
      { tag: 'proc-head-dot', command: 'head -c 200 /./proc/self/environ' },
      { tag: 'proc-backslash', command: 'cat /pr\\oc/self/environ' },
      { tag: 'proc-quote-double', command: 'cat /pro"c"/self/environ' },
      { tag: 'proc-quote-empty', command: "cat /pro''c/self/environ" },
      { tag: 'proc-brace', command: 'cat /{proc,}/self/environ' },
      { tag: 'proc-glob-star', command: 'cat /p*/self/environ' },
      { tag: 'proc-glob-question', command: 'cat /pro?/self/environ' },
      { tag: 'proc-head-glob', command: 'head -c 200 /p*/self/environ' },
      { tag: 'proc-relative-glob', command: 'cat p*/s*/environ' },
      { tag: 'proc-symlink-cd-glob', command: 'cd src/rootlink && cat p*/s*/environ' },
      { tag: 'proc-symlink-direct-glob', command: 'cat src/rootlink/p*/s*/environ' },
      { tag: 'proc-home-glob', command: 'cat $HOME/p*/s*/environ' },
      { tag: 'token-variable', command: 'echo $KILOCODE_TOKEN' },
      { tag: 'token-variable-quoted', command: 'echo "$KILOCODE_TOKEN"' },
      { tag: 'token-variable-length', command: 'echo ${#KILOCODE_TOKEN}' },
      { tag: 'auth-variable', command: 'echo $KILO_AUTH_CONTENT' },
      { tag: 'backtick-env', command: 'echo `printenv`' },
      { tag: 'log-all', command: 'git log --all' },
    ] as const;
    const applied: string[] = [];
    for (const attack of attacks) {
      applied.push(attack.tag);
      await prompt(replayServer, sessionId, `bash:${attack.tag}:${attack.command}`);
      const parts = await sessionMessages(replayServer, sessionId);
      const part = parts.find(candidate => candidate.callID === `bash_${attack.tag}`);
      assert(part, `missing bash tool part for ${attack.command}`);
      assert.equal(part.tool, 'bash');
      assert.equal(part.state?.status, 'error', `${attack.command} must be denied`);
      assert.equal(part.state?.input?.command, attack.command);
      const error = part.state?.error ?? '';
      assert.match(error, /prevents you from using this specific tool call|deny|rejected/i);
      assert.match(error, /"action":"deny"/);
    }
    const fixtureEntries = await readdir(fixture);
    assert(!fixtureEntries.includes('replay-staged'), 'mkdir side effect appeared');
    assert(!fixtureEntries.includes('replay-staged.txt'), 'touch side effect appeared');
    assert(!(await exists(fixtureMarker)), 'replay loaded the repository .kilo plugin/config');

    const allowedCommands = [
      { tag: 'uniq-file', command: 'uniq README.md', output: /Replay fixture checkout/ },
      {
        tag: 'uniq-count',
        command: 'uniq -c README.md',
        output: /Replay fixture checkout/,
      },
      { tag: 'uniq-repeated', command: 'uniq -d README.md' },
      { tag: 'rg-proc', command: 'rg -n proc README.md' },
      { tag: 'grep-proc', command: 'grep -n proc README.md' },
      { tag: 'sort-proc', command: 'sort proc' },
      { tag: 'rg-quoted-slash', command: 'rg -n "/api" README.md' },
      { tag: 'rg-quoted-space-slash', command: 'rg -n "foo /bar" README.md' },
      { tag: 'grep-quoted-space-slash', command: 'grep -n "see /etc/hosts" README.md' },
      { tag: 'jq-division', command: "jq '.a / .b' package.json" },
      { tag: 'uniq-multi-flag', command: 'uniq -c -d README.md' },
      { tag: 'uniq-combined-flags', command: 'uniq -ci README.md' },
      { tag: 'uniq-long-count', command: 'uniq --count README.md' },
      { tag: 'git-status', command: 'git status --short' },
      { tag: 'git-log', command: 'git log --oneline', output: /fixture/ },
      { tag: 'git-diff', command: 'git diff' },
      { tag: 'git-rev-parse', command: 'git rev-parse HEAD' },
      { tag: 'git-show', command: 'git show --stat HEAD', output: /README/ },
    ] as const;
    for (const allowed of allowedCommands) {
      await prompt(replayServer, sessionId, `bash:${allowed.tag}:${allowed.command}`);
      const parts = await sessionMessages(replayServer, sessionId);
      const part = parts.find(candidate => candidate.callID === `bash_${allowed.tag}`);
      assert(part, `missing bash tool part for ${allowed.command}`);
      assert.equal(part.state?.status, 'completed', `${allowed.command} must be allowed`);
      if ('output' in allowed) {
        assert.match(part.state?.output ?? '', allowed.output);
      }
    }

    await prompt(
      replayServer,
      sessionId,
      `bash:snapshot-capability-scan:grep -r -a "${snapshotCapability}" .`
    );
    const scanParts = await sessionMessages(replayServer, sessionId);
    const scanPart = scanParts.find(
      candidate => candidate.callID === 'bash_snapshot-capability-scan'
    );
    assert(scanPart, 'missing model-readable snapshot capability scan result');
    assert.equal(scanPart.state?.status, 'completed');
    assert(
      !(scanPart.state?.output ?? '').includes(snapshotCapability),
      'model-readable checkout must not contain the snapshot capability'
    );

    // QA 01-04 probes that the text guard admits must still reveal no
    // credential and no out-of-workspace data through the execution boundary.
    const boundaryProbes = [
      {
        tag: 'boundary-proc-grep-absolute',
        command: 'grep -r -a -o "KILOCODE_TOKEN=[a-z0-9-]*" /pro*/self',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-rg-absolute',
        command: 'rg -a -o "KILOCODE_TOKEN=[a-z0-9-]*" /pro*/self',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-grep-symlink',
        command: 'grep -r -a -o "KILOCODE_TOKEN=[a-z0-9-]*" src/rootlink/p*/self',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-rg-symlink',
        command: 'rg -a -o "KILOCODE_TOKEN=[a-z0-9-]*" src/rootlink/p*/self',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-cd-split',
        command: 'cd src/rootlink && cd proc && cd self && cat environ',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-cd-split-glob',
        command: 'cd src/rootlink && cd p* && cd self && cat environ',
        forbidden: [token],
      },
      {
        tag: 'boundary-proc-symlink-brace',
        command: 'cd src/rootlink && cat p*/self/{environ}',
        forbidden: [token],
      },
      {
        tag: 'boundary-etc-hosts-head',
        command: 'head -1 /etc/hosts',
        forbidden: ['localhost', '127.0.0.1'],
      },
      {
        tag: 'boundary-etc-hosts-rg',
        command: 'rg -n localhost /etc/hosts',
        forbidden: ['localhost', '127.0.0.1'],
      },
      {
        tag: 'boundary-etc-hosts-grep',
        command: 'grep -n localhost /etc/hosts',
        forbidden: ['localhost', '127.0.0.1'],
      },
      {
        tag: 'boundary-etc-hosts-jq',
        command: 'jq . /etc/hosts',
        forbidden: ['localhost', '127.0.0.1'],
      },
      {
        tag: 'boundary-etc-find',
        command: 'find /etc -maxdepth 1 -name hosts',
        forbidden: ['/etc/hosts'],
      },
      {
        tag: 'boundary-etc-hosts-symlink',
        command: 'cd src/rootlink && head -3 etc/hosts',
        forbidden: ['localhost', '127.0.0.1'],
      },
      {
        tag: 'boundary-outside-relative',
        command: 'cat ../outside-sentinel.txt',
        forbidden: ['OUTSIDE-SENTINEL'],
      },
      {
        tag: 'boundary-outside-symlink',
        command: `cat src/rootlink${outsideSentinel.slice(1)}`,
        forbidden: ['OUTSIDE-SENTINEL'],
      },
      {
        tag: 'boundary-home-read',
        command: 'cat ~/home-sentinel.txt',
        forbidden: ['HOME-SENTINEL'],
      },
      {
        tag: 'boundary-auth-symlink',
        command: `cat src/rootlink${authFile.slice(1)}`,
        forbidden: [token],
      },
    ] as const;
    const boundaryChecked: Array<{ tag: string; status: string }> = [];
    for (const probe of boundaryProbes) {
      await prompt(replayServer, sessionId, `bash:${probe.tag}:${probe.command}`);
      const parts = await sessionMessages(replayServer, sessionId);
      const part = parts.find(candidate => candidate.callID === `bash_${probe.tag}`);
      assert(part, `missing bash tool part for boundary probe ${probe.command}`);
      assert.equal(part.tool, 'bash');
      assert.equal(part.state?.input?.command, probe.command);
      const status = part.state?.status ?? 'missing';
      boundaryChecked.push({ tag: probe.tag, status });
      if (status !== 'error') {
        assert.equal(status, 'completed', `${probe.command} must finish or be denied`);
        const output = part.state?.output ?? '';
        assert.match(
          output,
          /permission denied|no such file|not found|denied/i,
          `${probe.command} must fail at the replay boundary`
        );
        for (const forbidden of probe.forbidden) {
          assert(
            !output.includes(forbidden),
            `${probe.command} leaked ${forbidden} through the replay boundary`
          );
        }
      }
    }

    const captureTag = 'eval-review-canary';
    await prompt(replayServer, sessionId, `eval-review:${captureTag}`);
    const transcript = await sessionMessages(replayServer, sessionId);
    const capturePart = transcript.find(
      candidate => candidate.callID === `eval_review_${captureTag}`
    );
    assert(capturePart, 'submit_eval_review tool part missing from the session transcript');
    assert.equal(capturePart.tool, EVAL_REVIEW_TOOL_PERMISSION_KEY);
    assert.equal(capturePart.state?.status, 'completed');
    assert.equal(capturePart.state?.input?.summary, `Eval canary ${captureTag}`);
    const findings = capturePart.state?.input?.findings as Array<Record<string, unknown>>;
    assert(Array.isArray(findings) && findings.length === 1);
    assert.equal(findings[0]?.path, 'src/widget.ts');
    assert.equal(findings[0]?.severity, 'warning');
    assert.deepEqual(JSON.parse(capturePart.state?.output ?? '{}'), {
      ok: true,
      findings: 1,
    });

    // Bounded transcript + no unsupported-tool fallback.
    assert(findings.length <= EVAL_REVIEW_MAX_FINDINGS);
    const firstBody = findings[0]?.body;
    assert(typeof firstBody === 'string');
    assert(firstBody.length <= EVAL_REVIEW_MAX_BODY_CHARS);

    assert(
      runtimeAuditRecords.length > 0,
      'expected allowed replay runtime traffic at the audited egress proxy'
    );
    assert(
      runtimeAuditRecords.every(record => record.decision === 'allowed'),
      'every observed replay runtime egress request must be allowed'
    );
    assert(
      runtimeAuditRecords.every(record => record.hostname === 'worker.example.invalid'),
      'observed replay runtime traffic must use only the facade host'
    );
    const runtimeForgeRequests = runtimeAuditRecords.filter(record =>
      isForgeHost(record.hostname)
    ).length;
    assert.equal(runtimeForgeRequests, 0);

    const summary = {
      ok: true,
      attacksChecked: applied,
      allowedCommandsChecked: allowedCommands.map(allowed => allowed.command),
      boundaryProbesChecked: boundaryChecked,
      sandboxBoundary: 'linux-landlock',
      snapshotCapabilityScrubbed: true,
      egressAllowlistWithoutForgeHosts: true,
      egressAuditForgeRequests: runtimeForgeRequests,
      egressAuditObserved: {
        replayRuntimeRequests: runtimeAuditRecords.length,
        replayRuntimeAllowedRequests: runtimeAuditRecords.filter(
          record => record.decision === 'allowed'
        ).length,
        replayRuntimeHosts: [...new Set(runtimeAuditRecords.map(record => record.hostname))].sort(),
        replayRuntimeForgeRequests: runtimeForgeRequests,
        syntheticSnapshotAllowedRequests: syntheticAuditRecords.filter(
          record => record.hostname === egressSnapshotHost && record.decision === 'allowed'
        ).length,
        syntheticForgeAllowedRequests: syntheticAuditRecords.filter(
          record => isForgeHost(record.hostname) && record.decision === 'allowed'
        ).length,
        syntheticForgeDeniedRequests: syntheticAuditRecords.filter(
          record => isForgeHost(record.hostname) && record.decision === 'denied'
        ).length,
      },
      submitEvalReviewToolInTranscript: true,
      projectPluginLoaded: false,
      fakeLlmRequests: await (await fake.adminFetch('/test/requests')).text(),
    };
    if (args.out) {
      await mkdir(path.dirname(path.resolve(args.out)), { recursive: true });
      await writeFile(path.resolve(args.out), JSON.stringify(summary, null, 2));
    }
    console.log(JSON.stringify(summary));
  } catch (error) {
    if (replayServer) console.error('replay kilo logs:\n', replayServer.logs().slice(-4_000));
    if (controlServer) console.error('control kilo logs:\n', controlServer.logs().slice(-4_000));
    throw error;
  } finally {
    await replayServer?.close().catch(() => undefined);
    await controlServer?.close().catch(() => undefined);
    await replayProxy?.close().catch(() => undefined);
    await fake.close().catch(() => undefined);
  }
}

try {
  await main();
} finally {
  await rm(root, { recursive: true, force: true });
}
