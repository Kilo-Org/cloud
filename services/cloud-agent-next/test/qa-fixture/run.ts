#!/usr/bin/env bun
/**
 * QA-only replay for the T-230 publication telemetry.
 *
 * It starts the test-only Worker (test/qa-fixture/wrangler.qa.jsonc), prepares two
 * code-review routes through the fake credential broker, connects the real
 * wrapper turn manager to the live Sandbox DO, runs the real publisher against
 * a loopback mock for the verified case, and checks the DO log fields and the
 * session events the DO forwarded.
 *
 * This file is not part of the deployed Worker. The production entry stays
 * src/index.ts and never references test/.
 *
 * Usage: `bun test/qa-fixture/run.ts` from services/cloud-agent-next.
 * Exit 0 prints two PASS lines; a failure prints FAIL reasons and exits 1.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  controlPlaneWrapperFrameSchema,
  type ControlPlanePromptPayload,
  type ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import {
  REVIEW_PUBLICATION_HEADER,
  REVIEW_PUBLICATION_VERSION,
  REVIEW_EXPECTED_HEAD_HEADER,
  REVIEW_EXPECTED_HEAD_VERSION,
  WORKTREE_RUNTIME_HEADER,
  WORKTREE_RUNTIME_VERSION,
} from '../../src/shared/control-plane-runtime-contract.js';
import type { Harness } from '../../wrapper/src/control-plane/harness.js';
import { runtimeKey } from '../../wrapper/src/control-plane/prepare.js';
import { createTurnManager, type TurnKiloRuntime } from '../../wrapper/src/control-plane/turn.js';
import { startMockGitHub, type MockGitHub } from './mock-github.js';

const PORT = Number(process.env.QA_FIXTURE_PORT ?? (await freePort()));
const BASE = `http://127.0.0.1:${PORT}`;
const SERVICE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WRAPPER_MCP = path.join(SERVICE_DIR, 'wrapper/src/github-review-publish-mcp.ts');
const REVIEW_TARGET = {
  repo: 'acme/widgets',
  pullRequestNumber: 42,
  appType: 'standard' as const,
  botUserId: '9001',
};
const SESSION_TIMERS = {
  heartbeatIntervalMs: 1000,
  heartbeatAckTimeoutMs: 3000,
  heartbeatNegotiationMs: 100,
  cloneMs: 1000,
  restoreMs: 1000,
  captureMs: 1000,
  kiloRuntimeStartMs: 1000,
  kiloSessionMs: 1000,
  sseSilenceMs: 1000,
  healthRequestMs: 1000,
  sseReconnectLimit: 6,
  sseReconnectWindowMs: 1000,
  kiloRestartLimit: 3,
  kiloRestartWindowMs: 1000,
  noProgressMs: 20 * 60_000,
  turnHardCapMs: CONTROL_PLANE_TIMERS.wrapper.turnHardCapMs,
  reconnectBackoffMinMs: 10,
  reconnectBackoffMaxMs: 100,
};

type CaseName = 'verified' | 'nocall';

type RunCase = {
  name: CaseName;
  sandboxId: string;
  sessionId: string;
  kiloSessionId: string;
  events: ControlPlaneWrapperFrame[];
  forwarded: Array<{ type?: string }>;
};

const b64url = (value: string): string =>
  btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const runtimeAuthorizedKiloToken = (): string => {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ runtimeAuthorization: { id: 'ra_qa' } }));
  return `${header}.${payload}.sig`;
};
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address !== null && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function makeCase(name: CaseName): RunCase {
  return {
    name,
    sandboxId: `sbx__qa_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    sessionId: `workspace_${crypto.randomUUID()}`,
    kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    events: [],
    forwarded: [],
  };
}

function prepareInput(run: RunCase) {
  return {
    spec: {
      sessionId: run.sessionId,
      kiloSessionId: run.kiloSessionId,
      directory: `/workspace/${run.sessionId}`,
      attemptId: `attempt-${crypto.randomUUID()}`,
    },
    credentials: {
      userId: 'user_qa',
      kiloSessionId: run.kiloSessionId,
      kiloToken: runtimeAuthorizedKiloToken(),
      repository: { type: 'github' as const, repo: REVIEW_TARGET.repo, pullRequestNumber: 42 },
      createdOnPlatform: 'code-review',
      scopeId: run.sessionId,
    },
  };
}

function stopWorker(
  child: ChildProcessWithoutNullStreams,
  signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'
) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

async function cleanupWorker(
  child: ChildProcessWithoutNullStreams,
  persist: string
): Promise<void> {
  stopWorker(child);
  await wait(500);
  stopWorker(child, 'SIGKILL');
  rmSync(persist, { recursive: true, force: true });
}

async function startWorker(): Promise<{
  child: ChildProcessWithoutNullStreams;
  logs: string[];
  persist: string;
}> {
  const persist = mkdtempSync(path.join(os.tmpdir(), 'qa-fixture-wrangler-'));
  const child = spawn(
    'pnpm',
    [
      'exec',
      'wrangler',
      'dev',
      '--config',
      'test/qa-fixture/wrangler.qa.jsonc',
      '--port',
      String(PORT),
      '--persist-to',
      persist,
    ],
    { cwd: SERVICE_DIR, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
  );
  const logs: string[] = [];
  child.stdout.on('data', chunk => logs.push(String(chunk)));
  child.stderr.on('data', chunk => logs.push(String(chunk)));
  try {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        const response = await fetch(`${BASE}/qa/health`);
        const health = await response.json<{ fixture?: string }>();
        if (health.fixture === 't230-publication-replay') return { child, logs, persist };
      } catch {
        // Not ready.
      }
      await wait(500);
    }
    throw new Error(`QA Worker did not start:\n${logs.join('')}`);
  } catch (error) {
    await cleanupWorker(child, persist);
    throw error;
  }
}

async function prepareRun(run: RunCase): Promise<{ credential: string; allocationId: string }> {
  const prepared = await (
    await fetch(`${BASE}/qa/prepare`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sandboxId: run.sandboxId, input: prepareInput(run) }),
    })
  ).json<{ view: unknown; launchEnv: Record<string, string> | null }>();
  if (prepared.launchEnv === null) throw new Error(`${run.name}: provider launch env missing`);
  const credential = prepared.launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = prepared.launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (credential === undefined || allocationId === undefined)
    throw new Error(`${run.name}: launch identity missing`);
  return { credential, allocationId };
}

async function connectWrapper(
  sandboxId: string,
  credential: string,
  allocationId: string
): Promise<{
  socket: WebSocket;
  next: () => Promise<ControlPlaneWrapperFrame | null>;
  send: (frame: ControlPlaneWrapperFrame) => void;
}> {
  const socket = new WebSocket(
    `ws://127.0.0.1:${PORT}/sandbox-control-v2/${encodeURIComponent(sandboxId)}`,
    {
      headers: {
        Authorization: `Bearer ${credential}`,
        [WORKTREE_RUNTIME_HEADER]: WORKTREE_RUNTIME_VERSION,
        [REVIEW_PUBLICATION_HEADER]: REVIEW_PUBLICATION_VERSION,
        [REVIEW_EXPECTED_HEAD_HEADER]: REVIEW_EXPECTED_HEAD_VERSION,
      },
    }
  );
  const queue: ControlPlaneWrapperFrame[] = [];
  const waiters: Array<(frame: ControlPlaneWrapperFrame | null) => void> = [];
  socket.addEventListener('message', event => {
    const text = typeof event.data === 'string' ? event.data : '';
    const frame = controlPlaneWrapperFrameSchema.parse(JSON.parse(text));
    const waiter = waiters.shift();
    if (waiter) waiter(frame);
    else queue.push(frame);
  });
  socket.addEventListener('close', () => {
    for (const waiter of waiters.splice(0)) waiter(null);
  });
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', () => reject(new Error('wrapper socket failed')), {
      once: true,
    });
  });
  const next = () =>
    queue.length > 0
      ? Promise.resolve(queue.shift() ?? null)
      : new Promise<ControlPlaneWrapperFrame | null>(resolve => waiters.push(resolve));
  const send = (frame: ControlPlaneWrapperFrame) => socket.send(JSON.stringify(frame));
  send({
    type: 'hello',
    wrapperId: 'wr_qa',
    allocationId,
    protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
  });
  const welcome = await next();
  if (welcome?.type !== 'welcome') throw new Error(`unexpected welcome ${JSON.stringify(welcome)}`);
  return { socket, next, send };
}

function createFakeRuntime(
  spec: Extract<ControlPlaneWrapperFrame, { type: 'session.prepare' }>['spec'],
  onDispatch: (sessionId: string) => void
): { runtime: TurnKiloRuntime; submissions: Array<{ prompt?: string }> } {
  const submissions: Array<{ prompt?: string }> = [];
  const client = {
    submit: async (input: { sessionId: string; prompt?: string }) => {
      submissions.push(input);
      onDispatch(input.sessionId);
    },
    abort: async () => true,
    answerQuestion: async () => true,
    rejectQuestion: async () => true,
    listCommands: async () => ({ commands: [], dropped: 0, overLimit: false }),
  } as unknown as Harness;
  return {
    submissions,
    runtime: {
      nativeRuntimeId: 'rt_qa',
      directory: spec.directory,
      env: spec.env ?? {},
      client,
      ensure: async () => client,
      isSuspected: () => false,
      isRestarting: () => false,
      isUnavailable: () => false,
      isRetiredClient: () => false,
      sessionState: () => undefined,
      hasLiveTreeExecutions: () => undefined,
      liveTreeExecutions: () => undefined,
      refreshActivity: async () => {},
    },
  };
}

async function publishWithRealTool(mock: MockGitHub): Promise<string> {
  const child = spawn('bun', [WRAPPER_MCP], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      KILO_GITHUB_REVIEW_TARGET: JSON.stringify(REVIEW_TARGET),
      KILO_GITHUB_REVIEW_API_BASE: mock.url,
      GH_TOKEN: 'synthetic-fixture-token',
    },
  });
  const pending = new Map<
    number,
    {
      resolve: (message: { result?: unknown; error?: unknown }) => void;
      reject: (error: Error) => void;
    }
  >();
  let stderr = '';
  let failure: Error | null = null;
  const withStderr = (message: string) => {
    const detail = stderr.trim();
    return detail.length > 0 ? `${message}: ${detail}` : message;
  };
  const fail = (error: Error) => {
    if (failure !== null) return;
    failure = error;
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  child.on('error', error => {
    fail(new Error(withStderr(`publisher spawn error: ${error.message}`), { cause: error }));
  });
  child.stdin.on('error', error => {
    fail(new Error(withStderr(`publisher stdin error: ${error.message}`), { cause: error }));
  });
  child.on('close', (code, signal) => {
    fail(new Error(withStderr(`publisher exited (code=${code}, signal=${signal})`)));
  });
  const reader = createInterface({ input: child.stdout });
  reader.on('line', line => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message: { id?: number; result?: unknown; error?: unknown };
    try {
      message = JSON.parse(trimmed) as { id?: number; result?: unknown; error?: unknown };
    } catch (error) {
      fail(
        new Error(withStderr(`publisher emitted invalid JSON: ${trimmed}`), {
          cause: error,
        })
      );
      return;
    }
    if (message.id === undefined) return;
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    waiter.resolve(message);
  });
  const request = (id: number, method: string, params?: unknown) => {
    if (failure !== null) return Promise.reject(failure);
    return new Promise<{ result?: unknown; error?: unknown }>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  try {
    const initialized = await request(1, 'initialize', { protocolVersion: '2024-11-05' });
    if (initialized.error !== undefined) throw new Error('publisher initialize failed');
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`
    );
    const called = (
      await request(2, 'tools/call', {
        name: 'publish_review_summary',
        arguments: { body: '## Code Review Summary\n\n**Status:** No issues found.' },
      })
    ).result as { content?: Array<{ text?: string }>; isError?: boolean };
    if (called.isError === true) {
      throw new Error(`publisher error: ${called.content?.[0]?.text ?? 'no text'}`);
    }
    return called.content?.[0]?.text ?? '';
  } finally {
    reader.close();
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
  }
}

function kiloEvent(
  type: string,
  properties: Record<string, unknown>
): { type: string; properties: Record<string, unknown>; nativeRuntimeId: string } {
  return { type, properties, nativeRuntimeId: 'rt_qa' };
}

function assistantMessage(run: RunCase) {
  return kiloEvent('message.updated', {
    info: { sessionID: run.kiloSessionId, id: 'msg_qa', role: 'assistant' },
  });
}

function publicationPart(run: RunCase, output: string) {
  return kiloEvent('message.part.updated', {
    sessionID: run.kiloSessionId,
    part: {
      id: 'prt_qa_publication',
      messageID: 'msg_qa',
      sessionID: run.kiloSessionId,
      type: 'tool',
      callID: 'call_qa_publication',
      tool: 'code_review_publish_review_summary',
      state: { status: 'completed', output },
    },
  });
}

function textPart(run: RunCase, text: string) {
  return kiloEvent('message.part.updated', {
    sessionID: run.kiloSessionId,
    part: {
      id: 'prt_qa_text',
      messageID: 'msg_qa',
      sessionID: run.kiloSessionId,
      type: 'text',
      text,
    },
  });
}

function completedTurn(run: RunCase) {
  return kiloEvent('session.turn.close', { sessionID: run.kiloSessionId, reason: 'completed' });
}

async function runCase(run: RunCase, mock: MockGitHub): Promise<string | undefined> {
  const { credential, allocationId } = await prepareRun(run);
  const wrapper = await connectWrapper(run.sandboxId, credential, allocationId);
  const prepareFrame = await wrapper.next();
  if (prepareFrame?.type !== 'session.prepare') {
    throw new Error(`${run.name}: expected session.prepare, got ${JSON.stringify(prepareFrame)}`);
  }
  if (prepareFrame.spec.githubReviewTarget === undefined) {
    throw new Error(`${run.name}: target was not derived`);
  }
  wrapper.send({ type: 'session.ready', sessionId: run.sessionId });
  await wait(100);

  let dispatch: (sessionId: string) => void = () => {};
  const { runtime, submissions } = createFakeRuntime(prepareFrame.spec, sessionId =>
    dispatch(sessionId)
  );
  const manager = createTurnManager({
    timers: SESSION_TIMERS,
    emit: frame => {
      run.events.push(frame);
      wrapper.send(frame);
    },
    runtimes: { get: key => (key === runtimeKey(prepareFrame.spec) ? runtime : undefined) },
    materializeAttachments: async message => ({
      prompt: message.prompt,
      parts: message.parts,
    }),
  });
  dispatch = sessionId => {
    manager.observeKiloEvent(kiloEvent('session.turn.open', { sessionID: sessionId }));
  };
  manager.registerRoute(prepareFrame.spec);
  const payload: ControlPlanePromptPayload = {
    messageId: `m1-${run.name}`,
    turn: { type: 'prompt', prompt: 'Review the change.' },
    agent: { mode: 'code', model: 'test/model' },
  };
  manager.submit(run.sessionId, payload);
  for (let attempt = 0; attempt < 100 && submissions.length === 0; attempt += 1) await wait(20);
  if (submissions.length === 0) throw new Error(`${run.name}: the turn did not submit`);

  if (run.name === 'verified') {
    const verifiedOutput = await publishWithRealTool(mock);
    manager.observeKiloEvent(assistantMessage(run));
    manager.observeKiloEvent(publicationPart(run, verifiedOutput));
    manager.observeKiloEvent(completedTurn(run));
    run.forwarded = await waitForForwarded(run.sandboxId, run.sessionId, events =>
      events.some(event => event.type === 'message.part.updated')
    );
    wrapper.socket.close();
    return verifiedOutput;
  }

  manager.observeKiloEvent(assistantMessage(run));
  manager.observeKiloEvent(textPart(run, 'No findings.'));
  manager.observeKiloEvent(completedTurn(run));
  for (let attempt = 0; attempt < 100 && submissions.length < 2; attempt += 1) await wait(20);
  if (submissions.length < 2) throw new Error('nocall: the recovery prompt did not submit');
  manager.observeKiloEvent(assistantMessage(run));
  manager.observeKiloEvent(textPart(run, 'No findings.'));
  manager.observeKiloEvent(completedTurn(run));
  run.forwarded = await waitForForwarded(run.sandboxId, run.sessionId, events =>
    events.some(event => event.type === 'message.part.updated')
  );
  wrapper.socket.close();
  return undefined;
}

function parseResults(logText: string): Array<{
  sessionId?: string;
  signal?: string;
  recovery?: string;
  errorCode?: string;
}> {
  const lines = logText.split('\n');
  const results: Array<{
    sessionId?: string;
    signal?: string;
    recovery?: string;
    errorCode?: string;
  }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index]?.includes("event: 'code_review_github_publication_result'")) continue;
    let start = index;
    while (start >= 0 && lines[start]?.trim() !== '{') start -= 1;
    let end = index;
    while (end < lines.length && lines[end]?.trim() !== '}') end += 1;
    if (start < 0 || end >= lines.length) continue;
    const text = lines.slice(start, end + 1).join('\n');
    const field = (name: string) => new RegExp(`${name}: '([^']*)'`).exec(text)?.[1];
    results.push({
      ...(field('sessionId') === undefined ? {} : { sessionId: field('sessionId') }),
      ...(field('signal') === undefined ? {} : { signal: field('signal') }),
      ...(field('recovery') === undefined ? {} : { recovery: field('recovery') }),
      ...(field('errorCode') === undefined ? {} : { errorCode: field('errorCode') }),
    });
  }
  return results;
}

async function waitForForwarded(
  sandboxId: string,
  sessionId: string,
  predicate: (events: Array<{ type?: string }>) => boolean,
  timeoutMs = 5_000
): Promise<Array<{ type?: string }>> {
  const deadline = Date.now() + timeoutMs;
  let events: Array<{ type?: string }> = [];
  while (Date.now() < deadline) {
    events = (await forwardedEvents(sandboxId, sessionId)) as Array<{ type?: string }>;
    if (predicate(events)) return events;
    await wait(50);
  }
  return events;
}

async function forwardedEvents(sandboxId: string, sessionId: string): Promise<unknown[]> {
  const response = await (
    await fetch(
      `${BASE}/qa/events?sandboxId=${encodeURIComponent(sandboxId)}&sessionId=${encodeURIComponent(sessionId)}`
    )
  ).json<{ events?: unknown[] }>();
  return response.events ?? [];
}

const masked = (sessionId: string): string => `${sessionId.slice(0, 11)}…${sessionId.slice(-4)}`;

async function main(): Promise<void> {
  const { child, logs, persist } = await startWorker();
  let mock: MockGitHub | undefined;
  try {
    mock = await startMockGitHub({ botUserId: Number(REVIEW_TARGET.botUserId) });
    const verifiedRun = makeCase('verified');
    const verifiedOutput = await runCase(verifiedRun, mock);
    const noCallRun = makeCase('nocall');
    await runCase(noCallRun, mock);
    await wait(500);

    const results = parseResults(logs.join(''));
    const failures: string[] = [];
    const verifiedResults = results.filter(result => result.sessionId === verifiedRun.sessionId);
    if (verifiedResults.length !== 1) {
      failures.push(`verified: expected one result, got ${verifiedResults.length}`);
    } else if (
      verifiedResults[0]?.signal !== 'verified' ||
      verifiedResults[0]?.recovery !== 'sealed'
    ) {
      failures.push(`verified: got ${JSON.stringify(verifiedResults[0])}`);
    }
    const noCallResults = results.filter(result => result.sessionId === noCallRun.sessionId);
    if (
      noCallResults.length !== 2 ||
      noCallResults[0]?.signal !== 'absent' ||
      noCallResults[0]?.recovery !== 'prompted' ||
      noCallResults[1]?.signal !== 'absent' ||
      noCallResults[1]?.recovery !== 'sealed'
    ) {
      failures.push(`nocall: got ${JSON.stringify(noCallResults)}`);
    }
    for (const run of [verifiedRun, noCallRun]) {
      if (run.forwarded.some(event => event.type === 'review_publication_result')) {
        failures.push(`${run.name}: telemetry stayed in the forwarded batch`);
      }
      if (!run.forwarded.some(event => event.type === 'message.part.updated')) {
        failures.push(`${run.name}: normal output was not forwarded`);
      }
    }
    let commentId: number | undefined;
    if (verifiedOutput === undefined) failures.push('verified: publisher output missing');
    else {
      const parsed = JSON.parse(verifiedOutput) as { verified?: boolean; commentId?: number };
      if (parsed.verified !== true) failures.push('verified: publisher did not verify');
      commentId = parsed.commentId;
      if (mock.comments.length !== 1) failures.push('verified: mock did not store one comment');
      if (mock.comments[0]?.id !== commentId) failures.push('verified: comment id mismatch');
    }

    if (failures.length > 0) {
      for (const failure of failures) process.stderr.write(`FAIL ${failure}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      [
        `PASS verified session=${masked(verifiedRun.sessionId)} signal=verified recovery=sealed commentId=${commentId}`,
        `PASS nocall session=${masked(noCallRun.sessionId)} signal=absent recovery=prompted,sealed`,
      ].join('\n') + '\n'
    );
  } finally {
    try {
      await mock?.close();
    } finally {
      await cleanupWorker(child, persist);
    }
  }
}

await main();
