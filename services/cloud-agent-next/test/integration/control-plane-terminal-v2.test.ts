import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { controlPlaneMessages } from '../../src/control-plane/session/sqlite-schema.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  routes as routesTable,
  scopeGrants as scopeGrantsTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlanePromptPayload,
  type ControlPlaneWrapperFrame,
} from '../../src/shared/control-plane-protocol.js';
import type {
  ProviderAdapter,
  ProviderCreateIntent,
  StopResult,
} from '../../src/sandbox-control/provider.js';
import {
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { installFakeRuntimeProxyPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_term';
const ORG_ID = 'org_term';
const WRAPPER_ID = 'wr_terminal';
// Half the integration wait budget, so a dropped readiness frame is retried
// while a genuinely stuck route still fails within the normal timeout.
const ROUTE_READY_RETRY_MS = 5_000;

type FakeProvider = { adapter: ProviderAdapter; launchEnvs: Record<string, string>[] };

function newSessionId(): string {
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function metadata(input: { sessionId: string; kiloSessionId: string; sandboxId: string }) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
    agent: { mode: 'code', model: 'test/model' },
    repository: { type: 'github', repo: 'acme/widgets', upstreamBranch: 'main' },
    workspace: {
      branchName: 'kilo/b10t',
      sandboxId: input.sandboxId,
      sandboxProvider: 'cloudflare-containers',
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(id: string): ControlPlanePromptPayload {
  return {
    messageId: id,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

function createFakeProvider(): FakeProvider {
  const provider: FakeProvider = { adapter: null as unknown as ProviderAdapter, launchEnvs: [] };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent: ProviderCreateIntent) {
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

async function injectProvider(
  sandboxId: string,
  provider: FakeProvider
): Promise<DurableObjectStub<SandboxControlV2>> {
  const stub = sandboxes.getByName(sandboxId);
  const broker = createFakeCredentialBroker();
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL: 'https://control.test',
      KILOCODE_BACKEND_BASE_URL: 'https://control.test',
      KILO_OPENROUTER_BASE: 'https://control.test',
      KILO_SESSION_INGEST_URL: 'https://control.test',
    });
    installFakeRuntimeProxyPeer(instance);
    Object.assign(instance, {
      createProviderAdapter: () => provider.adapter,
      provider: provider.adapter,
    });
  });
  return stub;
}

function launchIdentity(provider: FakeProvider): { credential: string; allocationId: string } {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

async function connectAndHello(
  provider: FakeProvider,
  sandboxId: string,
  wrapperId: string
): Promise<FakeWrapper> {
  const { credential, allocationId } = launchIdentity(provider);
  const wrapper = await FakeWrapper.connect({ sandboxId, credential });
  const reply = await wrapper.hello({ wrapperId, allocationId });
  expect(reply).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });
  return wrapper;
}

async function awaitFrame<T extends ControlPlaneWrapperFrame['type']>(
  wrapper: FakeWrapper,
  type: T
): Promise<Extract<ControlPlaneWrapperFrame, { type: T }>> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const frame = await wrapper.next();
    if (frame === null) throw new Error('wrapper socket closed');
    if (frame.type === type) return frame as Extract<ControlPlaneWrapperFrame, { type: T }>;
  }
  throw new Error(`did not receive a ${type} frame`);
}

function sessionInput(sessionId: string) {
  return { sessionId, kiloSessionId: kiloSessionId(), directory: `/workspace/${sessionId}` };
}

function pty(id: string, cwd: string) {
  return {
    id,
    title: 'Terminal',
    command: '/bin/sh',
    args: [],
    cwd,
    status: 'running' as const,
    pid: 1234,
  };
}

async function startTerminalSandbox(): Promise<{
  sandboxId: string;
  stub: DurableObjectStub<SandboxControlV2>;
  provider: FakeProvider;
  wrapper: FakeWrapper;
}> {
  const sandboxId = await generateSandboxId(newSessionId());
  const provider = createFakeProvider();
  const stub = await injectProvider(sandboxId, provider);
  await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const wrapper = await connectAndHello(provider, sandboxId, WRAPPER_ID);
  return { sandboxId, stub, provider, wrapper };
}

afterEach(async () => {
  await reset();
});

describe('control-plane terminals on the Sandbox DO (B10)', () => {
  it('forwards create/resize/close/connect and returns each wrapper result', async () => {
    const { stub, wrapper } = await startTerminalSandbox();
    const session = sessionInput('workspace_term');

    const created = stub.terminal({
      operation: 'create',
      session,
      payload: { operationId: crypto.randomUUID(), cols: 120, rows: 40 },
    });
    const createFrame = await awaitFrame(wrapper, 'terminal.create');
    expect(createFrame.session).toEqual(session);
    wrapper.send({
      type: 'terminal.result',
      requestId: createFrame.requestId,
      ok: true,
      result: { pty: pty('pty_1', session.directory) },
    });
    await expect(created).resolves.toMatchObject({ ok: true, result: { pty: { id: 'pty_1' } } });

    const resized = stub.terminal({
      operation: 'resize',
      session,
      payload: { ptyId: 'pty_1', cols: 80, rows: 24 },
    });
    const resizeFrame = await awaitFrame(wrapper, 'terminal.resize');
    expect(resizeFrame.payload).toEqual({ ptyId: 'pty_1', cols: 80, rows: 24 });
    wrapper.send({
      type: 'terminal.result',
      requestId: resizeFrame.requestId,
      ok: true,
      result: { pty: pty('pty_1', session.directory) },
    });
    await expect(resized).resolves.toMatchObject({ ok: true });

    const connected = stub.terminal({
      operation: 'connect',
      session,
      payload: {
        ownerId: USER_ID,
        ptyId: 'pty_1',
        bridgeGeneration: crypto.randomUUID(),
        capability: 'a'.repeat(64),
      },
    });
    const connectFrame = await awaitFrame(wrapper, 'terminal.connect');
    wrapper.send({
      type: 'terminal.result',
      requestId: connectFrame.requestId,
      ok: true,
      result: { connected: true },
    });
    await expect(connected).resolves.toEqual({ ok: true, result: { connected: true } });

    const closed = stub.terminal({ operation: 'close', session, payload: { ptyId: 'pty_1' } });
    const closeFrame = await awaitFrame(wrapper, 'terminal.close');
    wrapper.send({
      type: 'terminal.result',
      requestId: closeFrame.requestId,
      ok: true,
      result: { success: true },
    });
    await expect(closed).resolves.toEqual({ ok: true, result: { success: true } });
    wrapper.close();
  });

  it('returns a retryable not_ready when no wrapper is connected', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await injectProvider(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));

    await expect(
      stub.terminal({
        operation: 'create',
        session: sessionInput('workspace_none'),
        payload: { operationId: crypto.randomUUID() },
      })
    ).resolves.toMatchObject({ ok: false, error: { code: 'not_ready', retryable: true } });
  });

  it('settles a pending terminal request when the server closes the wrapper socket', async () => {
    const { stub, wrapper } = await startTerminalSandbox();
    const pending = stub.terminal({
      operation: 'create',
      session: sessionInput('workspace_close'),
      payload: { operationId: crypto.randomUUID() },
    });
    await awaitFrame(wrapper, 'terminal.create');

    // Simulate the server-side disconnect path (heartbeat expiry): the DO closes
    // the wrapper socket itself, so no `webSocketClose` callback runs.
    await runInDurableObject(stub, async instance => {
      await (
        instance as unknown as { runCloseSocket: (state: unknown) => Promise<void> }
      ).runCloseSocket(await instance.getAllocationState());
    });

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', retryable: true },
    });
  });

  it('settles pending requests during allocation policy closure', async () => {
    const { stub, wrapper } = await startTerminalSandbox();
    const pending = stub.terminal({
      operation: 'create',
      session: sessionInput('workspace_policy'),
      payload: { operationId: crypto.randomUUID() },
    });
    await awaitFrame(wrapper, 'terminal.create');
    await runInDurableObject(stub, (instance, state) => {
      Object.assign(instance, {
        readWrapperBillingBlock: async () => true,
        webSocketClose: async () => undefined,
      });
      for (const socket of state.getWebSockets()) {
        socket.serializeAttachment({ ...socket.deserializeAttachment(), billingCheckedAt: 0 });
      }
    });
    wrapper.heartbeat(true);
    expect(await wrapper.waitForClose()).toBe(4402);
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', retryable: true },
    });
  });
});

async function markRouteReady(
  sessionStub: DurableObjectStub<SandboxSessionV2>,
  wrapper: FakeWrapper,
  sessionId: string
): Promise<void> {
  const isRouteReady = async (): Promise<boolean> => {
    const snapshot = await sessionStub.getSession();
    return snapshot.type === 'found' && snapshot.route.state === 'ready';
  };
  // The first announce can reach the sandbox DO before it records this socket
  // as the current connection, and a frame from a superseded connection is
  // dropped without a reply. Announce once more after a shorter wait, so one
  // dropped frame does not fail a correct run while a stuck route still fails.
  wrapper.send({ type: 'session.ready', sessionId });
  try {
    await waitFor(async () => expect(await isRouteReady()).toBe(true), {
      timeout: ROUTE_READY_RETRY_MS,
    });
  } catch {
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => expect(await isRouteReady()).toBe(true));
  }
}

async function startTerminalSession(): Promise<{
  sessionId: string;
  sandboxId: string;
  sessionStub: DurableObjectStub<SandboxSessionV2>;
  wrapper: FakeWrapper;
}> {
  const sessionId = newSessionId();
  const sandboxId = await generateSandboxId(sessionId);
  const provider = createFakeProvider();
  await injectProvider(sandboxId, provider);
  const sessionStub = sessions.getByName(sessionDoName(USER_ID, sessionId));
  await runInDurableObject(sessionStub, instance => {
    Object.assign(instance, { checkTerminalAccess: async () => 'allowed' });
  });
  await sessionStub.createSessionWithInitialAdmission({
    metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
    message: promptPayload(messageId()),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
  const wrapper = await connectAndHello(provider, sandboxId, WRAPPER_ID);
  await awaitFrame(wrapper, 'session.prepare');
  await markRouteReady(sessionStub, wrapper, sessionId);
  return { sessionId, sandboxId, sessionStub, wrapper };
}

describe('control-plane terminals on the Session DO (B10)', () => {
  it('creates, resizes, connects and closes a terminal through the real DOs', async () => {
    const { sessionStub, wrapper } = await startTerminalSession();

    const create = sessionStub.terminalCreate({ operationId: crypto.randomUUID() });
    const createFrame = await awaitFrame(wrapper, 'terminal.create');
    const directory = createFrame.session.directory;
    wrapper.send({
      type: 'terminal.result',
      requestId: createFrame.requestId,
      ok: true,
      result: { pty: pty('pty_1', directory) },
    });
    await expect(create).resolves.toMatchObject({ success: true, data: { pty: { id: 'pty_1' } } });

    const resize = sessionStub.terminalResize({ ptyId: 'pty_1', cols: 80, rows: 24 });
    const resizeFrame = await awaitFrame(wrapper, 'terminal.resize');
    wrapper.send({
      type: 'terminal.result',
      requestId: resizeFrame.requestId,
      ok: true,
      result: { pty: pty('pty_1', directory) },
    });
    await expect(resize).resolves.toMatchObject({ success: true });

    const close = sessionStub.terminalClose({ ptyId: 'pty_1' });
    const closeFrame = await awaitFrame(wrapper, 'terminal.close');
    wrapper.send({
      type: 'terminal.result',
      requestId: closeFrame.requestId,
      ok: true,
      result: { success: true },
    });
    await expect(close).resolves.toMatchObject({ success: true, data: { success: true } });

    // The record is keyed by the V2 wrapper identity and marked ended.
    const record = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ wrapperId: string; state: string }>(`control_terminal:pty_1`)
    );
    expect(record).toMatchObject({ wrapperId: WRAPPER_ID, state: 'ended' });
    wrapper.close();
  });

  it('replays a terminal create idempotently without a second wrapper frame', async () => {
    const { sessionStub, wrapper } = await startTerminalSession();
    const operationId = crypto.randomUUID();

    const first = sessionStub.terminalCreate({ operationId });
    const frame = await awaitFrame(wrapper, 'terminal.create');
    wrapper.send({
      type: 'terminal.result',
      requestId: frame.requestId,
      ok: true,
      result: { pty: pty('pty_1', frame.session.directory) },
    });
    await expect(first).resolves.toMatchObject({ success: true });

    await expect(sessionStub.terminalCreate({ operationId })).resolves.toMatchObject({
      success: true,
      data: { pty: { id: 'pty_1' } },
    });
    // No second frame: the replay is answered from the completed operation.
    await expect(wrapper.next(200)).resolves.toBeNull();
    wrapper.close();
  });

  it('records a created terminal and its completion together', async () => {
    const { sessionStub, wrapper } = await startTerminalSession();
    const operationId = crypto.randomUUID();
    const create = sessionStub.terminalCreate({ operationId });
    const createFrame = await awaitFrame(wrapper, 'terminal.create');
    await runInDurableObject(sessionStub, (_instance, state) => {
      const storage: DurableObjectStorage = state.storage;
      const put = storage.put.bind(storage);
      let failed = false;
      Object.assign(storage, {
        put: (key: string, value: unknown) => {
          if (!failed && key.startsWith('control_terminal:')) {
            failed = true;
            return Promise.reject(new Error('storage unavailable'));
          }
          return put(key, value);
        },
      });
    });
    wrapper.send({
      type: 'terminal.result',
      requestId: createFrame.requestId,
      ok: true,
      result: { pty: pty('pty_failed', createFrame.session.directory) },
    });

    const closeFrame = await awaitFrame(wrapper, 'terminal.close');
    expect(closeFrame.payload).toEqual({ ptyId: 'pty_failed' });
    wrapper.send({
      type: 'terminal.result',
      requestId: closeFrame.requestId,
      ok: true,
      result: { success: true },
    });
    await expect(create).resolves.toEqual({ success: false, error: 'storage unavailable' });
    const keys = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.list({ prefix: 'control_terminal' })
    );
    expect([...keys.keys()]).toEqual([]);
    wrapper.close();
  });

  it('refuses a terminal before the route is ready', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    await injectProvider(sandboxId, provider);
    const sessionStub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    await sessionStub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));

    await expect(
      sessionStub.terminalCreate({ operationId: crypto.randomUUID() })
    ).resolves.toMatchObject({ success: false });
  });
});

describe('control-plane terminal bridge routing on the Session DO (B10)', () => {
  async function connectedTerminal() {
    const fixture = await startTerminalSession();
    const { sessionStub, wrapper } = fixture;
    const created = sessionStub.terminalCreate({ operationId: crypto.randomUUID() });
    const creation = await awaitFrame(wrapper, 'terminal.create');
    wrapper.send({
      type: 'terminal.result',
      requestId: creation.requestId,
      ok: true,
      result: { pty: pty('pty_1', creation.session.directory) },
    });
    await created;
    const connecting = sessionStub.fetch(
      new Request('https://control.test/terminal/browser?ptyId=pty_1', {
        headers: { Upgrade: 'websocket' },
      })
    );
    const connect = await awaitFrame(wrapper, 'terminal.connect');
    const reverse = await sessionStub.fetch(
      new Request('https://control.test/terminal/wrapper?ptyId=pty_1', {
        headers: { Upgrade: 'websocket', Authorization: `Bearer ${connect.payload.capability}` },
      })
    );
    const terminalSocket = reverse.webSocket;
    if (!terminalSocket) throw new Error('Terminal wrapper socket missing');
    terminalSocket.accept();
    wrapper.send({
      type: 'terminal.result',
      requestId: connect.requestId,
      ok: true,
      result: { connected: true },
    });
    const connected = await connecting;
    const browserSocket = connected.webSocket;
    if (!browserSocket) throw new Error('Terminal browser socket missing');
    browserSocket.accept();
    return { ...fixture, browserSocket, terminalSocket };
  }

  it('closes established terminal sockets and their PTY on organization revocation', async () => {
    const { sessionStub, wrapper, browserSocket, terminalSocket } = await connectedTerminal();
    const messages: unknown[] = [];
    terminalSocket.addEventListener('message', event => {
      messages.push(event.data);
    });
    browserSocket.send('authorized command');
    await waitFor(() => expect(messages).toEqual(['authorized command']));
    expect(await sessionStub.closeOrgStreams('another_org')).toBe(0);
    browserSocket.send('still authorized');
    await waitFor(() => expect(messages).toHaveLength(2));
    await runInDurableObject(sessionStub, instance => {
      Object.assign(instance, { checkTerminalAccess: async () => 'denied' });
    });
    const revoked = sessionStub.closeOrgStreams(ORG_ID);
    const close = await awaitFrame(wrapper, 'terminal.close');
    expect(close.payload.ptyId).toBe('pty_1');
    wrapper.send({
      type: 'terminal.result',
      requestId: close.requestId,
      ok: true,
      result: { success: true },
    });
    await revoked;
    await waitFor(() => expect(browserSocket.readyState).not.toBe(WebSocket.OPEN));
    expect(messages).toEqual(['authorized command', 'still authorized']);
    const record = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ state: string }>('control_terminal:pty_1')
    );
    expect(record?.state).toBe('ended');
    browserSocket.close();
    terminalSocket.close();
    wrapper.close();
  });

  it('revokes an established terminal through the alarm when removal notification is lost', async () => {
    const { sessionStub, wrapper, browserSocket, terminalSocket } = await connectedTerminal();
    await runInDurableObject(sessionStub, async (instance, state) => {
      Object.assign(instance, { checkTerminalAccess: async () => 'denied' });
      const lease = await state.storage.get<{ identity: string }>('terminal_authorization');
      if (!lease) throw new Error('Terminal authorization lease missing');
      await state.storage.put('terminal_authorization', {
        ...lease,
        authorizedUntil: Date.now() - 1,
        checkAt: Date.now() - 1,
      });
    });
    const alarm = runInDurableObject(sessionStub, instance => instance.alarm());
    const close = await awaitFrame(wrapper, 'terminal.close');
    wrapper.send({
      type: 'terminal.result',
      requestId: close.requestId,
      ok: true,
      result: { success: true },
    });
    await alarm;
    await waitFor(() => expect(browserSocket.readyState).not.toBe(WebSocket.OPEN));
    browserSocket.close();
    terminalSocket.close();
    wrapper.close();
  });

  it('ends a stale terminal and drops the authorization alarm when the sandbox is stopped', async () => {
    const { sessionStub, wrapper, browserSocket, terminalSocket } = await connectedTerminal();
    const peer = new FakeSandboxPeer();
    peer.allocationKind = 'stopped';
    await runInDurableObject(sessionStub, async instance => {
      instance.sandboxPeerFor = () => peer;
      await instance.alarm();
    });

    expect(
      await runInDurableObject(sessionStub, (_instance, state) =>
        state.storage.get<{ state: string }>('control_terminal:pty_1')
      )
    ).toMatchObject({ state: 'ended' });
    await waitFor(() => expect(browserSocket.readyState).not.toBe(WebSocket.OPEN));
    await waitFor(() => expect(terminalSocket.readyState).not.toBe(WebSocket.OPEN));
    // The stopped record no longer keeps the authorization alarm alive.
    expect(
      await runInDurableObject(sessionStub, instance =>
        Reflect.get(instance, 'terminals').nextAuthorizationCheckAt()
      )
    ).toBeNull();
    browserSocket.close();
    terminalSocket.close();
    wrapper.close();
  });

  it('answers the V2 terminal fetch paths and rejects non-terminal paths', async () => {
    const { sessionStub } = await startTerminalSession();

    const notUpgrade = await sessionStub.fetch(
      new Request('https://control.test/terminal/browser?ptyId=pty_1')
    );
    expect(notUpgrade.status).toBe(426);

    const unknownPty = await sessionStub.fetch(
      new Request('https://control.test/terminal/browser?ptyId=pty_missing', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(unknownPty.status).toBe(101);
    const missingSocket = unknownPty.webSocket;
    if (!missingSocket) throw new Error('Missing terminal browser socket');
    const missingClosed = closedWith(missingSocket);
    missingSocket.accept();
    await expect(missingClosed).resolves.toEqual({ code: 1000, reason: 'PTY session ended' });

    const wrapperNoAuth = await sessionStub.fetch(
      new Request('https://control.test/terminal/wrapper?ptyId=pty_1', {
        headers: { Upgrade: 'websocket' },
      })
    );
    expect(wrapperNoAuth.status).toBe(401);

    const notFound = await sessionStub.fetch(new Request('https://control.test/nope'));
    expect(notFound.status).toBe(404);
  });

  it('forwards a browser connect request to the wrapper before the reverse socket exists', async () => {
    const { sessionStub, wrapper } = await startTerminalSession();

    const created = sessionStub.terminalCreate({ operationId: crypto.randomUUID() });
    const createFrame = await awaitFrame(wrapper, 'terminal.create');
    wrapper.send({
      type: 'terminal.result',
      requestId: createFrame.requestId,
      ok: true,
      result: { pty: pty('pty_1', createFrame.session.directory) },
    });
    await created;

    const browser = sessionStub.fetch(
      new Request('https://control.test/terminal/browser?ptyId=pty_1', {
        headers: { Upgrade: 'websocket' },
      })
    );
    const connectFrame = await awaitFrame(wrapper, 'terminal.connect');
    expect(connectFrame.payload.ptyId).toBe('pty_1');
    wrapper.send({
      type: 'terminal.result',
      requestId: connectFrame.requestId,
      ok: true,
      result: { connected: true },
    });
    await expect(browser).resolves.toMatchObject({ status: 409 });
    wrapper.close();
  });
});

type ChannelClose = { code: number; reason: string };

function closedWith(socket: WebSocket): Promise<ChannelClose> {
  const { promise, resolve } = Promise.withResolvers<ChannelClose>();
  socket.addEventListener('close', event => {
    resolve({ code: event.code, reason: event.reason });
  });
  return promise;
}

/** The sandbox-side route row for one session, or null once it was released. */
async function readSandboxRoute(
  sandboxId: string,
  sessionId: string
): Promise<{ state: string } | null> {
  return runInDurableObject(sandboxes.getByName(sandboxId), async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
    return rows[0] === undefined ? null : { state: rows[0].state };
  });
}

/** Scope grants the sandbox still holds, so a release can be proven complete. */
function scopeGrantCount(sandboxId: string): Promise<number> {
  return runInDurableObject(
    sandboxes.getByName(sandboxId),
    (_instance, state) =>
      drizzle(state.storage, { logger: false }).select().from(scopeGrantsTable).all().length
  );
}

async function openBrowserTerminal(
  sessionStub: DurableObjectStub<SandboxSessionV2>,
  wrapper: FakeWrapper,
  ptyId = 'pty_1'
): Promise<{
  socket: WebSocket;
  closed: Promise<ChannelClose>;
  peerClosed: Promise<ChannelClose>;
}> {
  const created = sessionStub.terminalCreate({ operationId: crypto.randomUUID() });
  const createFrame = await awaitFrame(wrapper, 'terminal.create');
  wrapper.send({
    type: 'terminal.result',
    requestId: createFrame.requestId,
    ok: true,
    result: { pty: pty(ptyId, createFrame.session.directory) },
  });
  await created;

  const browserUpgrade = sessionStub.fetch(
    new Request(`https://control.test/terminal/browser?ptyId=${ptyId}`, {
      headers: { Upgrade: 'websocket' },
    })
  );
  const connectFrame = await awaitFrame(wrapper, 'terminal.connect');
  const wrapperUpgrade = await sessionStub.fetch(
    new Request(`https://control.test/terminal/wrapper?ptyId=${ptyId}`, {
      headers: {
        Upgrade: 'websocket',
        Authorization: `Bearer ${connectFrame.payload.capability}`,
      },
    })
  );
  expect(wrapperUpgrade.status).toBe(101);
  const peer = wrapperUpgrade.webSocket;
  if (!peer) throw new Error('Missing terminal wrapper socket');
  peer.accept();
  const peerClosed = closedWith(peer);
  wrapper.send({
    type: 'terminal.result',
    requestId: connectFrame.requestId,
    ok: true,
    result: { connected: true },
  });

  const browser = await browserUpgrade;
  expect(browser.status).toBe(101);
  const socket = browser.webSocket;
  if (!socket) throw new Error('Missing terminal browser socket');
  socket.accept();
  return { socket, closed: closedWith(socket), peerClosed };
}

async function openStreamSocket(
  sessionStub: DurableObjectStub<SandboxSessionV2>
): Promise<{ socket: WebSocket; closed: Promise<ChannelClose> }> {
  const response = await sessionStub.fetch(
    new Request('https://control.test/stream?replay=false', {
      headers: { Upgrade: 'websocket' },
    })
  );
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error('Missing stream socket');
  socket.accept();
  return { socket, closed: closedWith(socket) };
}

describe('control-plane session organization close on the Session DO', () => {
  it('releases the organization route even when terminal revocation fails', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    await runInDurableObject(sessionStub, instance => {
      const terminals = Reflect.get(instance, 'terminals');
      terminals.revoke = async () => {
        throw new Error('terminal storage unavailable');
      };
    });
    await expect(sessionStub.closeOrgStreams(ORG_ID)).resolves.toBe(0);
    expect(await readSandboxRoute(sandboxId, sessionId)).toBeNull();
    expect(await scopeGrantCount(sandboxId)).toBe(0);
    expect(await awaitFrame(wrapper, 'session.release')).toMatchObject({ sessionId });
    wrapper.close();
  });

  it('reports organization route release failures to the caller', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    const failure = await runInDurableObject(sessionStub, async instance => {
      const peer = new FakeSandboxPeer();
      peer.release = async () => {
        throw new Error('route release failed');
      };
      instance.sandboxPeerFor = () => peer;
      try {
        await instance.closeOrgStreams(ORG_ID);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : 'unknown';
      }
    });
    expect(failure).toBe('route release failed');
    expect(await readSandboxRoute(sandboxId, sessionId)).toEqual({ state: 'ready' });
    expect(await scopeGrantCount(sandboxId)).toBe(1);
    wrapper.close();
  });

  it('settles expired messages when terminal alarm maintenance fails', async () => {
    const { sessionStub, wrapper } = await startTerminalSession();
    const { payload } = await awaitFrame(wrapper, 'session.prompt');
    const messageMatch = eq(controlPlaneMessages.message_id, payload.messageId);
    await waitFor(async () => {
      const message = await runInDurableObject(sessionStub, (_instance, state) =>
        drizzle(state.storage).select().from(controlPlaneMessages).where(messageMatch).get()
      );
      expect(message).toMatchObject({ state: 'accepted', accepted_at: expect.any(Number) });
    });
    const settled = await runInDurableObject(sessionStub, async (instance, state) => {
      const terminals = Reflect.get(instance, 'terminals');
      terminals.maintainAuthorization = async () => {
        throw new Error('terminal storage unavailable');
      };
      const db = drizzle(state.storage);
      db.update(controlPlaneMessages).set({ accepted_at: 0 }).where(messageMatch).run();
      await instance.alarm();
      return db
        .select({ state: controlPlaneMessages.state, reason: controlPlaneMessages.reason })
        .from(controlPlaneMessages)
        .all();
    });
    expect(settled).toEqual([{ state: 'failed', reason: 'no_outcome' }]);
    wrapper.close();
  });

  it('retires the organization route and grant while several PTY closes are pending', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    const ptyIds = ['pty_1', 'pty_2', 'pty_3', 'pty_4'];
    const terminals: Awaited<ReturnType<typeof openBrowserTerminal>>[] = [];
    for (const ptyId of ptyIds) {
      terminals.push(await openBrowserTerminal(sessionStub, wrapper, ptyId));
    }
    expect(await readSandboxRoute(sandboxId, sessionId)).toEqual({ state: 'ready' });
    expect(await scopeGrantCount(sandboxId)).toBe(1);

    try {
      const revoked = sessionStub.closeOrgStreams(ORG_ID);
      const deadline = AbortSignal.timeout(4_000);
      const budget = new Promise<never>((_resolve, reject) => {
        deadline.addEventListener('abort', () => reject(new Error('Route retirement timed out')));
      });
      await expect(Promise.race([revoked, budget])).resolves.toBe(ptyIds.length);
      expect(await readSandboxRoute(sandboxId, sessionId)).toBeNull();
      expect(await scopeGrantCount(sandboxId)).toBe(0);
      for (const terminal of terminals) {
        await expect(terminal.closed).resolves.toMatchObject({ code: 1000 });
        await expect(terminal.peerClosed).resolves.toMatchObject({ code: 1008 });
      }

      for (const ptyId of ptyIds) {
        const close = await awaitFrame(wrapper, 'terminal.close');
        expect(close.payload.ptyId).toBe(ptyId);
        wrapper.send({
          type: 'terminal.result',
          requestId: close.requestId,
          ok: true,
          result: { success: true },
        });
      }
      await waitFor(async () => {
        const pending = await runInDurableObject(sessionStub, (_instance, state) =>
          state.storage.list({ prefix: 'control_terminal_revocation:' }).then(rows => rows.size)
        );
        expect(pending).toBe(0);
      });
    } finally {
      wrapper.close();
    }
  });

  it('closes terminal browser and stream sockets for the session organization', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    const terminal = await openBrowserTerminal(sessionStub, wrapper);
    const stream = await openStreamSocket(sessionStub);
    expect(await readSandboxRoute(sandboxId, sessionId)).toEqual({ state: 'ready' });
    const released = Promise.withResolvers<string>();
    wrapper.onFrame(frame => {
      if (frame.type === 'session.release') released.resolve(frame.sessionId);
    });

    const revoked = sessionStub.closeOrgStreams(ORG_ID);
    const close = await awaitFrame(wrapper, 'terminal.close');
    expect(close.payload.ptyId).toBe('pty_1');
    wrapper.send({
      type: 'terminal.result',
      requestId: close.requestId,
      ok: true,
      result: { success: true },
    });
    await expect(revoked).resolves.toBe(2);

    await expect(terminal.closed).resolves.toEqual({
      code: 1000,
      reason: 'session access revoked',
    });
    await expect(stream.closed).resolves.toEqual({
      code: 1000,
      reason: 'session access revoked',
    });
    // Organization revocation also closes the wrapper peer and ends the PTY.
    await expect(terminal.peerClosed).resolves.toEqual({
      code: 1008,
      reason: 'Terminal access revoked',
    });

    // The session's route is released: its row and organization-attributed
    // grant are gone, and the wrapper is told to end that session's runtime.
    expect(await readSandboxRoute(sandboxId, sessionId)).toBeNull();
    await expect(released.promise).resolves.toBe(sessionId);

    const record = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ state: string }>('control_terminal:pty_1')
    );
    expect(record).toMatchObject({ state: 'ended' });
    wrapper.close();
  });

  it('refuses a revoked session its next organization-granted route', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    // The owner leaves the organization while the route is ready.
    await runInDurableObject(sandboxes.getByName(sandboxId), instance => {
      instance.organizationMembershipFor = async () => false;
    });
    await expect(sessionStub.closeOrgStreams(ORG_ID)).resolves.toBe(0);
    expect(await readSandboxRoute(sandboxId, sessionId)).toBeNull();
    await awaitFrame(wrapper, 'session.release');

    // The next send cannot obtain a new organization-attributed grant, so the
    // message fails instead of running inside the organization's sandbox.
    const revokedMessageId = messageId();
    await sessionStub.send({
      messageId: revokedMessageId,
      turn: { type: 'prompt', prompt: 'hello again' },
      agent: { mode: 'code', model: 'test/model' },
    });
    await waitFor(async () => {
      const result = await sessionStub.getMessageResult(revokedMessageId);
      expect(result).toMatchObject({ type: 'found', result: { status: 'failed' } });
    });
    // The refused preparation leaves a failed route with no grant and no scope
    // grant row, so nothing organization-attributed is left to renew.
    expect(await readSandboxRoute(sandboxId, sessionId)).toMatchObject({ state: 'failed' });
    expect(await scopeGrantCount(sandboxId)).toBe(0);
    wrapper.close();
  });

  it('leaves terminal browser and stream sockets open for an unrelated organization', async () => {
    const { sessionId, sandboxId, sessionStub, wrapper } = await startTerminalSession();
    const terminal = await openBrowserTerminal(sessionStub, wrapper);
    const stream = await openStreamSocket(sessionStub);

    await expect(sessionStub.closeOrgStreams('org_elsewhere')).resolves.toBe(0);
    expect(terminal.socket.readyState).toBe(WebSocket.OPEN);
    expect(stream.socket.readyState).toBe(WebSocket.OPEN);
    // A different organization neither releases the route nor ends its runtime.
    expect(await readSandboxRoute(sandboxId, sessionId)).toEqual({ state: 'ready' });

    const record = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ state: string }>('control_terminal:pty_1')
    );
    expect(record).toMatchObject({ state: 'running' });

    const revoked = sessionStub.closeOrgStreams(ORG_ID);
    const close = await awaitFrame(wrapper, 'terminal.close');
    wrapper.send({
      type: 'terminal.result',
      requestId: close.requestId,
      ok: true,
      result: { success: true },
    });
    await expect(revoked).resolves.toBe(2);
    await expect(terminal.closed).resolves.toEqual({
      code: 1000,
      reason: 'session access revoked',
    });
    await expect(stream.closed).resolves.toEqual({
      code: 1000,
      reason: 'session access revoked',
    });
    await expect(terminal.peerClosed).resolves.toEqual({
      code: 1008,
      reason: 'Terminal access revoked',
    });
    expect(await readSandboxRoute(sandboxId, sessionId)).toBeNull();
    wrapper.close();
  });
});
