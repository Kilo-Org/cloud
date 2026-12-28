import { generateKeyPairSync } from 'node:crypto';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { type WorkspaceSpecPayload } from '../../src/control-plane/sandbox/workspace-spec.js';
import { awsEgressFixture } from '../fixtures/aws-egress.js';
import { awsEc2Ref } from '../../src/sandbox-control/aws-ec2-lifecycle.js';
import { parseControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { readWorkspaceScmGrant } from '../../src/control-plane/sandbox/workspace-scm-grant.js';
import {
  networkSecretSnapshots as networkSecretSnapshotsTable,
  routes as routesTable,
  workspacePrepareGrant as workspacePrepareGrantTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
import { fakeOutboundContainerId } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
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
  installTestDoubles,
  multiRepositoryEnvironment,
  prepareSpec,
  prepareToReady,
  trackWrapper,
} from './sandbox-v1-workspace.helpers.js';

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
