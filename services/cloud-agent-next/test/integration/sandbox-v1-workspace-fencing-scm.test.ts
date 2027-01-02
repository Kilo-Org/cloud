import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';
import { buildControlPlaneSessionRegistration } from '../../src/control-plane/session/registration.js';
import { chatMetadata } from '../../src/v1/chats.js';
import type { V1Auth } from '../../src/v1/auth.js';
import type { SandboxHandle } from '../../src/v1/workspaces.js';
import { buildControlPlaneSandboxSelection } from '../../src/session/control-plane-session-input.js';
import { readWorkspaceSnapshotAllocation } from '../../src/control-plane/sandbox/workspace-snapshot.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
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
  createFakeCredentialBroker,
  fakeOutboundContainerId,
  FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
} from './helpers/fake-credentials.js';
import { createRuntimeProxyMintingPeer } from './helpers/fake-session-peer.js';
import { waitFor } from './wait-for.js';
import { setTimers } from './helpers/sandbox-seams.js';
import {
  SANDBOX_ID,
  USER_ID,
  WORKSPACE_ID,
  adoptedStub,
  connect,
  ec2Placement,
  type fakeProvider,
  prepareSpec,
  retainDisk,
  spec,
} from './sandbox-v1-workspace.helpers.js';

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
        auth: {
          principal: { userId: USER_ID, orgId: null },
          credential: 'pat',
          previewCredential: {
            kind: 'pat',
            patId: '00000000-0000-4000-8000-000000000001',
            exp: 1,
          },
          scope: 'cloud-agent-next:sandboxes.v1.use',
          token: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
          revalidate: async () => true,
        } satisfies V1Auth,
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
          control: {} as SandboxHandle['control'],
          status: 'running',
          sandboxId,
          runtime: null,
          summaryUnavailable: false,
        } satisfies SandboxHandle,
        spec: spec({
          mode: 'repository',
          repositories: [{ fullName: 'o/r' }],
          ...(kind === 'aws-ec2' ? ec2Placement : {}),
        }),
        cloudAgentSessionId: chat.cloudAgentSessionId,
        kiloSessionId,
        runtimeAuth: { kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        model: 'kilo/test',
      });
      return stub.prepare(
        buildControlPlaneSessionRegistration(
          metadata,
          buildControlPlaneSandboxSelection(metadata, env, sandboxId)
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
