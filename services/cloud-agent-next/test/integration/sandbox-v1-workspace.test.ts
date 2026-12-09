import { env, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  markSandboxProcessRunning,
  reconcileSandboxProcesses,
  recordSandboxProcessStart,
} from '../../src/control-plane/sandbox/sandbox-processes.js';
import type { WorkspaceSpecPayload } from '../../src/control-plane/sandbox/workspace-spec.js';
import type { ProviderAdapter, ProviderCreateIntent } from '../../src/sandbox-control/provider.js';
import {
  routes as routesTable,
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
    allocation: 'containers-standard-3',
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

async function connect(provider: { launchEnvs: Record<string, string>[] }) {
  await waitFor(() => expect(provider.launchEnvs).toHaveLength(1), { timeout: 20_000 });
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  const wrapper = await FakeWrapper.connect({ sandboxId: SANDBOX_ID, credential });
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
