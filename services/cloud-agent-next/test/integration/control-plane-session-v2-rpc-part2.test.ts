import { evictAllDurableObjects, runInDurableObject } from 'cloudflare:test';

import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  RuntimeAuthorizationExpiredError,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';

import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';

import { readProviderPinJson } from '../../src/control-plane/sandbox/allocation-store.js';

import type { ControlPlaneSessionRegistration } from '../../src/control-plane/session/session-do.js';

import { generateSandboxId } from '../../src/sandbox-id.js';

import { sessionDoName } from '../../src/session-identity.js';
import { shouldCaptureCloudAgentException } from '../../src/sentry.js';
import { type SessionMetadata } from '../../src/persistence/session-metadata.js';
import { getWorktreeWorkspacePath } from '../../src/workspace.js';
import { withStackedWorkspaceInstruction } from '../../src/session/stacked-workspace-instruction.js';

import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { createFakeProvider } from './helpers/fake-provider.js';
import { installSandbox } from './helpers/sandbox-fixture.js';
import { waitFor } from './wait-for.js';
import { router } from '../../src/router/auth.js';
import { createSessionManagementHandlers } from '../../src/router/handlers/session-management.js';
const stopTestAccess = vi.hoisted(() => new Map<string, string>());
vi.mock(import('../../src/session-access.js'), async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    requireCurrentSessionAccess: async request => {
      const session = stopTestAccess.get(request.cloudAgentSessionId);
      return request.kiloUserId === USER_ID && session
        ? { kiloSessionId: session, organizationId: ORG_ID }
        : actual.requireCurrentSessionAccess(request);
    },
  };
});
import {
  BYOC,
  ORG_ID,
  USER_ID,
  authorizationFor,
  kiloSessionId,
  messageId,
  metadata,
  newSessionId,
  promptPayload,
  readGeneratedTitleAiCalls,
  readGeneratedTitlePersists,
  readRegistration,
  readSandboxRouteRow,
  readStoredRegistration,
  registerRpcCleanup,
  runtimeAuthorizedKiloToken,
  sealFor,
  sessions,
  setupGeneratedTitleSession,
} from './helpers/control-plane-session-v2-rpc-test-helpers.js';

registerRpcCleanup();
describe('SandboxSessionV2 worker RPC surface (part 2)', () => {
  it('acknowledges an ordinary absent personal delete with the null-generation receipt', async () => {
    const sessionId = newSessionId();
    const identity = {
      ownerId: USER_ID,
      cloudAgentSessionId: sessionId,
      kiloSessionId: kiloSessionId(),
    };
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const target = await stub.preparePersonalSessionDeletion(identity);
    if (target?.kind !== 'absent') throw new Error('Expected an absent runtime');
    await expect(stub.deletePersonalSessionIfCurrent(target.receipt)).resolves.toBe(true);
    await evictAllDurableObjects();
    await expect(stub.preparePersonalSessionDeletion(identity)).resolves.toEqual({
      kind: 'deleted',
      receipt: target.receipt,
    });
  });

  const botStopPhases = ['reserved', 'accepted', 'preparing'];
  it.each(botStopPhases)('requires a durable bot Stop receipt (%s)', async phase => {
    const issued = phase !== 'reserved';
    const sessionId = newSessionId();
    const delegationId = sessionId.slice('workspace_'.length);
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
      kiloToken: 'fixture-runtime-token',
    });
    const initialMessageId = messageId();
    const input = {
      metadata: {
        ...registered,
        auth: { ...registered.auth, botRuntime: true as const },
        initialMessage: {
          id: initialMessageId,
          turn: { type: 'prompt' as const, prompt: 'Original' },
        },
      },
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    const ownership = {
      sessionId: registered.auth.kiloSessionId,
      cloudAgentSessionId: sessionId,
      kiloUserId: USER_ID,
      organizationId: ORG_ID,
      createdOnPlatform: 'slack',
    };
    const stopRequest = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(url instanceof URL ? url.href : url).toBe(
        `${UTS_ENDPOINTS.development.issuer}/internal/delegations/revoke`
      );
      expect(init?.method).toBe('POST');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-sts');
      expect(init?.body).toBe(JSON.stringify({ delegation_id: delegationId }));
      return new Response(null, { status: 204 });
    });
    if (phase !== 'preparing')
      stopRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await runInDurableObject(stub, async (instance, state) => {
      const { STS, ENVIRONMENT, SESSION_INGEST } = instance.env;
      const rows = new Set(issued ? [] : [ownership.sessionId]);
      Object.assign(instance.env, {
        SESSION_INGEST: {
          async createSessionForCloudAgent() {
            rows.add(ownership.sessionId);
            return {
              status: 'ready',
              clone: { sessionId: ownership.sessionId, copiedItemCount: 0 },
            };
          },
        },
      });
      instance.env.ENVIRONMENT = 'development';
      instance.env.STS = {
        async mintTokens() {
          return {
            status: 'ok',
            tokens: [
              {
                status: 'issued',
                audience: 'uts',
                scope: 'uts:delegation-renew',
                token: 'fixture-sts',
                jti: 'fixture-sts-id',
                expiresAt: Math.floor(Date.now() / 1000) + 600,
              },
            ],
          };
        },
      };
      instance.sandboxPeerFor = () => null;
      try {
        const now = Math.floor(Date.now() / 1000);
        await state.storage.put('bot_runtime_reservation', {
          binding: {
            grantId: crypto.randomUUID(),
            subject: USER_ID,
            target: `installation:${crypto.randomUUID()}`,
            organizationId: ORG_ID,
            purpose: 'slack-bot',
          },
          sessionId,
          deadline: now + 86_400,
          kiloSessionId: registered.auth.kiloSessionId,
          initialMessageId,
          intentFingerprint: 'a'.repeat(64),
        });
        if (issued) {
          await state.storage.put('bot_runtime_lease', {
            delegationId,
            token: registered.auth.kilocodeToken,
            expiresAt: now + 300,
            state: 'active',
          });
          await expect(instance.registerSessionFromMetadata(input, ownership)).resolves.toEqual({
            success: true,
          });
        }
        if (!issued) {
          const resumeRegistration = Promise.withResolvers<void>();
          const lateRegistration = resumeRegistration.promise.then(() =>
            instance.registerSessionFromMetadata(input, ownership)
          );
          expect(await instance.getMetadata()).toBeNull();
          expect(await instance.hasBotReservation()).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('revocation-pending');
          expect(await instance.hasBotReservation()).toBe(true);
          expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
          expect(rows.has(ownership.sessionId)).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('deleted');
          rows.delete(ownership.sessionId);
          resumeRegistration.resolve();
          await expect(lateRegistration).resolves.toMatchObject({ success: false });
          expect(await instance.getMetadata()).toBeNull();
          expect(rows.has(ownership.sessionId)).toBe(false);
          expect(await instance.hasBotReservation()).toBe(false);
          expect(await state.storage.get('bot_launch_consumed')).toBe(true);
          await expect(instance.deleteSession()).resolves.toBe('deleted');
          expect(stopRequest).toHaveBeenCalledTimes(2);
          return;
        }
        const peer = new FakeSandboxPeer();
        peer.prepareView = peer.view(phase === 'preparing' ? 'preparing' : 'ready');
        instance.sandboxPeerFor = () => peer;
        const live = promptPayload(messageId());
        await expect(instance.send(live)).resolves.toEqual({ type: 'ok' });
        if (phase === 'preparing') {
          peer.cancelWorkspaceError = new Error('Sandbox cancellation unavailable');
          stopTestAccess.set(sessionId, ownership.sessionId);
          const caller = router(createSessionManagementHandlers()).createCaller({
            env: instance.env,
            userId: USER_ID,
            authToken: 'fixture-control-token',
            request: new Request('https://worker.test/trpc/interruptSession'),
          });
          await expect(caller.interruptSession({ sessionId })).rejects.toMatchObject({
            code: 'CONFLICT',
          });
          expect(await instance.getSession()).toMatchObject({
            messages: [{ messageId: live.messageId, state: 'cancelled' }],
          });
          expect(stopRequest).toHaveBeenCalledTimes(1);
          const attempts = peer.cancelWorkspaceCalls.length;
          expect(attempts).toBeGreaterThan(0);
          peer.stopEpoch = 1;
          peer.stopAt = Date.now();
          peer.workspacePreparing = false;
          peer.prepareView = { state: 'unknown' };
          peer.cancelWorkspaceError = null;
          await expect(caller.interruptSession({ sessionId })).resolves.toMatchObject({
            success: true,
          });
          expect(peer.cancelWorkspaceCalls).toHaveLength(attempts + 1);
          await expect(caller.interruptSession({ sessionId })).resolves.toMatchObject({
            success: false,
            message: 'No session work to interrupt',
          });
          expect(peer.cancelWorkspaceCalls).toHaveLength(attempts + 1);
          expect(stopRequest).toHaveBeenCalledTimes(1);
          return;
        }
        expect(await instance.getSession()).toMatchObject({
          messages: [{ messageId: live.messageId, state: 'accepted' }],
        });
        const permissionId = 'pending-bot-permission';
        await instance.onEvents({
          events: [
            {
              type: 'permission.asked',
              properties: { id: permissionId, sessionID: registered.auth.kiloSessionId },
            },
          ],
        });
        expect((await instance.getPendingInteractions()).permissions).toMatchObject([
          { id: permissionId },
        ]);
        const lateMessage = promptPayload(messageId());
        const releaseSend = Promise.withResolvers<void>();
        const delayedSend = releaseSend.promise.then(() => instance.send(lateMessage));
        await expect(instance.stop()).resolves.toEqual({ state: 'workspace-stop-retry' });
        await expect(
          instance.answer({
            sessionId,
            reply: { action: 'permission', permissionId, response: 'once' },
          })
        ).resolves.toBe('not_connected');
        expect(peer.answerCalls).toEqual([]);
        expect(peer.abortCalls).toEqual([sessionId]);
        expect(await instance.getSession()).toMatchObject({
          messages: [{ messageId: live.messageId, state: 'cancelled' }],
        });
        await instance.onRoute(peer.view('ready'));
        await instance.alarm();
        expect(peer.prepareCalls).toHaveLength(1);
        expect(peer.deliverCalls).toHaveLength(1);
        await expect(instance.getRuntimeAuthorizationStatus()).resolves.toEqual({
          state: 'revoked',
        });
        stopRequest.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(instance.deleteSession()).resolves.toBe('revocation-pending');
        await expect(instance.send(lateMessage)).resolves.toEqual({ type: 'bot-runtime-stopped' });
        expect((await instance.getMetadata())?.identity.sessionId).toBe(sessionId);
        expect(await state.storage.get('bot_runtime_stop')).toBe('pending');
        expect(await state.storage.get('bot_launch_consumed')).toBeUndefined();
        await expect(instance.stop()).resolves.toEqual({ interrupted: true });
        await expect(instance.stop()).resolves.toEqual({ interrupted: false });
        releaseSend.resolve();
        await expect(delayedSend).resolves.toEqual({ type: 'bot-runtime-stopped' });
        await expect(instance.getMessageResult(lateMessage.messageId)).resolves.toEqual({
          type: 'message-not-found',
        });
        await expect(instance.registerSessionFromMetadata(input, ownership)).resolves.toMatchObject(
          {
            success: false,
            rejectionReason: 'invalid_input',
          }
        );
        expect(stopRequest).toHaveBeenCalledTimes(3);
      } finally {
        stopTestAccess.delete(sessionId);
        Object.assign(instance.env, { STS, ENVIRONMENT, SESSION_INGEST });
      }
    });
  });

  it.each([undefined, [], ['example.com']].map(egressAllowlist => ({ egressAllowlist })))(
    'retains registration policy after eviction and rejects changed replays %j',
    async ({ egressAllowlist }) => {
      const sessionId = newSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      let stub = sessions.getByName(sessionId);
      const registered = metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        sandboxProvider: 'cloudflare-containers',
        egressMode: 'allowlist',
        egressAllowlist,
      });
      const input = {
        metadata: registered,
        sandboxSelection: {
          provider: 'cloudflare-containers' as const,
          egressMode: 'allowlist' as const,
          egressAllowlist,
        },
      };
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      await evictAllDurableObjects();
      stub = sessions.getByName(sessionId);
      const persisted = (await stub.getMetadata()) as SessionMetadata | null;
      expect(persisted?.workspace?.egressAllowlist).toEqual(egressAllowlist);
      expect(persisted?.workspace?.egressMode).toBe('allowlist');
      expect((await readRegistration(stub))?.sandboxSelection?.egressMode).toBe('allowlist');
      expect((await readRegistration(stub))?.sandboxSelection?.egressAllowlist).toEqual(
        egressAllowlist
      );
      await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
      for (const changed of [undefined, ['other.example.com']]) {
        const changedSelection = { ...input.sandboxSelection, egressAllowlist: changed };
        const expected =
          egressAllowlist === undefined && changed === undefined
            ? { success: true }
            : { success: false, code: 'BAD_REQUEST', failureBoundary: 'registration' };
        const result = await stub.registerSessionFromMetadata({
          metadata: {
            ...registered,
            workspace: { ...registered.workspace, egressAllowlist: changed },
          },
          sandboxSelection: changedSelection,
        });
        expect(result).toMatchObject(expected);
        expect(
          await stub.registerSessionFromMetadata({ ...input, sandboxSelection: changedSelection })
        ).toMatchObject(expected);
      }
      if ((egressAllowlist?.length ?? 0) === 0) {
        await expect(
          stub.registerSessionFromMetadata({
            metadata: {
              ...registered,
              workspace: { ...registered.workspace, egressAllowlist: [] },
            },
            sandboxSelection: { ...input.sandboxSelection, egressAllowlist: [] },
          })
        ).resolves.toMatchObject(
          egressAllowlist === undefined
            ? { success: false, rejectionReason: 'intent_mismatch' }
            : { success: true }
        );
      }
      for (const egressMode of [undefined, 'unrestricted'] as const) {
        const changedMetadata = {
          ...registered,
          workspace: { ...registered.workspace, egressMode, egressAllowlist: undefined },
        };
        const changedSelection = {
          ...input.sandboxSelection,
          egressMode,
          egressAllowlist: undefined,
        };
        for (const replay of [
          { metadata: changedMetadata, sandboxSelection: changedSelection },
          { metadata: registered, sandboxSelection: changedSelection },
          { metadata: changedMetadata, sandboxSelection: input.sandboxSelection },
        ]) {
          await expect(stub.registerSessionFromMetadata(replay)).resolves.toMatchObject({
            success: false,
            code: 'BAD_REQUEST',
          });
        }
      }
    }
  );

  it('rejects a changed initial-create egress policy', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    await runInDurableObject(stub, instance => {
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      sandboxProvider: 'cloudflare-containers',
      egressMode: 'allowlist',
      egressAllowlist: [],
    });
    const input = {
      metadata: registered,
      message: promptPayload(messageId()),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        egressMode: 'allowlist' as const,
        egressAllowlist: [],
      },
    };
    await expect(stub.createSessionWithInitialAdmission(input)).resolves.toMatchObject({
      success: true,
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: { ...registered, workspace: { ...registered.workspace, egressAudit: true } },
        sandboxSelection: { ...input.sandboxSelection, egressAudit: true },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(stub.createSessionWithInitialAdmission(input)).resolves.toMatchObject({
      success: true,
    });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: { ...registered.workspace, egressAllowlist: ['example.com'] },
        },
        sandboxSelection: {
          provider: 'cloudflare-containers',
          egressMode: 'allowlist',
          egressAllowlist: ['example.com'],
        },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: { ...registered.workspace, egressAllowlist: undefined },
        },
        sandboxSelection: { provider: 'cloudflare-containers', egressMode: 'allowlist' },
      })
    ).resolves.toMatchObject({ success: true });
    await expect(
      stub.createSessionWithInitialAdmission({
        ...input,
        metadata: {
          ...registered,
          workspace: {
            ...registered.workspace,
            egressMode: 'unrestricted',
            egressAllowlist: undefined,
          },
        },
        sandboxSelection: { provider: 'cloudflare-containers', egressMode: 'unrestricted' },
      })
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
  });

  it('accepts explicit unrestricted on a non-container provider and rejects an omitted selection', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId,
      sandboxProvider: 'cloudflare',
      egressMode: 'unrestricted',
    });
    await expect(
      stub.registerSessionFromMetadata({
        metadata: registered,
        sandboxSelection: { provider: 'cloudflare', egressMode: 'unrestricted' },
      })
    ).resolves.toEqual({ success: true });
    await evictAllDurableObjects();
    const persisted = (await stub.getMetadata()) as SessionMetadata | null;
    expect(persisted?.workspace?.egressMode).toBe('unrestricted');
    await expect(
      stub.registerSessionFromMetadata({
        metadata: { ...registered, workspace: { ...registered.workspace, egressMode: undefined } },
        sandboxSelection: { provider: 'cloudflare' },
      })
    ).resolves.toMatchObject({ success: false, rejectionReason: 'intent_mismatch' });
  });

  it('records the Worker selection, carries it to the sandbox pin, and admits the turn', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    // A deliberately different sandbox id than the DO would derive for this
    // session: proves the DO records the given selection and never re-derives (H2).
    const providedSandboxId = await generateSandboxId('other_session');
    const provider = createFakeProvider();
    const sandboxStub = await installSandbox(providedSandboxId, provider);

    const sessionStub = sessions.getByName(sessionId);
    const firstMessageId = messageId();
    const result = await sessionStub.createSessionWithInitialAdmission({
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloId,
        sandboxId: providedSandboxId,
        sandboxProvider: 'aws-ec2',
        kiloToken: runtimeAuthorizedKiloToken(),
        // A generic git remote avoids the direct managed-GitHub path.
        repository: {
          type: 'git',
          url: 'https://github.com/acme/widgets.git',
          platform: 'github',
        },
      }),
      message: promptPayload(firstMessageId),
      sandboxSelection: { provider: 'aws-ec2', allocationName: 'alloc_test', byoc: BYOC },
    });

    // M2: legacy admission ack shape.
    expect(result).toEqual({
      success: true,
      outcome: 'queued',
      messageId: firstMessageId,
      compatibilityDelivery: 'queued',
    });

    // H2: the provided sandbox id is used verbatim.
    const registration = await readRegistration(sessionStub);
    expect(registration?.sandboxId).toBe(providedSandboxId);
    expect(registration?.sandboxSelection).toMatchObject({
      provider: 'aws-ec2',
      allocationName: 'alloc_test',
    });
    // Low: the raw Kilo token never reaches the route spec.
    expect(
      (registration?.spec.env as Record<string, string> | undefined)?.KILOCODE_TOKEN
    ).toBeUndefined();

    // The session is prepared.
    await expect(sessionStub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'preparing' },
      messages: [{ messageId: firstMessageId, state: 'queued' }],
    });

    // AWS pins each physical allocation under its own immutable name.
    const allocation = await sandboxStub.getAllocationState();
    expect(allocation.allocationId).toEqual(expect.any(String));
    expect(allocation.provider).toBe('aws-ec2');
    const pin = await runInDurableObject(sandboxStub, (_instance, state) =>
      readProviderPinJson(drizzle(state.storage, { logger: false }))
    );
    expect(JSON.parse(String(pin)).allocationName).toBe(
      `sbx-${allocation.allocationId?.replaceAll('-', '')}`
    );
    expect(provider.createCalls).toBe(1);

    // The stored route keeps isolation for legacy wrappers. Preparation removes
    // it on the wire only after this allocation negotiates a shared runtime.
    const row = await readSandboxRouteRow(sandboxStub, sessionId);
    expect(row.state).toBe('preparing');
    expect(row.spec.runtimeIsolation).toBe('per-session');
    const kilo = row.spec.kilo as { token?: string; scopeId?: string } | undefined;
    expect(typeof kilo?.token).toBe('string');
    expect((kilo?.token ?? '').length).toBeGreaterThan(0);
    expect(kilo?.scopeId).toBe(sessionId);
  });

  it('registers a worktree sibling from metadata through the DO', async () => {
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const identityPath = getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId);
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);

    const startStub = sessions.getByName(sessionId);
    await startStub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId, worktreeId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });

    // H3: the sibling registers through the DO, which builds the registration.
    const siblingStub = sessions.getByName(siblingId);
    const siblingResult = await siblingStub.registerSessionFromMetadata({
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionId: kiloSessionId(),
        sandboxId,
        worktreeId,
        workspacePath: identityPath,
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(siblingResult).toEqual({ success: true });

    // The sibling prepares on the same sandbox once it has a message.
    await siblingStub.send(promptPayload(messageId()));

    const siblingRegistration = await readRegistration(siblingStub);
    expect(siblingRegistration?.sandboxId).toBe(sandboxId);
    expect(siblingRegistration?.spec.directory).toBe('/workspace/app');
    // scopeId follows the worktree id.
    expect(
      (await readSandboxRouteRow(sandboxStub, siblingId)).spec.kilo as { scopeId?: string }
    ).toMatchObject({ scopeId: worktreeId });

    // H3: grouped metadata is stored and readable.
    const stored = await siblingStub.getMetadata();
    expect(stored?.identity.sessionId).toBe(siblingId);
    expect(stored?.workspace?.worktreeId).toBe(worktreeId);
    // The stored metadata keeps the identity worktree path; only the route spec
    // directory is the isolated checkout.
    expect(stored?.workspace?.workspacePath).toBe(identityPath);
  });

  it('batches changed worktree base adoption writes and skips no-op adoption writes', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    const baselineMetadata = await stub.getMetadata();
    const baselineRegistration = await readStoredRegistration(stub);
    expect(baselineMetadata?.repository).toMatchObject(initialBase);
    expect(baselineRegistration?.spec).toMatchObject(initialBase);

    const adoptionPuts: Array<Record<string, unknown>> = [];
    await runInDurableObject(stub, async (instance, state) => {
      const put = state.storage.put.bind(state.storage);
      vi.spyOn(state.storage, 'put').mockImplementation(async (key, value) => {
        if (typeof key === 'string') {
          if (key === 'session_metadata' || key === 'control_plane_session') {
            adoptionPuts.push({ [key]: value });
          }
          return put(key, value);
        }
        const entries = key as Record<string, unknown>;
        if ('session_metadata' in entries || 'control_plane_session' in entries) {
          adoptionPuts.push(entries);
        }
        return put(key);
      });

      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(adoptionPuts[0]).toHaveProperty('session_metadata');
      expect(adoptionPuts[0]).toHaveProperty('control_plane_session');

      const adoptedMetadata = await instance.getMetadata();
      const adoptedRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(adoptedMetadata?.repository).toMatchObject(adoptedBase);
      expect(adoptedMetadata).not.toEqual(baselineMetadata);
      expect(adoptedRegistration?.spec).toMatchObject(adoptedBase);
      expect(adoptedRegistration).not.toEqual(baselineRegistration);

      adoptionPuts.length = 0;
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(0);
      await expect(instance.getMetadata()).resolves.toEqual(adoptedMetadata);
      await expect(
        state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
      ).resolves.toEqual(adoptedRegistration);
    });
  });

  it('writes only the changed worktree base adoption blob when one target differs', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    const nextBase = { baseBranch: 'staging', baseSha: 'c'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      const baselineRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(baselineRegistration).toBeDefined();

      const adoptionPuts: Array<Record<string, unknown>> = [];
      const put = state.storage.put.bind(state.storage);
      vi.spyOn(state.storage, 'put').mockImplementation(async (key, value) => {
        if (typeof key === 'string') {
          if (key === 'session_metadata' || key === 'control_plane_session') {
            adoptionPuts.push({ [key]: value });
          }
          return put(key, value);
        }
        const entries = key as Record<string, unknown>;
        if ('session_metadata' in entries || 'control_plane_session' in entries) {
          adoptionPuts.push(entries);
        }
        return put(key);
      });

      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!).sort()).toEqual([
        'control_plane_session',
        'session_metadata',
      ]);

      // Registration is stale while metadata already matches: only the registration blob is written.
      adoptionPuts.length = 0;
      Object.assign(instance, { registration: baselineRegistration });
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!)).toEqual(['control_plane_session']);
      expect(adoptionPuts[0]!.control_plane_session).toMatchObject({
        spec: { ...adoptedBase },
      });

      // Metadata changes while no registration is present: only the metadata blob is written.
      adoptionPuts.length = 0;
      Object.assign(instance, { registration: null });
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...nextBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(1);
      expect(Object.keys(adoptionPuts[0]!)).toEqual(['session_metadata']);
      await expect(instance.getMetadata()).resolves.toMatchObject({
        repository: nextBase,
      });
      await expect(
        state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
      ).resolves.toMatchObject({ spec: { ...adoptedBase } });

      // With metadata already matching and no registration, adoption remains write-free.
      adoptionPuts.length = 0;
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...nextBase })
      ).resolves.toEqual({ ok: true });
      expect(adoptionPuts).toHaveLength(0);
    });
  });

  it('recomputes adopted base metadata and registration from the queued snapshot', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      // Normalize the stacked instruction for the initial base so re-adopting it
      // is a no-op while a queued adoption is using a stale snapshot.
      await expect(
        instance.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...initialBase })
      ).resolves.toEqual({ ok: true });
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      const enqueue = (
        instance as unknown as {
          enqueue<T>(operation: string, task: () => Promise<T>): Promise<T>;
        }
      ).enqueue.bind(instance);
      const ahead = enqueue('testBlocker', async () => {
        await blocker;
      });
      // Both calls queue while the metadata still holds the initial base. The first
      // adopts `release`; the second must recompute against `release` rather than the
      // pre-queue initial snapshot so metadata and registration end on the same base.
      const adoptRelease = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...adoptedBase,
      });
      const adoptInitial = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...initialBase,
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      releaseBlocker();
      await ahead;
      await expect(adoptRelease).resolves.toEqual({ ok: true });
      await expect(adoptInitial).resolves.toEqual({ ok: true });

      const finalMetadata = await instance.getMetadata();
      const finalRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(finalMetadata?.repository).toMatchObject(initialBase);
      expect(finalRegistration?.spec).toMatchObject(initialBase);
    });
  });

  it('keeps a queued worktree base adoption when a null-result outcome queues behind it', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionId);
    const initialBase = { baseBranch: 'main', baseSha: 'a'.repeat(40) };
    const adoptedBase = { baseBranch: 'release', baseSha: 'b'.repeat(40) };
    await expect(
      stub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          repository: { type: 'github', repo: 'acme/widgets', ...initialBase },
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({ success: true });

    await runInDurableObject(stub, async (instance, state) => {
      const persistBranchOperation = (
        instance as unknown as {
          persistWorktreeBranchOperation(outcome: unknown): Promise<void>;
        }
      ).persistWorktreeBranchOperation.bind(instance);
      const enqueue = (
        instance as unknown as {
          enqueue<T>(operation: string, task: () => Promise<T>): Promise<T>;
        }
      ).enqueue.bind(instance);
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>(resolve => {
        releaseBlocker = resolve;
      });
      const ahead = enqueue('testBlocker', async () => {
        await blocker;
      });
      const adoptRelease = instance.adoptWorktreeBase({
        expectedWorktreeId: worktreeId,
        ...adoptedBase,
      });
      // Let the adoption enqueue ahead of the branch outcome.
      await new Promise(resolve => setTimeout(resolve, 0));
      // The outcome has null base fields, so the queued fallback must come from
      // the current metadata snapshot (release) instead of the pre-queue one.
      const branchOperation = persistBranchOperation({
        status: 'unchanged',
        operation: 'sync',
        branch: 'feature',
        baseBranch: null,
        baseSha: null,
        previousRemoteSha: null,
        remoteSha: null,
        headSha: 'c'.repeat(40),
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      releaseBlocker();
      await ahead;
      await expect(adoptRelease).resolves.toEqual({ ok: true });
      await expect(branchOperation).resolves.toBeUndefined();

      const finalMetadata = await instance.getMetadata();
      const finalRegistration =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      expect(finalMetadata?.repository).toMatchObject(adoptedBase);
      expect(finalRegistration?.spec).toMatchObject(adoptedBase);
    });
  });

  it('replays a repeated sibling register and rejects a changed intent (N3)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const otherSandboxId = await generateSandboxId(`${sessionId}_other`);
    const secret = 'test-nextauth-secret';
    const seal = await sealFor(sessionId, secret);
    const storedDirectory = getWorktreeWorkspacePath(
      ORG_ID,
      USER_ID,
      `worktree_${crypto.randomUUID()}`
    );

    const sessionStub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => peer;
    });

    const input = (id: string, sbx: string) => ({
      metadata: metadata({
        sessionId: id,
        kiloSessionId: kiloSessionId(),
        sandboxId: sbx,
        kiloToken: runtimeAuthorizedKiloToken(),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
      runtimeAuthorizationSeal: seal,
    });

    // The first register stores the seal; the repeat must replay success before
    // touching the seal (a naive unseal would fail "already installed").
    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, sandboxId))
    ).resolves.toEqual({ success: true });

    // Seed a registration whose directory predates this change; a replay must
    // keep that stored directory rather than rebuilding the isolated one.
    await runInDurableObject(sessionStub, async (instance, state) => {
      const stored =
        await state.storage.get<ControlPlaneSessionRegistration>('control_plane_session');
      if (!stored) throw new Error('expected a stored registration');
      const legacy = { ...stored, spec: { ...stored.spec, directory: storedDirectory } };
      await state.storage.put('control_plane_session', legacy);
      Object.assign(instance, { registration: legacy });
    });

    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, sandboxId))
    ).resolves.toEqual({ success: true });
    await expect(readRegistration(sessionStub)).resolves.toMatchObject({
      spec: { directory: storedDirectory },
    });

    // A subsequent prepare frame carries the stored old directory.
    await sessionStub.send(promptPayload(messageId()));
    expect(peer.prepareCalls[0]?.spec.directory).toBe(storedDirectory);

    // A changed sandbox id is a different intent.
    await expect(
      sessionStub.registerSessionFromMetadata(input(sessionId, otherSandboxId))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('replays a repeated create and rejects a different initial messageId', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    await installSandbox(sandboxId, provider);
    const sessionStub = sessions.getByName(sessionId);
    const first = messageId();
    const second = messageId();
    const createInput = (id: string) => ({
      metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
      message: promptPayload(id),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(first))
    ).resolves.toMatchObject({ success: true, messageId: first });

    // M3: same identity/repository/sandbox/message replays.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(first))
    ).resolves.toMatchObject({ success: true, messageId: first });

    // M3: a different initial messageId is rejected.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput(second))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('gives a session one registration across repeated create and register calls', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const otherSandboxId = await generateSandboxId(`${sessionId}_other`);
    const kiloId = kiloSessionId();
    const sessionStub = sessions.getByName(sessionId);
    const first = messageId();
    const createInput = (input: {
      sandboxId: string;
      kiloToken?: string;
      egressAllowlist?: string[];
    }) => ({
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloId,
        sandboxId: input.sandboxId,
        ...(input.kiloToken === undefined ? {} : { kiloToken: input.kiloToken }),
        ...(input.egressAllowlist === undefined
          ? {}
          : { egressMode: 'allowlist' as const, egressAllowlist: input.egressAllowlist }),
      }),
      message: promptPayload(first),
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        ...(input.egressAllowlist === undefined
          ? {}
          : { egressMode: 'allowlist' as const, egressAllowlist: input.egressAllowlist }),
      },
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput({ sandboxId }))
    ).resolves.toMatchObject({ success: true, messageId: first });
    const stored = await readStoredRegistration(sessionStub);
    expect(stored?.sandboxId).toBe(sandboxId);

    // A repeat that names another sandbox is a different intent.
    await expect(
      sessionStub.createSessionWithInitialAdmission(createInput({ sandboxId: otherSandboxId }))
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
    // A repeat that names another egress policy is a different intent too.
    await expect(
      sessionStub.createSessionWithInitialAdmission(
        createInput({ sandboxId, egressAllowlist: ['other.example.com'] })
      )
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });

    // A repeat with the same parameters returns the ack, whatever token it carries.
    await expect(
      sessionStub.createSessionWithInitialAdmission(
        createInput({ sandboxId, kiloToken: 'rotated-create-token' })
      )
    ).resolves.toMatchObject({ success: true, messageId: first });

    await expect(readStoredRegistration(sessionStub)).resolves.toEqual(stored);

    // The register call follows the same rules.
    const siblingId = newSessionId();
    const siblingSandboxId = await generateSandboxId(siblingId);
    const siblingOtherSandboxId = await generateSandboxId(`${siblingId}_other`);
    const siblingStub = sessions.getByName(siblingId);
    const siblingKiloId = kiloSessionId();
    const registerInput = (input: { sandboxId: string; kiloToken?: string }) => ({
      metadata: metadata({
        sessionId: siblingId,
        kiloSessionId: siblingKiloId,
        sandboxId: input.sandboxId,
        ...(input.kiloToken === undefined ? {} : { kiloToken: input.kiloToken }),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    });

    await expect(
      siblingStub.registerSessionFromMetadata(registerInput({ sandboxId: siblingSandboxId }))
    ).resolves.toEqual({ success: true });
    const siblingStored = await readStoredRegistration(siblingStub);
    const siblingMetadata = await siblingStub.getMetadata();
    expect(siblingStored?.sandboxId).toBe(siblingSandboxId);

    await expect(
      siblingStub.registerSessionFromMetadata(registerInput({ sandboxId: siblingOtherSandboxId }))
    ).resolves.toMatchObject({ success: false, code: 'BAD_REQUEST' });
    await expect(
      siblingStub.registerSessionFromMetadata(
        registerInput({ sandboxId: siblingSandboxId, kiloToken: 'rotated-sibling-token' })
      )
    ).resolves.toEqual({ success: true });

    await expect(readStoredRegistration(siblingStub)).resolves.toEqual(siblingStored);
    await expect(siblingStub.getMetadata()).resolves.toEqual(siblingMetadata);
  });

  it('rejects invalid create input with the legacy failure shape (M2)', async () => {
    const sessionStub = sessions.getByName(newSessionId());
    const result = await sessionStub.createSessionWithInitialAdmission({
      // Missing sandboxSelection fails the input schema.
      metadata: metadata({
        sessionId: newSessionId(),
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId('input'),
      }),
      message: promptPayload(messageId()),
    } as never);
    expect(result).toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Invalid session create input',
      failureBoundary: 'registration',
    });
  });

  it('rejects a selection that disagrees with the metadata provider (N2)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const sessionStub = sessions.getByName(sessionId);

    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload(messageId()),
        sandboxSelection: { provider: 'aws-ec2', byoc: BYOC },
      })
    ).resolves.toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Sandbox selection provider does not match session metadata',
      failureBoundary: 'registration',
    });

    // The selection's own configuration must not contradict its provider.
    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload(messageId()),
        sandboxSelection: {
          provider: 'cloudflare-containers',
          configuration: { provider: 'aws-ec2' },
        },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      failureBoundary: 'registration',
    });
  });

  it('rejects stored metadata that fails validation (Low)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const sessionStub = sessions.getByName(sessionId);
    // A prompt payload accepts a loose messageId, but the metadata
    // `initialMessage.id` pattern does not: the stored-metadata validation must
    // reject it rather than throwing or storing it.
    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({ sessionId, kiloSessionId: kiloSessionId(), sandboxId }),
        message: promptPayload('m1'),
        sandboxSelection: { provider: 'cloudflare-containers' },
      })
    ).resolves.toEqual({
      success: false,
      code: 'BAD_REQUEST',
      error: 'Invalid session metadata',
      failureBoundary: 'registration',
    });
  });

  it('distinguishes input, builder validation, credential upgrade and configuration rejections', async () => {
    const sessionId = newSessionId();
    const sessionStub = sessions.getByName(sessionId);
    const registered = metadata({
      sessionId,
      kiloSessionId: kiloSessionId(),
      sandboxId: await generateSandboxId(sessionId),
    });
    const input = {
      metadata: registered,
      sandboxSelection: { provider: 'cloudflare-containers' as const },
    };
    await expect(
      sessionStub.registerSessionFromMetadata({ ...input, runtimeAuthorizationSeal: '' })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'invalid_input',
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        ...input,
        sandboxSelection: { provider: 'cloudflare' },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'builder_validation_failed',
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        ...input,
        metadata: { ...registered, auth: { ...registered.auth, kilocodeToken: 'legacy-token' } },
      })
    ).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'credential_upgrade_required',
    });
    const workerUrl = await runInDurableObject(sessionStub, instance => {
      const original = instance.env.WORKER_URL;
      instance.env.WORKER_URL = '';
      return original;
    });
    try {
      await expect(sessionStub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        code: 'BAD_REQUEST',
        rejectionReason: 'builder_configuration_failed',
      });
      expect(await sessionStub.getMetadata()).toBeNull();
    } finally {
      await runInDurableObject(sessionStub, instance => {
        instance.env.WORKER_URL = workerUrl;
      });
    }
  });

  it('distinguishes the four runtime authorization rejections without changing RPC codes', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionId);
    const input = {
      metadata: metadata({
        sessionId,
        kiloSessionId: kiloSessionId(),
        sandboxId: await generateSandboxId(sessionId),
      }),
      sandboxSelection: { provider: 'cloudflare-containers' as const },
      runtimeAuthorizationSeal: 'invalid-seal',
    };
    const secret = 'test-nextauth-secret';
    const authorization = authorizationFor(sessionId);
    const revokedSeal = await sealRuntimeAuthorization(
      { ...authorization, state: 'revoked' },
      secret
    );
    // The Durable Object env object belongs to the isolate, so restore what this test changes.
    const baseSecretsEnv = await runInDurableObject(stub, instance => ({
      nextAuthSecret: instance.env.NEXTAUTH_SECRET,
      secretsSource: instance.env.SECRETS_SOURCE,
      sts: instance.env.STS,
    }));
    try {
      for (const [nextAuthSecret, seal, code, rejectionReason] of [
        ['', input.runtimeAuthorizationSeal, 'INTERNAL', 'authorization_unavailable'],
        [secret, input.runtimeAuthorizationSeal, 'BAD_REQUEST', 'authorization_invalid'],
        [secret, revokedSeal, 'BAD_REQUEST', 'authorization_revoked'],
      ] as const) {
        await runInDurableObject(stub, instance => {
          instance.env.NEXTAUTH_SECRET = nextAuthSecret;
          instance.env.SECRETS_SOURCE = 'secrets-store';
          delete instance.env.STS;
        });
        await expect(
          stub.registerSessionFromMetadata({ ...input, runtimeAuthorizationSeal: seal })
        ).resolves.toMatchObject({ success: false, code, rejectionReason });
      }
      await runInDurableObject(stub, instance => {
        instance.env.NEXTAUTH_SECRET = '';
        instance.env.SECRETS_SOURCE = 'secrets-store';
        delete instance.env.STS;
      });
      await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'empty', retryable: false },
      });
      // A source that cannot read at all classifies no reason, and never invites a retry.
      await runInDurableObject(stub, instance => {
        instance.env.SECRETS_SOURCE = 'sts';
        delete instance.env.STS;
      });
      await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
        success: false,
        code: 'INTERNAL',
        rejectionReason: 'authorization_unavailable',
        secretFailure: { reason: 'unclassified', retryable: false },
      });
      // The rejection reason stays the base one; the classified read travels in secretFailure.
      for (const [bundle, rejectionReason, secretFailure] of [
        [
          { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 },
          'authorization_unavailable',
          { reason: 'unavailable', retryable: true },
        ],
        [
          { status: 'denied', reason: 'identity_rejected' },
          'authorization_unavailable',
          { reason: 'denied', retryable: false },
        ],
      ] as const) {
        await runInDurableObject(stub, instance => {
          instance.env.SECRETS_SOURCE = 'sts';
          instance.env.STS = {
            getBundle: () => Promise.resolve(bundle),
          } as unknown as typeof instance.env.STS;
        });
        await expect(stub.registerSessionFromMetadata(input)).resolves.toMatchObject({
          success: false,
          code: 'INTERNAL',
          rejectionReason,
          secretFailure,
        });
      }
    } finally {
      await runInDurableObject(stub, instance => {
        instance.env.NEXTAUTH_SECRET = baseSecretsEnv.nextAuthSecret;
        if (baseSecretsEnv.secretsSource === undefined) delete instance.env.SECRETS_SOURCE;
        else instance.env.SECRETS_SOURCE = baseSecretsEnv.secretsSource;
        if (baseSecretsEnv.sts === undefined) delete instance.env.STS;
        else instance.env.STS = baseSecretsEnv.sts;
      });
    }
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('runtime_authorization', authorization)
    );
    await evictAllDurableObjects();
    const reloaded = sessions.getByName(sessionId);
    await expect(reloaded.registerSessionFromMetadata(input)).resolves.toMatchObject({
      success: false,
      code: 'BAD_REQUEST',
      rejectionReason: 'authorization_already_installed',
    });
    expect(await reloaded.getMetadata()).toBeNull();
  });

  it('replays a committed split registration on a fresh stub without admitting the initial turn', async () => {
    const sessionId = newSessionId();
    const stub = sessions.getByName(sessionId);
    type RegisterInput = Parameters<typeof stub.registerSessionFromMetadata>[0];
    const authorization = authorizationFor(sessionId);
    const secret = 'test-nextauth-secret';
    await runInDurableObject(stub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
    });
    const initialMessage = {
      id: messageId(),
      prompt: 'Initial prompt',
      turn: { type: 'prompt' as const, prompt: 'Initial prompt' },
    };
    const suppliedPrompt = 'Keep the examples short.';
    const agent = {
      mode: 'code',
      model: 'test/model',
      variant: 'low',
      appendSystemPrompt: withStackedWorkspaceInstruction(
        suppliedPrompt,
        'main',
        'kilo/test-branch'
      ),
    };
    const environment = {
      environmentId: crypto.randomUUID(),
      owner: { type: 'organization', id: ORG_ID },
      repository: { platform: 'github', repoFullName: 'acme/widgets' },
      configurationRevision: 1,
    } as const;
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const billing = {
      sandboxId,
      subject: { type: 'org', id: ORG_ID },
      actor: { type: 'user', id: USER_ID },
      metadata: { origin: 'fixture', route: 'fixture' },
    } as const;
    const input = {
      metadata: {
        ...metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          workspacePath: getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId),
          repository: { type: 'github', repo: 'acme/widgets', baseBranch: 'main' },
        }),
        initialMessage,
        agent,
        environment,
        finalization: { autoCommit: false, condenseOnComplete: true },
        profile: {
          builtinAgents: { code: { model: 'test/model' } },
          envVars: { FIXTURE: 'example-1' },
        },
      },
      sandboxSelection: {
        provider: 'cloudflare-containers' as const,
        configuration: {
          provider: 'cloudflare-containers' as const,
          instance: 'standard-3' as const,
        },
        billing,
      },
      runtimeAuthorizationSeal: await sealRuntimeAuthorization(authorization, secret),
    } satisfies RegisterInput;

    await expect(stub.registerSessionFromMetadata(input)).resolves.toEqual({ success: true });
    const registration = await readStoredRegistration(stub);
    expect(registration).toMatchObject({
      sandboxId: input.metadata.workspace?.sandboxId,
      environment,
    });
    await evictAllDurableObjects();
    const freshStub = sessions.getByName(sessionId);
    const assertReplay = async (
      stub: typeof freshStub,
      name: string,
      replay: RegisterInput,
      accepted: boolean
    ) => {
      const storedRegistration = await readStoredRegistration(stub);
      const storedMetadata = await stub.getMetadata();
      expect(storedRegistration).toBeDefined();
      expect(storedMetadata).not.toBeNull();
      await expect(stub.registerSessionFromMetadata(replay), name).resolves.toMatchObject(
        accepted ? { success: true } : { success: false, rejectionReason: 'intent_mismatch' }
      );
      await expect(readStoredRegistration(stub)).resolves.toEqual(storedRegistration);
      await expect(stub.getMetadata()).resolves.toEqual(storedMetadata);
      await expect(
        runInDurableObject(stub, (_instance, state) => state.storage.get('runtime_authorization'))
      ).resolves.toEqual(authorization);
      await expect(stub.getSession()).resolves.toMatchObject({ type: 'found', messages: [] });
    };
    await assertReplay(freshStub, 'exact input', input, true);
    await assertReplay(
      freshStub,
      'rebuilt authorization, lifecycle and commands',
      {
        ...input,
        metadata: {
          ...input.metadata,
          auth: { ...input.metadata.auth, kilocodeToken: 'fixture-refreshed-token' },
          lifecycle: { version: 2, timestamp: 2 },
        },
        runtimeAuthorizationSeal: 'unused-replay-seal',
        initialCommands: { commands: [] },
      },
      true
    );
    await assertReplay(
      freshStub,
      'rebuilt profile',
      {
        ...input,
        metadata: {
          ...input.metadata,
          profile: {
            builtinAgents: { code: { model: 'test/other-model' } },
            envVars: { FIXTURE: 'example-2' },
          },
        },
      },
      true
    );
    await assertReplay(
      freshStub,
      'reordered billing fields',
      {
        ...input,
        sandboxSelection: {
          ...input.sandboxSelection,
          billing: { ...billing, metadata: { route: 'fixture', origin: 'fixture' } },
        },
      },
      true
    );

    const changedSettings = {
      initialMessageId: { initialMessage: { ...initialMessage, id: messageId() } },
      prompt: {
        initialMessage: {
          ...initialMessage,
          prompt: 'Changed prompt',
          turn: { type: 'prompt', prompt: 'Changed prompt' },
        },
      },
      model: { agent: { ...agent, model: 'test/other-model' } },
      variant: { agent: { ...agent, variant: 'high' } },
      mode: { agent: { ...agent, mode: 'ask' } },
      appendSystemPrompt: { agent: { ...agent, appendSystemPrompt: 'Additional instruction' } },
      finalization: { finalization: { autoCommit: true } },
      environment: { environment: { ...environment, configurationRevision: 2 } },
    } satisfies Record<string, Partial<SessionMetadata>>;
    for (const [setting, change] of Object.entries(changedSettings)) {
      await assertReplay(
        freshStub,
        setting,
        { ...input, metadata: { ...input.metadata, ...change } },
        false
      );
    }
    const changedSelections = {
      provider: { provider: 'cloudflare' },
      configuration: {
        ...input.sandboxSelection,
        configuration: { provider: 'cloudflare-containers', instance: 'standard-4' },
      },
      billing: { ...input.sandboxSelection, billing: { ...billing, enforcementRequested: true } },
    } satisfies Record<string, RegisterInput['sandboxSelection']>;
    for (const [setting, sandboxSelection] of Object.entries(changedSelections)) {
      await assertReplay(freshStub, setting, { ...input, sandboxSelection }, false);
    }

    const adoptedBase = { baseBranch: 'release', baseSha: 'a'.repeat(40) };
    await expect(
      freshStub.adoptWorktreeBase({ expectedWorktreeId: worktreeId, ...adoptedBase })
    ).resolves.toEqual({ ok: true });
    const adoptedMetadata = await freshStub.getMetadata();
    expect(adoptedMetadata).toMatchObject({ repository: adoptedBase });
    expect(adoptedMetadata?.agent?.appendSystemPrompt).toContain('stacked on `release`');
    await assertReplay(freshStub, 'original input after base adoption', input, true);
    if (!adoptedMetadata) throw new Error('Expected adopted metadata');
    await assertReplay(
      freshStub,
      'rebuilt input after base adoption',
      { ...input, metadata: adoptedMetadata },
      true
    );

    const callbackTarget = { url: 'https://example.com/updated-callback' };
    await expect(freshStub.tryUpdate({ callbackTarget })).resolves.toEqual({ success: true });
    await expect(freshStub.getMetadata()).resolves.toMatchObject({
      callback: { target: callbackTarget },
    });
    await assertReplay(freshStub, 'original input after callback update', input, true);
    await assertReplay(
      freshStub,
      'different callback in replay',
      {
        ...input,
        metadata: {
          ...input.metadata,
          callback: { target: { url: 'https://example.com/other-callback' } },
        },
      },
      true
    );

    const adoptedRegistration = await readStoredRegistration(freshStub);
    await runInDurableObject(freshStub, (_instance, state) =>
      state.storage.put('control_plane_session', {
        ...adoptedRegistration,
        sandboxSelection: undefined,
        environment: undefined,
      })
    );
    await evictAllDurableObjects();
    await assertReplay(sessions.getByName(sessionId), 'legacy registration', input, true);
  });

  it('stores a runtime authorization seal and resolves unknown handles to null (H4)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const secret = 'test-nextauth-secret';
    const seal = await sealFor(sessionId, secret);

    const sessionStub = sessions.getByName(sessionId);
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => new FakeSandboxPeer();
    });

    await expect(
      sessionStub.createSessionWithInitialAdmission({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          kiloToken: runtimeAuthorizedKiloToken(),
        }),
        message: promptPayload(messageId()),
        sandboxSelection: { provider: 'cloudflare-containers' },
        runtimeAuthorizationSeal: seal,
      })
    ).resolves.toMatchObject({ success: true });

    const storedAuthorization = await runInDurableObject(sessionStub, (_instance, state) =>
      state.storage.get<{ state?: string }>('runtime_authorization')
    );
    expect(storedAuthorization?.state).toBe('active');

    // R1 mints on the Sandbox DO at the connected `session.prepare`; resolution
    // of an unknown handle is still null.
    await expect(
      sessionStub.resolveRuntimeCredentialProxyGrant('not-a-handle')
    ).resolves.toBeNull();
  });

  it('denies a fence scope mismatch and rethrows a fence transport failure without scope fallback', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const authorizationId = crypto.randomUUID();
    const secret = 'test-nextauth-secret';
    const sessionStub = sessions.getByName(sessionId);
    const peer = new FakeSandboxPeer();
    const fence = {
      plane: 'control',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
    } as const;
    const readFence = vi.spyOn(peer, 'getRuntimeCredentialProxyFence');
    const resolveScope = vi.spyOn(peer, 'resolveScopeHandle');
    await runInDurableObject(sessionStub, instance => {
      instance.env.NEXTAUTH_SECRET = secret;
      instance.sandboxPeerFor = () => peer;
    });
    await expect(
      sessionStub.registerSessionFromMetadata({
        metadata: metadata({
          sessionId,
          kiloSessionId: kiloSessionId(),
          sandboxId,
          worktreeId,
          workspacePath: getWorktreeWorkspacePath(ORG_ID, USER_ID, worktreeId),
          kiloToken: runtimeAuthorizedKiloToken(
            Math.floor(Date.now() / 1000) + 30 * 60,
            authorizationId
          ),
        }),
        sandboxSelection: { provider: 'cloudflare-containers' },
        runtimeAuthorizationSeal: await sealFor(sessionId, secret, authorizationId),
      })
    ).resolves.toEqual({ success: true });

    const handle = await sessionStub.issueRuntimeCredentialProxyGrant(fence);
    if (typeof handle !== 'string') throw new Error('Expected a runtime credential proxy handle');

    readFence.mockResolvedValue({ ...fence, scopeViewUnavailable: 'scope_mismatch' });
    await expect(sessionStub.resolveRuntimeCredentialProxyGrant(handle)).resolves.toBeNull();
    expect(readFence).toHaveBeenCalledOnce();
    expect(resolveScope).not.toHaveBeenCalled();

    readFence.mockRejectedValue(Object.assign(new Error('sandbox RPC reset'), { retryable: true }));
    await runInDurableObject(sessionStub, async instance => {
      const resolution = instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api');
      await expect(resolution).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      const error = await resolution.catch((caught: unknown) => caught);
      expect(shouldCaptureCloudAgentException(error)).toBe(false);
    });
    expect(resolveScope).not.toHaveBeenCalled();

    // The rest of this test offers a sibling that CAN serve the handle, so the
    // two branches are told apart by whether that sibling is consulted at all.
    const siblingSessionId = newSessionId();
    const served = {
      type: 'served' as const,
      token: 'synthetic-sibling-backing-token',
      organizationId: ORG_ID,
      runtimeAuthorization: {
        userId: USER_ID,
        authorizationId: crypto.randomUUID(),
        resourceId: siblingSessionId,
      },
      scopeView: {
        scopeId: 'scope_1',
        expectedOrganizationId: ORG_ID,
        memberRoots: [{ kiloSessionId: kiloSessionId(), cloudAgentSessionId: siblingSessionId }],
      },
    };
    readFence.mockResolvedValue({ ...fence });
    resolveScope.mockResolvedValue(served);

    /**
     * Fails the local grant resolution at its backing-token read. An own
     * property shadows the DO method, so the path under test runs unchanged up
     * to the injected fault, and the call stays inside the DO so the rejection
     * is handled where it is raised.
     */
    const failLocalGrant = (error: Error) =>
      runInDurableObject(sessionStub, async instance => {
        Object.defineProperty(instance, 'getStoredRuntimeToken', {
          value: () => Promise.reject(error),
          configurable: true,
        });
        return await instance.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api');
      });

    // An unrecognized grant failure keeps the retryable 503 answer. A sibling
    // that can serve exists here and is not consulted.
    await expect(failLocalGrant(new Error('storage read failed'))).rejects.toThrow(
      'storage read failed'
    );
    expect(resolveScope).not.toHaveBeenCalled();

    // A revoked local runtime authorization uses the scope fallback, and the
    // sibling serves the handle with its own backing credential.
    await expect(failLocalGrant(new RuntimeAuthorizationRevokedError())).resolves.toMatchObject({
      token: 'synthetic-sibling-backing-token',
      runtimeAuthorization: { resourceId: siblingSessionId },
    });
    expect(resolveScope).toHaveBeenCalledOnce();

    peer.runtimeCredentialProxyFence = fence;
    resolveScope.mockResolvedValue({ type: 'denied' });
    await expect(failLocalGrant(new RuntimeAuthorizationRevokedError())).resolves.toEqual({
      type: 'denied',
      reason: 'revoked',
    });
    await expect(failLocalGrant(new RuntimeAuthorizationExpiredError())).resolves.toEqual({
      type: 'denied',
      reason: 'expired',
    });
  });
});

describe('SandboxSessionV2 generated titles', () => {
  it('generates and persists a title for the first admitted message', async () => {
    const session = await setupGeneratedTitleSession();
    const firstMessageId = messageId();

    await expect(
      session.stub.createSessionWithInitialAdmission({
        metadata: session.sessionMetadata,
        message: promptPayload(firstMessageId, 'Summarize this change'),
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });

    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );

    const aiCalls = await readGeneratedTitleAiCalls(session.stub);
    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]?.model).toContain('glm-4.7-flash');
    expect(aiCalls[0]?.input.max_tokens).toBe(64);
    expect(aiCalls[0]?.input.temperature).toBe(0);
    expect(JSON.stringify(aiCalls[0]?.input.messages)).toContain('Summarize this change');
    expect(await readGeneratedTitlePersists(session.stub)).toEqual([
      {
        sessionId: session.kiloId,
        kiloUserId: USER_ID,
        cloudAgentSessionId: session.sessionId,
        title: 'Generated title',
      },
    ]);
  });

  it('does not regenerate for a create replay or a subsequent message', async () => {
    const session = await setupGeneratedTitleSession();
    const firstMessageId = messageId();
    const createInput = {
      metadata: session.sessionMetadata,
      message: promptPayload(firstMessageId),
      sandboxSelection: session.sandboxSelection,
    };

    await session.stub.createSessionWithInitialAdmission(createInput);
    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );

    await expect(
      session.stub.createSessionWithInitialAdmission(createInput)
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });
    await expect(session.stub.send(promptPayload(messageId(), 'second'))).resolves.toEqual({
      type: 'ok',
    });

    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(1);
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1);
  });

  it('generates on the first send after an empty-chat register', async () => {
    const session = await setupGeneratedTitleSession();

    await expect(
      session.stub.registerSessionFromMetadata({
        metadata: session.sessionMetadata,
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toEqual({ success: true });

    await new Promise(resolve => setTimeout(resolve, 250));
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(0);
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(0);

    await expect(session.stub.send(promptPayload(messageId(), 'first prompt'))).resolves.toEqual({
      type: 'ok',
    });

    await waitFor(async () =>
      expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(1)
    );
    expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(1);
    expect((await readGeneratedTitlePersists(session.stub))[0]).toMatchObject({
      sessionId: session.kiloId,
      cloudAgentSessionId: session.sessionId,
      title: 'Generated title',
    });
  });

  it('admits the first message when title inference rejects', async () => {
    const session = await setupGeneratedTitleSession({ aiRejects: true });
    const firstMessageId = messageId();

    await expect(
      session.stub.createSessionWithInitialAdmission({
        metadata: session.sessionMetadata,
        message: promptPayload(firstMessageId),
        sandboxSelection: session.sandboxSelection,
      })
    ).resolves.toMatchObject({ success: true, messageId: firstMessageId });

    await waitFor(async () =>
      expect(await readGeneratedTitleAiCalls(session.stub)).toHaveLength(2)
    );
    expect(await readGeneratedTitlePersists(session.stub)).toHaveLength(0);
    await expect(session.stub.getSession()).resolves.toMatchObject({
      type: 'found',
      messages: [{ messageId: firstMessageId, state: 'queued' }],
    });
  });
});
