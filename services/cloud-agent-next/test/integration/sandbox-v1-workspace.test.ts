import { env, evictDurableObject, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  markSandboxProcessRunning,
  reconcileSandboxProcesses,
  recordSandboxProcessStart,
} from '../../src/control-plane/sandbox/sandbox-processes.js';
import type { WorkspaceSpecPayload } from '../../src/control-plane/sandbox/workspace-spec.js';
import { writeWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import type { ProviderAdapter, ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import {
  networkSecretSnapshots as networkSecretSnapshotsTable,
  routes as routesTable,
  workspacePrepareGrant as workspacePrepareGrantTable,
  workspaceSpec as workspaceSpecTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  createFakeCredentialBroker,
  FAKE_DOWNLOADED_RUNTIME_ENV,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';

const SANDBOX_ID = 'sbx__sandbox_v1_spec';
const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const USER_ID = 'user-test';
const DIRECTORY = `/workspace/${USER_ID}/worktrees/${WORKSPACE_ID}`;

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
const sandboxNamespace = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;

function spec(overrides: Partial<WorkspaceSpecPayload> = {}): WorkspaceSpecPayload {
  return {
    mode: 'blank',
    directory: DIRECTORY,
    owner: { userId: USER_ID, orgId: null },
    provider: 'kilo-managed',
    providerBinding: { kind: 'cloudflare-containers' },
    allocation: 'cloudflare-containers-standard-3',
    payer: { type: 'user', id: USER_ID },
    repositories: [],
    environmentId: null,
    profileId: null,
    label: null,
    listed: true,
    idleTimeoutMs: null,
    ...overrides,
  };
}

function fakeProvider(): {
  adapter: ProviderAdapter;
  launchEnvs: Record<string, string>[];
} {
  const launchEnvs: Record<string, string>[] = [];
  return {
    launchEnvs,
    adapter: {
      async ensureBillingAdmission() {},
      async create(intent: ProviderCreateIntent) {
        return { providerRef: `mem_${intent.intentId}` };
      },
      async launch(_ref, { env }) {
        launchEnvs.push({ ...env });
        return { startSource: 'image' as const };
      },
      async observe(ref) {
        return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
      },
      async stop() {
        return 'terminal' as const;
      },
      async ensureLeaseAtLeast() {},
      async logs() {
        return '';
      },
    } as ProviderAdapter,
  };
}

function kilo2ReleaseDescriptor(): string {
  const descriptor = JSON.parse(FAKE_DOWNLOADED_RUNTIME_ENV.RUNTIME_RELEASE_DESCRIPTOR) as {
    cliExecutable: string;
    inventory: Array<[string, string, number, number, string]>;
  };
  descriptor.cliExecutable = 'package/bin/kilo2';
  descriptor.inventory[0] = ['cli', 'package/bin/kilo2', 0o755, 1, 'a'.repeat(64)];
  return JSON.stringify(descriptor);
}

const prepareSpec = {
  workspaceId: WORKSPACE_ID,
  sessionId: `workspace_${WORKSPACE_ID.slice('worktree_'.length)}`,
  directory: DIRECTORY,
  rootAlias: '/workspace' as const,
  mode: 'blank' as const,
  specRevision: 1,
  attemptId: 'attempt-1',
};

async function adoptedStub() {
  const provider = fakeProvider();
  const stub = sandboxNamespace.getByName(SANDBOX_ID);
  await runInDurableObject(stub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, createFakeCredentialBroker(), {
      RUNTIME_RELEASE_DESCRIPTOR_KILO2: kilo2ReleaseDescriptor(),
    });
    Object.assign(instance, {
      createProviderAdapter: () => provider.adapter,
      provider: provider.adapter,
    });
  });
  await stub.adoptWorkspace({
    workspaceId: WORKSPACE_ID,
    contract: 'sandbox_v1',
    origin: 'sandbox-v1',
    spec: spec(),
  });
  return { stub, provider };
}

async function connect(provider: { launchEnvs: Record<string, string>[] }, extraLaunches = 0) {
  await waitFor(
    () => expect(provider.launchEnvs.length).toBeGreaterThanOrEqual(1 + extraLaunches),
    { timeout: 20_000 }
  );
  const launchEnv = provider.launchEnvs[extraLaunches];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
  return { wrapper, allocationId };
}

async function prepareToReady(
  stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
  provider: { launchEnvs: Record<string, string>[] },
  wrapperId = 'wr_new'
) {
  await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
  const { wrapper, allocationId } = await connect(provider);
  await wrapper.hello({ wrapperId, allocationId, sandboxV1: true });
  const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
  if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
  wrapper.send({
    type: 'sandbox.result',
    requestId: frame.requestId,
    ok: true,
    result: { outcome: 'blank', setupExecuted: false },
  });
  await waitFor(async () => {
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
  });
  return { wrapper, allocationId };
}

afterEach(async () => {
  await reset();
});

describe('sandbox v1 workspace spec', () => {
  it('persists the workspace placement and pins the kilo2 harness', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const adopted = await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec(),
    });
    expect(adopted.specRevision).toBe(1);
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace).toMatchObject({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      harness: 'kilo2',
      origin: 'sandbox-v1',
      desiredState: 'stopped',
    });
    expect(status.persistence).toBe('durable');
  });

  it('refuses a directory outside the workspace identity', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    const error = await stub
      .adoptWorkspace({
        workspaceId: WORKSPACE_ID,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: spec({ directory: '/workspace/elsewhere' }),
      })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('does not match its identity');
  });

  it('refuses a second workspace on the same sandbox', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec(),
    });
    const other = 'worktree_22222222-2222-4222-8222-222222222222';
    const error = await stub
      .adoptWorkspace({
        workspaceId: other,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: spec({ directory: `/workspace/${USER_ID}/worktrees/${other}` }),
      })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('already serves another workspace');
  });

  it('sends provider-confirmed restore provenance with a later preparation', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const allocation = await runInDurableObject(stub, async instance => {
      return instance.getAllocationState();
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      writeWorkspaceSnapshotAllocation(db, {
        allocationId: allocation.allocationId,
        runtimeIdentity: 'runtime-identity-test',
        owner: {
          sandboxId: SANDBOX_ID,
          workspaceId: WORKSPACE_ID,
          directory: DIRECTORY,
          userId: USER_ID,
        },
        restore: { sourceAllocationId: 'alloc-previous', confirmed: true },
      });
    });

    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    expect(frame.spec.workspaceSnapshot).toEqual({
      sourceAllocationId: 'alloc-previous',
      workspaceId: WORKSPACE_ID,
      directory: DIRECTORY,
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'same', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });
  });

  it('refuses a chat selection that would re-place the workspace', async () => {
    const { stub } = await adoptedStub();
    const placement = await runInDurableObject(stub, async instance => {
      const doInstance = instance as unknown as {
        mergeWorkspaceEnsure(input: unknown): {
          provider?: string;
          allocationName?: string;
          configuration?: { provider: string; instance?: string };
          egressMode?: string;
        };
      };
      const stored = doInstance.mergeWorkspaceEnsure(undefined);
      expect(stored.provider).toBe('cloudflare-containers');
      expect(stored.allocationName).toBeUndefined();
      expect(stored.configuration).toEqual({
        provider: 'cloudflare-containers',
        instance: 'standard-3',
      });
      const conflicts = [
        { provider: 'vercel' },
        { provider: 'cloudflare-containers', sandboxKind: 'isolated' },
        { provider: 'cloudflare-containers', egressMode: 'allowlist', egressAllowlist: ['a'] },
      ];
      for (const selection of conflicts) {
        expect(() => doInstance.mergeWorkspaceEnsure(selection)).toThrow(
          'The sandbox placement conflicts with the workspace record'
        );
      }
      return stored;
    });
    expect(placement.provider).toBe('cloudflare-containers');
  });

  it('refuses a wrapper without the workspace-first runtime', async () => {
    const { stub, provider } = await adoptedStub();
    const prepared = await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    expect(prepared.state).toBe('preparing');
    const { wrapper, allocationId } = await connect(provider);
    const reply = await wrapper.hello({ wrapperId: 'wr_old', allocationId });
    expect(reply).toEqual({ type: 'shutdown', reason: 'sandbox_runtime_outdated' });
    expect(await wrapper.waitForClose()).toBe(1008);
  });

  it('prepares a blank workspace with no chat route', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    const welcome = await wrapper.hello({
      wrapperId: 'wr_new',
      allocationId,
      sandboxV1: true,
    });
    expect(welcome).toMatchObject({ type: 'welcome', sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(frame?.type).toBe('sandbox.prepare');
    if (frame?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    expect(frame.spec.directory).toBe(DIRECTORY);
    expect(frame.spec.rootAlias).toBe('/workspace');
    expect(frame.credentials).toBeUndefined();
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      const status = await stub.getWorkspaceSandboxStatus();
      expect(status.workspace?.desiredState).toBe('ready');
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(routesTable).all()).toEqual([]);
      const workspace = db.select().from(workspaceSpecTable).get();
      expect(workspace?.harness).toBe('kilo2');
      expect(workspace?.ready_generation).not.toBeNull();
    });
  });

  it('runs a bounded command and returns its output', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_new', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const exec = stub.execWorkspaceCommand({ processId: 'p-exec', argv: ['echo', 'hi'] });
    const start = await wrapper.nextSkipping([
      'heartbeat_ack',
      'sandbox.process.credit',
      'sandbox.file.data',
    ]);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected process start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-exec' },
    });
    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-exec',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('hi\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-exec', exitCode: 0 });
    await expect(exec).resolves.toMatchObject({ ok: true, exitCode: 0, stdout: 'hi\n' });
  });

  it('writes and reads a workspace file over the wrapper', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_new', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const write = stub.writeWorkspaceFile('notes.txt', Buffer.from('hello'));
    const begin = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    expect(begin).toMatchObject({ path: 'notes.txt', size: 5 });
    wrapper.send({
      type: 'sandbox.result',
      requestId: begin.requestId,
      ok: true,
      result: { size: 0 },
    });
    const chunk = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (chunk?.type !== 'sandbox.file.write.chunk') throw new Error('expected write chunk');
    expect(Buffer.from(chunk.data, 'base64').toString('utf8')).toBe('hello');
    const end = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    wrapper.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 5 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 5 } });

    const read = stub.readWorkspaceFile('notes.txt');
    const op = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (op?.type !== 'sandbox.file.op') throw new Error('expected file op');
    expect(op.op).toBe('read');
    wrapper.send({
      type: 'sandbox.file.data',
      requestId: op.requestId,
      seq: 0,
      data: Buffer.from('hello').toString('base64'),
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: op.requestId,
      ok: true,
      result: { size: 5 },
    });
    const readResult = await read;
    expect(readResult.ok).toBe(true);
    if (readResult.ok) expect(Buffer.from(readResult.value).toString('utf8')).toBe('hello');
  });

  it('applies the workspace idle timeout over the origin default', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await stub.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: spec({ idleTimeoutMs: 1_800_000 }),
    });
    const snapshot = await stub.getStatusSnapshot();
    expect(snapshot.inactivityTimeoutMs).toBe(1_800_000);
  });

  it('reconciles the process table from the wrapper inventory', async () => {
    const stub = sandboxNamespace.getByName(SANDBOX_ID);
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      recordSandboxProcessStart(db, {
        pid: 'p-known',
        argv: ['sleep', '60'],
        cwd: null,
        allocationGeneration: 'gen-1',
        idempotencyKey: null,
        requestSha256: null,
        startedAt: Date.now(),
      });
      markSandboxProcessRunning(db, 'p-known');
      const first = reconcileSandboxProcesses(db, [
        { processId: 'p-known', status: 'running' },
        { processId: 'p-adopted', status: 'running' },
      ]);
      expect(first.adopted).toEqual(['p-adopted']);
      const second = reconcileSandboxProcesses(db, []);
      expect(second.lost.sort()).toEqual(['p-adopted', 'p-known']);
    });
  });
});

async function step<T>(name: string, promise: Promise<T>, timeoutMs = 5_000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`step timed out: ${name}`)), timeoutMs)
    ),
  ]);
}

describe('sandbox v1 lifecycle and eviction', () => {
  it('keeps file data and process output on the preserved socket after eviction', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await step('prepare-ready', prepareToReady(stub, provider));

    const started = stub.startWorkspaceProcess({
      processId: 'p-evicted',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
    });
    const startFrame = await step(
      'start-frame',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-evicted' },
    });
    await expect(step('start-process', started)).resolves.toMatchObject({ ok: true });

    await step('evict', evictDurableObject(stub));
    // A hibernating DO keeps the accepted socket. The same peer sends and
    // receives after eviction: no second hello and no new connection, so the
    // frames prove the preserved attachment rather than a fresh handshake.
    const write = stub.writeWorkspaceFile('after-eviction.txt', Buffer.from('still here'));
    const begin = await step(
      'write-begin',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (begin?.type !== 'sandbox.file.write.begin') throw new Error('expected write begin');
    wrapper.send({
      type: 'sandbox.result',
      requestId: begin.requestId,
      ok: true,
      result: { size: 0 },
    });
    const chunk = await step(
      'write-chunk',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(chunk?.type).toBe('sandbox.file.write.chunk');
    const end = await step(
      'write-end',
      wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    if (end?.type !== 'sandbox.file.write.end') throw new Error('expected write end');
    wrapper.send({
      type: 'sandbox.result',
      requestId: end.requestId,
      ok: true,
      result: { size: 10 },
    });
    await expect(write).resolves.toEqual({ ok: true, value: { size: 10 } });

    wrapper.send({
      type: 'sandbox.process.output',
      processId: 'p-evicted',
      seq: 0,
      stream: 'stdout',
      data: Buffer.from('late\n').toString('base64'),
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: 'p-evicted', exitCode: 0 });
    await waitFor(async () => {
      const processes = await stub.getWorkspaceProcesses();
      expect(processes.find(process => process.pid === 'p-evicted')?.status).toBe('exited');
    });
  });

  it('redelivers an interrupted signal after reconnect and clears it on exit', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const started = stub.startWorkspaceProcess({
      processId: 'p-signal',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
    });
    const startFrame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (startFrame?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: startFrame.requestId,
      ok: true,
      result: { processId: 'p-signal' },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
    // The first signal is dispatched but never acknowledged.
    const signalled = stub.signalWorkspaceProcess({ processId: 'p-signal', signal: 'TERM' });
    signalled.catch(() => undefined);
    const firstSignal = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(firstSignal?.type).toBe('sandbox.process.signal');

    console.log('DBG before evict');
    await evictDurableObject(stub);
    console.log('DBG after evict');
    const reconnect = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
    });
    await reconnect.hello({
      wrapperId: 'wr_signal',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: 'p-signal', status: 'running' }],
    });
    const redelivered = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(redelivered?.type).toBe('sandbox.process.signal');
    reconnect.send({ type: 'sandbox.process.exit', processId: 'p-signal', signal: 'SIGTERM' });
    await waitFor(async () => {
      const record = (await stub.getWorkspaceProcesses()).find(
        process => process.pid === 'p-signal'
      );
      expect(record?.status).toBe('exited');
      expect(record?.pendingSignal).toBeNull();
    });
  });

  it('rejects a delete from another owner before disabling the workspace', async () => {
    const { stub } = await adoptedStub();
    const error = await stub
      .deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: 'user-other' })
      .catch(caught => caught as Error);
    expect(error).toBeInstanceOf(Error);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).not.toBe('deleted');
    // The correct owner can still delete, and a repeat is accepted so an
    // interrupted cleanup is retryable rather than rejected by the tombstone.
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
    await expect(
      stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID })
    ).resolves.toMatchObject({ deleted: true });
  });

  it('stops, wakes and deletes a zero-chat workspace', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const connected = await stub.getWorkspaceSandboxStatus();
    expect(connected.runtime.sandbox.provider).not.toBe('Unknown');
    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('stopped');
    });
    wrapper.close();

    const woken = await stub.wakeWorkspaceSandbox({});
    expect(woken.preparing).toBe(true);
    await waitFor(() => expect(provider.launchEnvs.length).toBeGreaterThanOrEqual(2));
    const { wrapper: next, allocationId } = await connect(provider, 1);
    await next.hello({ wrapperId: 'wr_wake', allocationId, sandboxV1: true });
    const prepare = await next.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare after wake');
    next.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'same', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });

    const deleted = await stub.deleteWorkspaceSandbox({
      workspaceId: WORKSPACE_ID,
      kiloUserId: USER_ID,
    });
    expect(deleted.deleted).toBe(true);
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('deleted');
    const afterDelete = await stub
      .prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec })
      .catch(error => error as Error);
    expect(afterDelete).toBeInstanceOf(Error);
  });
});

describe('sandbox v1 process and prepare fencing', () => {
  it('does not replay a failed start as a success', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const failed = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: false,
      error: { code: 'unavailable', message: 'The process could not start', retryable: true },
    });
    await expect(failed).resolves.toMatchObject({ ok: false });
    expect(await stub.getWorkspaceProcesses()).toEqual([]);

    const retried = stub.startWorkspaceProcess({
      processId: 'p-start-fail',
      argv: ['false'],
      timeoutMs: 5_000,
      idempotencyKey: 'key-start-fail',
      requestSha256: 'sha-start-fail',
    });
    const again = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    expect(again?.type).toBe('sandbox.process.start');
    if (again?.type !== 'sandbox.process.start') throw new Error('expected retried start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: again.requestId,
      ok: true,
      result: { processId: 'p-start-fail' },
    });
    await expect(retried).resolves.toMatchObject({ ok: true, replayed: false });
  });

  it('returns the wrapper terminal result for exec', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const exec = stub.execWorkspaceCommand({
      processId: 'p-timeout',
      argv: ['sleep', '30'],
      timeoutMs: 1_000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: 'p-timeout' },
    });
    wrapper.send({
      type: 'sandbox.process.exit',
      processId: 'p-timeout',
      timedOut: true,
      signal: 'SIGTERM',
    });
    await expect(exec).resolves.toMatchObject({
      ok: true,
      exitCode: null,
      signal: 'SIGTERM',
      timedOut: true,
    });
  });

  it('does not complete a preparation after the workspace stopped', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({ ensure: {}, spec: prepareSpec });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_fence', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare');

    const stopped = await stub.stopWorkspaceSandbox();
    expect(stopped.stopRequested).toBe(true);
    // A late reply from the superseded attempt must not resurrect the record.
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await new Promise(resolve => setTimeout(resolve, 200));
    const status = await stub.getWorkspaceSandboxStatus();
    expect(status.workspace?.desiredState).not.toBe('ready');
    expect(status.workspace?.readyGeneration).toBeNull();
  });
});

describe('sandbox v1 workspace credential grant', () => {
  it('stores the least-privilege grant and revokes it with the workspace', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({
      ensure: {},
      spec: prepareSpec,
      credentials: {
        sessionId: prepareSpec.sessionId,
        git: { token: 'not-a-real-token', platform: 'github' },
        networkSecrets: {
          SERVICE_TOKEN: {
            envelope: {
              encryptedData: 'invented-ciphertext',
              encryptedDEK: 'invented-key',
              algorithm: 'rsa-aes-256-gcm',
              version: 1,
            },
            allowedHosts: ['api.example.com'],
          },
        },
      },
    });
    const grant = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return {
        grant: db.select().from(workspacePrepareGrantTable).get(),
        secrets: db.select().from(networkSecretSnapshotsTable).all(),
      };
    });
    expect(grant.grant?.workspace_id).toBe(WORKSPACE_ID);
    expect(grant.grant?.network_secret_names).toContain('SERVICE_TOKEN');
    // Only the minted grant snapshot is stored, never a plaintext value.
    expect(JSON.stringify(grant.secrets)).toContain('SERVICE_TOKEN');
    expect(JSON.stringify(grant.secrets)).not.toContain('invented-plaintext');
    const { allocationId } = await connect(provider);
    const wrapper = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
    });
    await wrapper.hello({ wrapperId: 'wr_grant', allocationId, sandboxV1: true });
    const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (prepare?.type !== 'sandbox.prepare') throw new Error('expected prepare');
    wrapper.send({
      type: 'sandbox.result',
      requestId: prepare.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () => {
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
    });
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    const after = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return {
        grant: db.select().from(workspacePrepareGrantTable).get(),
        secrets: db.select().from(networkSecretSnapshotsTable).all(),
      };
    });
    expect(after.grant).toBeUndefined();
    expect(after.secrets).toEqual([]);
  });
});

describe('sandbox v1 process inventory budget', () => {
  it('admits 64 live IDs and refuses the 65th before dispatch', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const live = Array.from({ length: 64 }, (_, index) => `p-${index}`);
    const inventory = live.map(processId => ({ processId, status: 'running' as const }));
    wrapper.heartbeat(false, false, inventory);
    await waitFor(async () => {
      const running = (await stub.getWorkspaceProcesses()).filter(
        process => process.status === 'running'
      );
      expect(running).toHaveLength(64);
    });

    await evictDurableObject(stub);
    const reconnect = await FakeWrapper.connect({
      sandboxId: SANDBOX_ID,
      credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
    });
    await reconnect.hello({
      wrapperId: 'wr_capacity',
      allocationId,
      sandboxV1: true,
      processes: inventory,
    });
    await waitFor(async () => {
      const running = (await stub.getWorkspaceProcesses()).filter(
        process => process.status === 'running'
      );
      expect(running).toHaveLength(64);
    });

    const before = reconnect.receivedFrames();
    const refused = await stub.startWorkspaceProcess({
      processId: 'p-overflow',
      argv: ['true'],
      timeoutMs: 1_000,
    });
    expect(refused).toMatchObject({ ok: false, error: { code: 'capacity' } });
    await new Promise(resolve => setTimeout(resolve, 100));
    // A refused start never reaches the wrapper, so no child is spawned.
    expect(reconnect.receivedFrames()).toBe(before);
    expect((await stub.getWorkspaceProcesses()).some(process => process.pid === 'p-overflow')).toBe(
      false
    );

    // The live inventory drops one process before its terminal frame arrives;
    // reconciliation marks it lost, then the retained terminal frame corrects it
    // to exited instead of losing the recoverable result.
    reconnect.heartbeat(
      false,
      false,
      inventory.filter(entry => entry.processId !== 'p-0')
    );
    await waitFor(async () => {
      expect(
        (await stub.getWorkspaceProcesses()).find(process => process.pid === 'p-0')?.status
      ).toBe('lost');
    });
    reconnect.send({ type: 'sandbox.process.exit', processId: 'p-0', exitCode: 0 });
    await waitFor(async () => {
      expect(
        (await stub.getWorkspaceProcesses()).find(process => process.pid === 'p-0')?.status
      ).toBe('exited');
    });
    // The freed slot admits a replacement.
    const started = stub.startWorkspaceProcess({
      processId: 'p-replacement',
      argv: ['true'],
      timeoutMs: 1_000,
    });
    const frame = await reconnect.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.process.start') throw new Error('expected start frame');
    reconnect.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { processId: 'p-replacement' },
    });
    await expect(started).resolves.toMatchObject({ ok: true });
  });
});
