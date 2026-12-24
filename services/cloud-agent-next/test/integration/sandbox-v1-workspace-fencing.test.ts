import { generateKeyPairSync } from 'node:crypto';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import {
  env,
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { chatMetadata } from '../../src/v1/chats.js';
import { buildControlPlaneSandboxSelection } from '../../src/session/control-plane-session-input.js';
import { recordSandboxProcessStart } from '../../src/control-plane/sandbox/sandbox-processes.js';
import { type WorkspaceSpecPayload } from '../../src/control-plane/sandbox/workspace-spec.js';
import { readWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { awsEgressFixture } from '../fixtures/aws-egress.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { parseControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import {
  readWorkspaceScmGrant,
  revokeWorkspaceScmGrant,
  writeWorkspaceScmGrant,
  type WorkspaceScmGrant,
} from '../../src/control-plane/sandbox/workspace-scm-grant.js';
import { listScopeGrants, writeScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { awsEc2WorkspaceStorage } from '../../src/control-plane/sandbox/aws-ec2-storage.js';
import type { AwsEc2Workspace } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { EC2_TEST_CONFIG } from '../fixtures/aws-ec2.js';
import {
  networkSecretSnapshots as networkSecretSnapshotsTable,
  routes as routesTable,
  sandboxProcesses as sandboxProcessesTable,
  workspacePrepareGrant as workspacePrepareGrantTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import type { SandboxPrepareCredentials } from '../../src/shared/control-plane-protocol.js';
import { storedProviderPin } from './helpers/sandbox-control.js';
import { setTimers } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  adoptedStub,
  connect,
  ec2Placement,
  environmentCredentials,
  environmentPreparation,
  type fakeProvider,
  installTestDoubles,
  multiRepositoryEnvironment,
  prepareSpec,
  prepareToReady,
  retainDisk,
  spec,
  trackWrapper,
} from './sandbox-v1-workspace.helpers.js';

describe('sandbox v1 process and prepare fencing', () => {
  it.each(['capacity', 'not_ready'] as const)(
    'checks %s before admitting a retry with an expired process key',
    async code => {
      const { stub, provider } = await adoptedStub();
      await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_retry', allocationId, sandboxV1: true });
      const prepare = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (prepare?.type !== 'sandbox.prepare') throw new Error('expected sandbox.prepare');
      const starts: string[] = [];
      wrapper.onFrame(frame => {
        if (frame.type !== 'sandbox.process.start') return;
        starts.push(frame.processId);
        wrapper.send({
          type: 'sandbox.result',
          requestId: frame.requestId,
          ok: true,
          result: { processId: frame.processId },
        });
      });
      try {
        if (code === 'capacity') {
          wrapper.send({
            type: 'sandbox.result',
            requestId: prepare.requestId,
            ok: true,
            result: { outcome: 'blank', setupExecuted: false },
          });
          await waitFor(async () =>
            expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
          );
          wrapper.heartbeat(
            false,
            false,
            Array.from({ length: 64 }, (_, index) => ({
              processId: `p-live-${index}`,
              status: 'running' as const,
            }))
          );
          await waitFor(async () => expect(await stub.getWorkspaceProcesses()).toHaveLength(64));
        } else {
          expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe(
            'preparing'
          );
        }

        await runInDurableObject(stub, async (_instance, state) => {
          const db = drizzle(state.storage, { logger: false });
          for (const [name, ageHours] of [
            ['recent', 1],
            ['expired', 25],
          ] as const) {
            const pid = `p-${name}`;
            const endedAt = Date.now() - ageHours * 60 * 60_000;
            recordSandboxProcessStart(db, {
              pid,
              argv: ['true'],
              cwd: null,
              allocationGeneration: allocationId,
              idempotencyKey: `key-${name}`,
              requestSha256: `sha-${name}`,
              startedAt: endedAt,
            });
            db.update(sandboxProcessesTable)
              .set({ status: 'exited', ended_at: endedAt })
              .where(eq(sandboxProcessesTable.pid, pid))
              .run();
          }
        });

        expect((await stub.getWorkspaceProcesses()).map(row => row.pid)).toContain('p-expired');

        const retry = { processId: 'p-retry', argv: ['true'], timeoutMs: 1_000 };
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-expired',
            requestSha256: 'sha-expired',
          })
        ).resolves.toMatchObject({ ok: false, error: { code } });
        await expect(
          stub.startWorkspaceProcess({
            ...retry,
            idempotencyKey: 'key-recent',
            requestSha256: 'sha-recent',
          })
        ).resolves.toEqual({ ok: true, processId: 'p-recent', replayed: true });
        expect(starts).toEqual([]);
        const rows = await stub.getWorkspaceProcesses();
        expect(rows).toHaveLength(code === 'capacity' ? 65 : 1);
        expect(rows.map(row => row.pid)).not.toContain('p-retry');
        expect(rows.map(row => row.pid)).not.toContain('p-expired');
      } finally {
        wrapper.close();
      }
    }
  );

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

  it('refuses a process ID reused for a different request', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-reused-id',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      requestSha256: 'sha-original',
    };
    const starting = stub.startWorkspaceProcess(input);
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('expected start');
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: input.processId },
    });
    await expect(starting).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject({
      ok: true,
      replayed: true,
    });
    await expect(
      stub.startWorkspaceProcess({ ...input, argv: ['true'], requestSha256: 'sha-different' })
    ).resolves.toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } });
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    wrapper.close();
  });

  it('keeps an uncertain start and confirms it through reconnect inventory', async () => {
    const { stub, provider } = await adoptedStub();
    const { wrapper, allocationId } = await prepareToReady(stub, provider);
    const input = {
      processId: 'p-lost-start-ack',
      argv: ['sleep', '30'],
      timeoutMs: 60_000,
      idempotencyKey: 'key-lost-start-ack',
      requestSha256: 'sha-lost-start-ack',
    };
    const start = stub.startWorkspaceProcess(input);
    expect(await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])).toMatchObject({
      type: 'sandbox.process.start',
      processId: input.processId,
    });

    const unavailable = { ok: false, error: { code: 'unavailable' } };
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    wrapper.close();
    await expect(start).resolves.toMatchObject(unavailable);
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('disconnected'));
    await expect(stub.startWorkspaceProcess(input)).resolves.toMatchObject(unavailable);
    expect(await stub.getWorkspaceProcesses()).toMatchObject([
      { pid: input.processId, status: 'starting', idempotencyKey: input.idempotencyKey },
    ]);

    const { wrapper: resumed } = await connect(provider);
    await resumed.hello({
      wrapperId: 'wr_reconnected',
      allocationId,
      sandboxV1: true,
      processes: [{ processId: input.processId, status: 'running' }],
    });
    await waitFor(async () =>
      expect(await stub.getWorkspaceProcesses()).toMatchObject([
        { pid: input.processId, status: 'running', idempotencyKey: input.idempotencyKey },
      ])
    );
    await expect(
      stub.startWorkspaceProcess({ ...input, processId: 'p-same-key' })
    ).resolves.toEqual({ ok: true, processId: input.processId, replayed: true });
    expect(await resumed.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 75)).toBeNull();
    resumed.close();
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
    await stub.prepareWorkspaceSandbox({ spec: prepareSpec });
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

describe('sandbox v1 workspace SCM admission', () => {
  const TARGET = 'https://github.com/o/r.git/info/refs?service=git-upload-pack';
  const INSTANCE_ID = 'i-0123456789abcdef0';
  type Kind = 'kilo-managed' | 'aws-ec2';

  /**
   * A ready repository sandbox on `kind` with no chat, admitted through the DO's own SCM
   * admission. On EC2 only the BYOC stack lookup is replaced; the instance record is stored as
   * the EC2 provider stores it.
   */
  async function readySandbox(
    kind: Kind,
    testEnv: Record<string, unknown> = {},
    whilePreparing?: (sandbox: {
      status: () => Promise<string | undefined>;
      admit: (credential: string) => Promise<unknown>;
      alias: string;
      admitted: unknown;
    }) => Promise<void>,
    beforePrepare?: (provider: ReturnType<typeof fakeProvider>) => void
  ) {
    const { stub, provider } = await adoptedStub(
      {
        mode: 'repository',
        repositories: [{ fullName: 'o/r' }],
        ...(kind === 'aws-ec2' ? ec2Placement : {}),
      },
      testEnv
    );
    beforePrepare?.(provider);
    if (kind === 'aws-ec2')
      await runInDurableObject(stub, async (instance, state) => {
        Reflect.set(instance, 'resolveAwsEc2Configuration', async () => EC2_TEST_CONFIG);
        const storage = awsEc2WorkspaceStorage(state.storage);
        provider.adapter.create = async intent => {
          const workspace: AwsEc2Workspace = {
            sandboxId: SANDBOX_ID,
            config: { ...EC2_TEST_CONFIG },
            generation: crypto.randomUUID(),
            phase: 'active',
            instanceId: INSTANCE_ID,
            createdForAllocation: intent.intentId,
            allocation: { id: intent.intentId, startedAt: Date.now(), granted: true },
          };
          await storage.put(workspace);
          return { providerRef: awsEc2Ref(workspace) };
        };
      });
    await stub.prepareWorkspaceSandbox({
      spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_scm', allocationId, sandboxV1: true });
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
    const alias = frame.credentials?.git?.token;
    if (alias === undefined) throw new Error('Expected a workspace alias');
    const admit = (credential: string, elsewhere = false) =>
      kind === 'aws-ec2'
        ? stub.admitAwsScm(
            { instanceId: elsewhere ? 'i-0fffffffffffffff0' : INSTANCE_ID, allocationId },
            {
              target: { url: TARGET, method: 'GET' },
              authorization: { authorization: `Bearer ${credential}` },
            }
          )
        : stub.resolveCredential({
            credential,
            outboundContainerId: elsewhere ? 'oc_other' : fakeOutboundContainerId(SANDBOX_ID),
            url: TARGET,
            method: 'GET',
          });
    const admitted =
      kind === 'aws-ec2'
        ? {
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: expect.stringMatching(/^kgh2\./),
              outboundContainerId: SANDBOX_ID,
            },
          }
        : { credential: expect.stringMatching(/^kgh2\./) };
    // The wrapper clones before it answers the preparation, so admission must not wait for ready.
    await whilePreparing?.({
      status: async () => (await stub.getWorkspaceSandboxStatus()).workspace?.desiredState,
      admit,
      alias,
      admitted,
    });
    wrapper.send({
      type: 'sandbox.result',
      requestId: frame.requestId,
      ok: true,
      result: { outcome: 'blank', setupExecuted: false },
    });
    await waitFor(async () =>
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
    );
    const refused = kind === 'aws-ec2' ? expect.objectContaining({ ok: false }) : null;
    return { stub, provider, allocationId, wrapper, alias, admit, admitted, refused };
  }

  async function changeGrant(
    stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
    change: (grant: WorkspaceScmGrant) => WorkspaceScmGrant
  ) {
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const grant = readWorkspaceScmGrant(db);
      if (grant === null) throw new Error('Expected a workspace grant');
      writeWorkspaceScmGrant(db, change(grant));
    });
  }

  const readGrant = (stub: Awaited<ReturnType<typeof adoptedStub>>['stub']) =>
    runInDurableObject(stub, async (_instance, state) =>
      readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))
    );

  describe('renewal', () => {
    /** Moves the grant inside the renewal window, as time would. */
    const dueForRenewal = (grant: WorkspaceScmGrant) => ({
      ...grant,
      expiresAt: Date.now() + 60_000,
    });

    it('renews a grant that is due with a new capability and keeps the alias', async () => {
      const { stub, alias, admit, admitted } = await readySandbox('kilo-managed');
      const before = await readGrant(stub);
      if (before === null) throw new Error('Expected a workspace grant');
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const after = await readGrant(stub);
      expect(after).toMatchObject({ allocationId: before.allocationId, scm: { alias } });
      expect(after?.scm.capability?.credential).toMatch(/^kgh2\./);
      expect(after?.scm.capability?.credential).not.toBe(before.scm.capability?.credential);
      expect(after?.expiresAt).toBeGreaterThan(Date.now() + 60 * 60_000);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('revokes the grant when the broker refuses its renewal', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, admitted, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : { success: false, reason: 'repository_not_installed' },
        },
      });
      await expect(admit(alias)).resolves.toEqual(admitted);
      await changeGrant(stub, dueForRenewal);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(issued).toBe(2);
      await expect(readGrant(stub)).resolves.toBeNull();
      await expect(admit(alias)).resolves.toEqual(refused);
    });

    it('refuses an admission whose capability refresh the broker never answers, in bound', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias, admit, refused } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : new Promise(() => {}),
        },
      });
      await runInDurableObject(stub, async instance => {
        setTimers(instance, { grantIssueMs: 500 });
      });
      // The cached capability expired, so admission asks the broker again.
      await changeGrant(stub, grant => ({
        ...grant,
        scm: {
          ...grant.scm,
          capability: grant.scm.capability && {
            ...grant.scm.capability,
            issuedAt: Date.now() - 2_000,
            expiresAt: Date.now() - 1_000,
          },
        },
      }));
      const stalled = new Promise(resolve => setTimeout(() => resolve('stalled'), 5_000));
      await expect(Promise.race([admit(alias), stalled])).resolves.toEqual(refused);
      expect(issued).toBe(2);
      // The lifecycle queue is free again: a stop goes through.
      await expect(Promise.race([stub.stopWorkspaceSandbox(), stalled])).resolves.toMatchObject({
        stopRequested: true,
      });
    });

    it.each(['renewed', 'refused'] as const)(
      'keeps a newer grant that replaced the one a renewal read (%s)',
      async outcome => {
        let issued = 0;
        let answer: (value: unknown) => void = () => {};
        const held = new Promise(resolve => {
          answer = resolve;
        });
        const broker = createFakeCredentialBroker();
        const { stub } = await readySandbox('kilo-managed', {
          GIT_TOKEN_SERVICE: {
            issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
              (issued += 1) === 1
                ? broker.issueGitHubSessionCapability(params)
                : (await held, outcome === 'renewed')
                  ? broker.issueGitHubSessionCapability(params)
                  : { success: false, reason: 'repository_not_installed' },
          },
        });
        await changeGrant(stub, dueForRenewal);
        const alarm = runDurableObjectAlarm(stub);
        await waitFor(() => expect(issued).toBe(2));
        // A new preparation on the same allocation stores its own grant meanwhile.
        await changeGrant(stub, grant => ({
          ...grant,
          preparedAt: grant.preparedAt + 1,
          expiresAt: Date.now() + 4 * 60 * 60_000,
          scm: { ...grant.scm, alias: createControlPlaneCredential(SANDBOX_ID, 'github') },
        }));
        const newer = await readGrant(stub);
        answer(undefined);
        await alarm;
        await expect(readGrant(stub)).resolves.toEqual(newer);
      }
    );

    it('keeps the grant when its renewal fails for a while, so the alarm retries', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, alias } = await readySandbox('kilo-managed', {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) =>
            (issued += 1) === 1
              ? broker.issueGitHubSessionCapability(params)
              : { success: false, reason: 'service_unavailable' },
        },
      });
      await changeGrant(stub, dueForRenewal);
      const due = await readGrant(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(issued).toBe(2);
      await expect(readGrant(stub)).resolves.toEqual(due);
      expect(due?.scm.alias).toBe(alias);
    });
  });

  type Sandbox = Awaited<ReturnType<typeof readySandbox>>;
  const refusals: Array<[string, (sandbox: Sandbox) => Promise<unknown>]> = [
    [
      'an alias the grant does not hold',
      ({ admit }) => admit(createControlPlaneCredential(SANDBOX_ID, 'github')),
    ],
    [
      'an alias for another sandbox',
      ({ admit }) => admit(createControlPlaneCredential('sbx_other_sandbox', 'github')),
    ],
    ['the alias presented from another machine', ({ admit, alias }) => admit(alias, true)],
    [
      'a grant for another user',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, userId: 'user-2' }));
        return admit(alias);
      },
    ],
    [
      'a grant for another organization',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({
          ...grant,
          orgId: '99999999-9999-4999-8999-999999999999',
        }));
        return admit(alias);
      },
    ],
    [
      'an expired grant',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, expiresAt: Date.now() - 1 }));
        return admit(alias);
      },
    ],
    [
      'a grant issued to a replaced allocation',
      async ({ stub, admit, alias }) => {
        await changeGrant(stub, grant => ({ ...grant, allocationId: crypto.randomUUID() }));
        return admit(alias);
      },
    ],
    [
      'the alias after a stop',
      async ({ stub, admit, alias }) => {
        await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
        await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
        return admit(alias);
      },
    ],
    [
      'the alias after a delete',
      async ({ stub, admit, alias }) => {
        await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
        return admit(alias);
      },
    ],
  ];

  describe.each(['kilo-managed', 'aws-ec2'] as const)('on %s', kind => {
    it('admits the workspace alias with no chat, twice', async () => {
      const { admit, alias, admitted } = await readySandbox(kind);
      await expect(admit(alias)).resolves.toEqual(admitted);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('admits the clone the wrapper runs before it answers the preparation', async () => {
      let checked = false;
      await readySandbox(kind, {}, async ({ status, admit, alias, admitted }) => {
        expect(await status()).toBe('preparing');
        await expect(admit(alias)).resolves.toEqual(admitted);
        checked = true;
      });
      expect(checked).toBe(true);
    });

    it.each(refusals)('refuses %s', async (_case, attempt) => {
      const sandbox = await readySandbox(kind);
      await expect(sandbox.admit(sandbox.alias)).resolves.toEqual(sandbox.admitted);
      await expect(attempt(sandbox)).resolves.toEqual(sandbox.refused);
    });

    /** Registers one chat on the ready repository sandbox, as the v1 chat route builds it. */
    async function prepareChat(
      stub: Sandbox['stub'],
      chat = {
        kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb',
        cloudAgentSessionId: 'workspace_66666666-6666-4666-8666-666666666666',
      }
    ) {
      const { kiloSessionId } = chat;
      await runInDurableObject(stub, async instance => {
        const peer = createRuntimeProxyMintingPeer(instance.env, () => ({
          userId: USER_ID,
          kiloSessionId,
        }));
        Object.assign(instance, {
          sessionPeerFor: (_ownerId: string, sessionId: string) => peer(sessionId),
        });
      });
      const sandboxId = 'ses-0123456789abcdef';
      const metadata = chatMetadata({
        auth: { principal: { userId: USER_ID, orgId: null } } as never,
        handle: {
          row: {
            worktreeId: WORKSPACE_ID,
            userId: USER_ID,
            orgId: null,
            runtimeLocations: [],
            gitUrl: 'https://github.com/o/r',
            gitBranch: null,
            deletionStartedAt: null,
            deletionCompletedAt: null,
            createdAt: '2026-12-10T00:00:00.000Z',
            updatedAt: '2026-12-10T00:00:00.000Z',
          },
          control: {} as never,
          status: 'running',
          sandboxId: sandboxId as never,
          runtime: null,
          summaryUnavailable: false,
        },
        spec: spec({
          mode: 'repository',
          repositories: [{ fullName: 'o/r' }],
          ...(kind === 'aws-ec2' ? ec2Placement : {}),
        }),
        cloudAgentSessionId: chat.cloudAgentSessionId,
        kiloSessionId,
        runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } as never,
        model: 'kilo/test',
      });
      return stub.prepare(
        buildControlPlaneSessionRegistration(
          metadata,
          buildControlPlaneSandboxSelection(metadata, env as never, sandboxId as never)
        )
      );
    }

    const scopeGrants = (stub: Sandbox['stub']) =>
      runInDurableObject(stub, async (_instance, state) =>
        listScopeGrants(drizzle(state.storage, { logger: false }))
      );

    it('gives a chat the workspace alias and mints no repository authority for it', async () => {
      let issued = 0;
      const broker = createFakeCredentialBroker();
      const { stub, wrapper, alias, admit, admitted } = await readySandbox(kind, {
        GIT_TOKEN_SERVICE: {
          ...broker,
          issueGitHubSessionCapability: (params: { githubRepo?: string }) => {
            issued += 1;
            return broker.issueGitHubSessionCapability(params);
          },
        },
      });
      const issuedForWorkspace = issued;
      await expect(prepareChat(stub)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (frame?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      // The chat writes the same Git record the sandbox preparation wrote.
      expect(frame.spec.git?.token).toBe(alias);
      expect(frame.credentials?.git?.token).toBe(alias);
      expect(frame.spec.env?.GH_TOKEN).toBe(alias);
      expect(issued).toBe(issuedForWorkspace);
      const grants = await scopeGrants(stub);
      expect(grants).toHaveLength(1);
      expect(grants[0]).not.toHaveProperty('repository');
      expect(grants[0]).not.toHaveProperty('scm');
      expect(grants[0]).not.toHaveProperty('additionalRepositories');
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('fails a chat at once when the workspace grant is gone', async () => {
      const { stub, alias, admit, refused } = await readySandbox(kind);
      await runInDurableObject(stub, async (_instance, state) => {
        revokeWorkspaceScmGrant(drizzle(state.storage, { logger: false }));
      });
      await expect(prepareChat(stub)).resolves.toMatchObject({
        state: 'failed',
        reason: 'repository_access_failed',
      });
      expect(await scopeGrants(stub)).toEqual([]);
      await expect(admit(alias)).resolves.toEqual(refused);
    });

    /** A ready chat on the sandbox, whose grant is then moved inside its renewal window. */
    async function readyChat(sandbox: Sandbox, patch: (db: ReturnType<typeof drizzle>) => void) {
      await expect(prepareChat(sandbox.stub)).resolves.toMatchObject({ state: 'preparing' });
      const frame = await sandbox.wrapper.nextSkipping(
        ['heartbeat_ack', 'sandbox.process.credit'],
        5000
      );
      if (frame?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      const sessionId = frame.spec.sessionId;
      sandbox.wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () =>
        expect((await sandbox.stub.status({ sessionId })).view.state).toBe('ready')
      );
      await runInDurableObject(sandbox.stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        patch(db);
        const [grant] = listScopeGrants(db);
        writeScopeGrant(db, { ...grant, expiresAt: Date.now() + 60_000 });
      });
      return sessionId;
    }

    it('retires a repository alias a chat held before this change at its next renewal', async () => {
      const sandbox = await readySandbox(kind);
      const { stub, wrapper, alias, admit, admitted, refused } = sandbox;
      // Before this change, a chat grant held its own alias for the workspace's repository.
      const legacy = `${alias.slice(0, -1)}${alias.endsWith('0') ? '1' : '0'}`;
      await readyChat(sandbox, db => {
        const workspace = readWorkspaceScmGrant(db);
        if (workspace === null) throw new Error('Expected a workspace grant');
        const [grant] = listScopeGrants(db);
        writeScopeGrant(db, {
          ...grant,
          repository: workspace.repository,
          scm: { ...workspace.scm, alias: legacy },
        });
      });
      await expect(admit(legacy)).resolves.toEqual(admitted);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      // The renewal rewrites the chat's Git record with the workspace alias.
      expect(frame).toMatchObject({ type: 'session.credentials', git: { token: alias } });
      const [renewed] = await scopeGrants(stub);
      expect(renewed?.expiresAt).toBeGreaterThan(Date.now() + 60_000);
      expect(renewed).not.toHaveProperty('repository');
      expect(renewed).not.toHaveProperty('scm');
      await expect(admit(legacy)).resolves.toEqual(refused);
      await expect(admit(alias)).resolves.toEqual(admitted);
    });

    it('restarts a chat with the workspace alias after a wrapper restart', async () => {
      const sandbox = await readySandbox(kind);
      const sessionId = await readyChat(sandbox, () => {});
      sandbox.wrapper.close();
      const { wrapper } = await connect(sandbox.provider);
      await wrapper.hello({
        wrapperId: 'wr_scm_restarted',
        allocationId: sandbox.allocationId,
        sandboxV1: true,
      });
      const frames: string[] = [];
      let frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      while (frame !== null && frame.type !== 'session.prepare') {
        frames.push(frame.type);
        if (frame.type === 'sandbox.prepare')
          wrapper.send({
            type: 'sandbox.result',
            requestId: frame.requestId,
            ok: true,
            result: { outcome: 'blank', setupExecuted: false },
          });
        frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      }
      if (frame?.type !== 'session.prepare')
        throw new Error(
          `Expected a chat preparation after ${frames.join(',')}: ${JSON.stringify(
            (await sandbox.stub.status({ sessionId })).view
          )}`
        );
      const current = await readGrant(sandbox.stub);
      expect(frame.spec.git?.token).toBe(current?.scm.alias);
      expect(frame.credentials?.git?.token).toBe(current?.scm.alias);
      expect((await sandbox.stub.status({ sessionId })).view.state).toBe('preparing');
    });

    it('gives chats the workspace alias when a replacement restores the retained disk', async () => {
      const sandbox = await readySandbox(kind, {}, undefined, retainDisk);
      const { stub, provider } = sandbox;
      const disk = () =>
        runInDurableObject(stub, async (_instance, state) =>
          readWorkspaceSnapshotAllocation(drizzle(state.storage, { logger: false }))
        );
      await expect(prepareChat(stub)).resolves.toMatchObject({ state: 'preparing' });
      const first = await sandbox.wrapper.nextSkipping(
        ['heartbeat_ack', 'sandbox.process.credit'],
        5000
      );
      if (first?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      // An idle report confirms the disk, so a replacement restores it with no preparation.
      sandbox.wrapper.heartbeat(false, false, []);
      await waitFor(async () => expect((await disk())?.idleConnectionId).toBeTruthy());
      sandbox.wrapper.close();
      await waitFor(async () =>
        expect((await stub.getAllocationState()).kind).toBe('disconnected')
      );
      await runInDurableObject(stub, instance =>
        instance['platform'].enqueue(() =>
          instance['platform'].dispatch({ type: 'provider-gone', at: Date.now() })
        )
      );
      const { wrapper, allocationId } = await connect(provider, 1);
      expect((await disk())?.restore).toMatchObject({ confirmed: true, retained: true });
      await wrapper.hello({
        wrapperId: 'wr_scm_restored',
        allocationId,
        sandboxV1: true,
        workspaceSnapshots: true,
      });
      const resumed = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (resumed?.type !== 'session.prepare')
        throw new Error(`Expected the chat preparation, got ${resumed?.type}`);
      expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready');
      const grant = await readGrant(stub);
      expect(grant?.allocationId).toBe(allocationId);
      expect(grant?.scm.alias).not.toBe(sandbox.alias);
      expect(resumed.spec.git?.token).toBe(grant?.scm.alias);
      expect(resumed.credentials?.git?.token).toBe(grant?.scm.alias);
      const credential = grant!.scm.alias;
      await expect(
        kind === 'aws-ec2'
          ? stub.admitAwsScm(
              { instanceId: INSTANCE_ID, allocationId },
              {
                target: { url: TARGET, method: 'GET' },
                authorization: { authorization: `Bearer ${credential}` },
              }
            )
          : stub.resolveCredential({
              credential,
              outboundContainerId: fakeOutboundContainerId(SANDBOX_ID),
              url: TARGET,
              method: 'GET',
            })
      ).resolves.toEqual(sandbox.admitted);

      await expect(
        prepareChat(stub, {
          kiloSessionId: 'ses_cccccccccccccccccccccccccc',
          cloudAgentSessionId: 'workspace_77777777-7777-4777-8777-777777777777',
        })
      ).resolves.toMatchObject({ state: 'preparing' });
      const next = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 5000);
      if (next?.type !== 'session.prepare') throw new Error('Expected a chat preparation');
      expect(next.spec.git?.token).toBe(grant?.scm.alias);
    });

    it('fails a chat at its renewal when the workspace grant is gone', async () => {
      const sandbox = await readySandbox(kind);
      const sessionId = await readyChat(sandbox, db => revokeWorkspaceScmGrant(db));
      await runDurableObjectAlarm(sandbox.stub);
      // Only a new workspace preparation issues another grant, so the chat does not wait for its
      // own grant to expire.
      await waitFor(async () =>
        expect((await sandbox.stub.status({ sessionId })).view).toMatchObject({
          state: 'failed',
          reason: 'repository_access_failed',
        })
      );
    });
  });
});

describe('sandbox v1 workspace credential grant', () => {
  /** A two-repository environment on `placement`, adopted with no chat. */
  async function environmentStub(placement: Partial<WorkspaceSpecPayload> = {}) {
    return adoptedStub({
      mode: 'environment',
      directory: '/workspace',
      repositories: [
        { fullName: 'acme/web', branch: 'trunk' },
        { fullName: 'acme/api', branch: 'trunk' },
      ],
      environment: multiRepositoryEnvironment,
      environmentId: multiRepositoryEnvironment.environmentId,
      ...placement,
    });
  }

  /** Every Git token a preparation frame carries, with the frame's serialized form. */
  function frameGitTokens(frame: unknown) {
    if (
      typeof frame !== 'object' ||
      frame === null ||
      Reflect.get(frame, 'type') !== 'sandbox.prepare'
    )
      throw new Error('Expected sandbox preparation');
    const credentials = Reflect.get(frame, 'credentials') as SandboxPrepareCredentials | undefined;
    return {
      serialized: JSON.stringify(frame),
      tokens: [
        ...(credentials?.git === undefined ? [] : [credentials.git.token]),
        ...(credentials?.gitCredentials ?? []).map(entry => entry.token),
      ],
      hosts: (credentials?.gitCredentials ?? []).map(entry => entry.url),
    };
  }

  it.each([
    ['kilo-managed', {}],
    ['aws-ec2', ec2Placement],
  ] as const)(
    'sends only aliases bound to this sandbox in the %s preparation frame',
    async (_provider, placement) => {
      const { stub, provider } = await environmentStub(placement);
      // The Worker still resolves and sends provider tokens; none may reach the sandbox.
      await stub.prepareWorkspaceSandbox({
        spec: environmentPreparation(),
        credentials: {
          ...environmentCredentials(),
          git: { token: 'launch-token', platform: 'github' },
        },
      });
      const { wrapper, allocationId } = await connect(provider);
      await wrapper.hello({ wrapperId: 'wr_alias', allocationId, sandboxV1: true });
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      const { serialized, tokens, hosts } = frameGitTokens(frame);
      for (const raw of ['launch-token', 'web-token', 'api-token'])
        expect(serialized).not.toContain(raw);
      expect(tokens).toHaveLength(2);
      for (const token of tokens)
        expect(parseControlPlaneCredential(token)).toMatchObject({
          sandboxId: SANDBOX_ID,
          purpose: 'github',
        });
      expect(hosts).toEqual(['https://github.com/acme/api.git']);
      wrapper.close();
    }
  );

  it('clears the network-secret authority when a preparation carries only Git credentials', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { stub, provider } = await adoptedStub({}, { AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    await stub.prepareWorkspaceSandbox({
      spec: prepareSpec,
      credentials: {
        sessionId: prepareSpec.sessionId,
        networkSecrets: {
          SERVICE_TOKEN: {
            envelope: encryptWithPublicKey('fixture-value', publicKey),
            allowedHosts: ['api.example.com'],
            locations: ['header'],
          },
        },
      },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_secret_removed', allocationId, sandboxV1: true });
    async function acknowledgePrepare() {
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'blank', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      return frame.spec.env?.SERVICE_TOKEN;
    }
    const resolve = (credential: string) =>
      stub.resolveCredential({
        credential,
        outboundContainerId: fakeOutboundContainerId(SANDBOX_ID),
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const alias = await acknowledgePrepare();
    if (alias === undefined) throw new Error('Expected a workspace network alias');
    await expect(resolve(alias)).resolves.toMatchObject({ value: 'fixture-value' });
    // The profile dropped its last network secret: the Worker sends credentials with no secrets.
    await stub.prepareWorkspaceSandbox({
      spec: prepareSpec,
      credentials: { sessionId: prepareSpec.sessionId },
    });
    expect(await acknowledgePrepare()).toBeUndefined();
    await expect(resolve(alias)).resolves.toBeNull();
  });

  it('renews, replaces, expires and revokes a managed workspace alias without minting a chat grant', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const { stub, provider } = await adoptedStub({}, { AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    const secret = (value: string) => ({
      SERVICE_TOKEN: {
        envelope: encryptWithPublicKey(value, publicKey),
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      },
    });
    const original = secret('first-fixture-value');
    const prepare = (networkSecrets: ReturnType<typeof secret>) =>
      stub.prepareWorkspaceSandbox({
        spec: prepareSpec,
        credentials: { sessionId: prepareSpec.sessionId, networkSecrets },
      });
    await prepare(original);
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_egress', allocationId, sandboxV1: true });
    async function acknowledgePrepare() {
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
      expect(frame.credentials).not.toHaveProperty('kilo');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'blank', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      const alias = frame.spec.env?.SERVICE_TOKEN;
      if (alias === undefined) throw new Error('Expected a workspace network alias');
      return alias;
    }
    const resolve = (
      credential: string,
      outboundContainerId = fakeOutboundContainerId(SANDBOX_ID)
    ) =>
      stub.resolveCredential({
        credential,
        outboundContainerId,
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const initial = await acknowledgePrepare();
    await expect(resolve(initial)).resolves.toMatchObject({
      type: 'network',
      value: 'first-fixture-value',
    });
    await expect(resolve(initial, 'wrong-container')).resolves.toBeNull();

    await prepare(original);
    expect(await acknowledgePrepare()).toBe(initial);
    await prepare(secret('replacement-fixture-value'));
    const replacement = await acknowledgePrepare();
    expect(replacement).not.toBe(initial);
    await expect(resolve(initial)).resolves.toBeNull();
    await expect(resolve(replacement)).resolves.toMatchObject({
      type: 'network',
      value: 'replacement-fixture-value',
    });
    const started = stub.startWorkspaceProcess({
      processId: 'p-with-egress',
      argv: ['true'],
      timeoutMs: 5000,
    });
    const start = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
    if (start?.type !== 'sandbox.process.start') throw new Error('Expected the process frame');
    expect(start.env).toEqual({ SERVICE_TOKEN: replacement });
    wrapper.send({
      type: 'sandbox.result',
      requestId: start.requestId,
      ok: true,
      result: { processId: start.processId },
    });
    wrapper.send({ type: 'sandbox.process.exit', processId: start.processId, exitCode: 0 });
    await expect(started).resolves.toMatchObject({ ok: true });

    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      expect(db.select().from(routesTable).all()).toEqual([]);
      expect(db.select().from(networkSecretSnapshotsTable).all()[0]?.scope_id).toBe(
        `sandbox-v1/${WORKSPACE_ID}`
      );
      db.update(workspacePrepareGrantTable)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(workspacePrepareGrantTable.workspace_id, WORKSPACE_ID))
        .run();
    });
    await expect(resolve(replacement)).resolves.toBeNull();
    await prepare(original);
    const live = await acknowledgePrepare();
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    await expect(resolve(live)).resolves.toBeNull();
  });

  it('pins EC2 proxy hosts and uses only the live workspace parameter version', async () => {
    const fixture = await awsEgressFixture();
    const awsWorkspace = fixture.context.workspace!;
    awsWorkspace.sandboxId = SANDBOX_ID;
    fixture.context.sandboxId = SANDBOX_ID;
    fixture.context.allocation.providerRef = awsEc2Ref(awsWorkspace);
    fixture.context.grants = [];
    fixture.context.liveSessionIds = [];
    const { stub, provider } = await adoptedStub({
      provider: 'aws-ec2',
      allocation: 'aws-ec2-8g',
      providerBinding: { kind: 'aws-ec2', source: { kind: 'byoc', ...fixture.context.byoc } },
    });
    await runInDurableObject(stub, async instance => {
      Reflect.set(instance, 'awsEgressAdmission', fixture.api);
    });
    const installation = fixture.config.installation;
    const parameter = `/kilo/${installation}/secrets/22222222-2222-4222-8222-222222222222`;
    const prepare = (version: number) =>
      stub.prepareWorkspaceSandbox({
        spec: prepareSpec,
        credentials: {
          sessionId: prepareSpec.sessionId,
          networkSecrets: {
            SERVICE_TOKEN: {
              aws: { installation, parameter, version },
              allowedHosts: ['api.example.com'],
              locations: ['header'],
            },
          },
        },
      });
    await prepare(1);
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_aws_egress', allocationId, sandboxV1: true });
    async function finish() {
      const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
      if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
      wrapper.send({
        type: 'sandbox.result',
        requestId: frame.requestId,
        ok: true,
        result: { outcome: 'blank', setupExecuted: false },
      });
      await waitFor(async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
      );
      const alias = frame.spec.env?.SERVICE_TOKEN;
      if (alias === undefined) throw new Error('Expected a workspace alias');
      return alias;
    }
    const resolve = (credential: string) =>
      stub.resolveAwsNetworkSecret(fixture.proof, {
        credential,
        method: 'GET',
        url: 'https://api.example.com/data',
      });
    const initial = await finish();
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await storedProviderPin(state)).toMatchObject({
        provider: 'aws-ec2',
        configuration: { instanceType: 'm7i.large' },
        networkSecretHosts: ['api.example.com'],
      });
    });
    await expect(resolve(initial)).resolves.toMatchObject({
      kind: 'resolved',
      secret: { aws: { version: 1 } },
    });
    await prepare(1);
    expect(await finish()).toBe(initial);
    await prepare(2);
    const replacement = await finish();
    await expect(resolve(initial)).resolves.toEqual({ kind: 'unknown' });
    await expect(resolve(replacement)).resolves.toMatchObject({
      kind: 'resolved',
      secret: { aws: { version: 2 } },
    });
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage, { logger: false })
        .update(workspacePrepareGrantTable)
        .set({ expires_at: Date.now() - 1 })
        .where(eq(workspacePrepareGrantTable.workspace_id, WORKSPACE_ID))
        .run();
    });
    await expect(resolve(replacement)).resolves.toEqual({ kind: 'unknown' });
    await prepare(2);
    const live = await finish();
    await stub.deleteWorkspaceSandbox({ workspaceId: WORKSPACE_ID, kiloUserId: USER_ID });
    await expect(resolve(live)).resolves.toEqual({ kind: 'unknown' });
  });

  it('refuses a self-hosted GitLab repository on AWS before compute starts', async () => {
    const cloneUrl = 'https://gitlab.example.com/group/project.git';
    const { stub, provider } = await adoptedStub({
      ...ec2Placement,
      mode: 'repository',
      repositories: [{ fullName: 'group/project' }],
    });
    await expect(
      stub.prepareV1WorkspaceSandbox({
        spec: { ...prepareSpec, mode: 'repository', git: { url: cloneUrl, platform: 'gitlab' } },
        // The Worker still sends its own token; the sandbox never forwards it.
        credentials: {
          sessionId: prepareSpec.sessionId,
          git: { token: 'gitlab-token', platform: 'gitlab' },
        },
      })
    ).resolves.toEqual({
      error: {
        code: 'repository_access_denied',
        message: 'The sandbox cannot be given access to this repository',
        retryable: false,
      },
    });
    expect(provider.launchEnvs).toHaveLength(0);
  });

  it('fails a preparation whose credential broker never answers by its deadline', async () => {
    const { stub, provider } = await adoptedStub(
      { mode: 'repository', repositories: [{ fullName: 'o/r' }] },
      { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability: () => new Promise(() => {}) } }
    );
    await runInDurableObject(stub, async instance => {
      setTimers(instance, { routePreparationMs: 3_000 });
    });
    await stub.prepareWorkspaceSandbox({
      spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_broker_stalled', allocationId, sandboxV1: true });
    await waitFor(
      async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe(
          'repository_credential_unavailable'
        ),
      { timeout: 8_000 }
    );
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 200);
    expect(frame?.type).not.toBe('sandbox.prepare');
  });

  it('fails at once when one repository is refused and the broker never answers for another', async () => {
    const asked: string[] = [];
    const { stub, provider } = await adoptedStub(
      {
        mode: 'environment',
        directory: '/workspace',
        repositories: [
          { fullName: 'acme/web', branch: 'trunk' },
          { fullName: 'acme/api', branch: 'trunk' },
        ],
        environment: multiRepositoryEnvironment,
        environmentId: multiRepositoryEnvironment.environmentId,
      },
      {
        GIT_TOKEN_SERVICE: {
          issueGitHubSessionCapability: async (params: { githubRepo?: string }) => {
            asked.push(params.githubRepo ?? '');
            return params.githubRepo === 'acme/web'
              ? new Promise(() => {})
              : { success: false, reason: 'repository_not_installed' };
          },
        },
      }
    );
    // The production preparation deadline: only the broker bound may end the wait.
    await runInDurableObject(stub, async instance => {
      setTimers(instance, { grantIssueMs: 500 });
    });
    await stub.prepareWorkspaceSandbox({
      spec: environmentPreparation(),
      credentials: environmentCredentials(),
    });
    const { wrapper, allocationId } = await connect(provider);
    await wrapper.hello({ wrapperId: 'wr_broker_split', allocationId, sandboxV1: true });
    await waitFor(
      async () =>
        expect((await stub.getWorkspaceSandboxStatus()).workspace?.lastError).toBe(
          'repository_access_denied'
        ),
      { timeout: 5_000 }
    );
    expect(asked).toEqual(['acme/web', 'acme/api']);
    const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'], 200);
    expect(frame?.type).not.toBe('sandbox.prepare');
  });

  it('revokes the grant of a ready repository workspace when it stops', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
    });
    const { allocationId } = await prepareToReady(stub, provider, 'wr_repo_ready', false, {
      ...prepareSpec,
      mode: 'repository',
      git: { url: 'https://github.com/o/r' },
    });
    const grant = () =>
      runInDurableObject(stub, async (_instance, state) =>
        readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))
      );
    await expect(grant()).resolves.toMatchObject({ allocationId, workspaceId: WORKSPACE_ID });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await expect(grant()).resolves.toBeNull();
  });

  it('clones with an alias it issues, revokes it on stop and issues a new one on wake', async () => {
    const { stub, provider } = await adoptedStub({
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
    });
    const repository = {
      ...prepareSpec,
      mode: 'repository' as const,
      git: { url: 'https://github.com/o/r' },
    };
    // Called inside the DO: a refusal thrown across RPC is also reported as unhandled.
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.prepareWorkspaceSandbox({
          spec: { ...repository, git: { url: 'https://github.com/o/r?token=fixture' } },
        })
      ).rejects.toThrow('credential-free HTTP URL');
    });
    expect(provider.launchEnvs).toHaveLength(0);
    // No caller credential: the sandbox issues its own.
    await stub.prepareWorkspaceSandbox({ spec: repository });
    const first = await connect(provider);
    await first.wrapper.hello({
      wrapperId: 'wr_repo',
      allocationId: first.allocationId,
      sandboxV1: true,
    });
    const initial = frameGitTokens(
      await first.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(initial.tokens).toHaveLength(1);
    expect(parseControlPlaneCredential(initial.tokens[0]!)).toMatchObject({
      sandboxId: SANDBOX_ID,
      purpose: 'github',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toMatchObject({
        allocationId: first.allocationId,
      });
    });
    await expect(stub.stopWorkspaceSandbox()).resolves.toMatchObject({ stopRequested: true });
    await waitFor(async () => expect((await stub.getAllocationState()).kind).toBe('stopped'));
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toBeNull();
    });
    await expect(stub.wakeWorkspaceSandbox({})).resolves.toMatchObject({ preparing: true });
    const second = await connect(provider, 1);
    await second.wrapper.hello({
      wrapperId: 'wr_repo_wake',
      allocationId: second.allocationId,
      sandboxV1: true,
    });
    const woken = frameGitTokens(
      await second.wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit'])
    );
    expect(woken.tokens).toHaveLength(1);
    expect(woken.tokens[0]).not.toBe(initial.tokens[0]);
    expect(parseControlPlaneCredential(woken.tokens[0]!)).toMatchObject({
      sandboxId: SANDBOX_ID,
      purpose: 'github',
    });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))).toMatchObject({
        allocationId: second.allocationId,
      });
    });
  });

  it('stores the least-privilege grant and revokes it with the workspace', async () => {
    const { stub, provider } = await adoptedStub();
    await stub.prepareWorkspaceSandbox({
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
    const wrapper = trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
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
    await installTestDoubles(stub, provider);
    const reconnect = trackWrapper(
      await FakeWrapper.connect({
        sandboxId: SANDBOX_ID,
        credential: provider.launchEnvs[0]?.SANDBOX_CONTROL_CREDENTIAL ?? '',
      })
    );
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
