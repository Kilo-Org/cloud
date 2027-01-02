import { reset, runInDurableObject } from 'cloudflare:test';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { ControlPlaneSessionPeer } from '../../src/control-plane/sandbox/session-peers.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../src/session/runtime-authorization-persistence.js';
import { logger } from '../../src/logger.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { CONTROL_PLANE_PROTOCOL_VERSION } from '../../src/shared/control-plane-protocol.js';
import { createFakeCredentialBroker, fakeRuntimeProxyOrigin } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import { routes as routesTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { failSql } from './helpers/sandbox-control.js';
import {
  USER_ID,
  createProvider,
  createSession,
  installSandbox,
  kiloSessionId,
  launchIdentity,
  newSessionId,
  sandboxes,
  sealedRuntimeAuthorization,
} from './helpers/sandbox-control-v2-runtime-proxy-test-support.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxControlV2 runtime credential proxy prepare frame (R1)', () => {
  it('re-prepares and mints a new handle after a wrapper restart, invalidating the old one', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const sessionStub = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const firstHandle = first.credentials?.proxy?.handle ?? '';
    wrapper.send({ type: 'session.ready', sessionId });
    await waitFor(async () => {
      expect((await sandboxStub.status({ sessionId })).view.state).toBe('ready');
    });
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(firstHandle, origin, 'kilo-api')
    ).not.toBeNull();

    // A new wrapperId is a different wrapper instance: the ready route is lost
    // and re-prepared, and the Session DO replaces the persisted proxy grant.
    wrapper.close();
    await waitFor(async () => {
      expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
    });
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    expect(await restarted.hello({ wrapperId: 'wr_2', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    const second = await restarted.next();
    if (second?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const secondHandle = second.credentials?.proxy?.handle ?? '';
    expect(secondHandle).not.toBe(firstHandle);
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(secondHandle, origin, 'kilo-api')
    ).not.toBeNull();
    expect(await sessionStub.resolveRuntimeCredentialProxyGrant(firstHandle, origin)).toBeNull();
  });

  it('re-mints on a still-preparing route when a wrapper restart supersedes the handle', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const sessionStub = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const firstHandle = first.credentials?.proxy?.handle ?? '';
    // The route stays preparing (no `session.ready`), so the restart re-sends
    // `session.prepare` for the SAME attempt and grant.
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(firstHandle, origin, 'kilo-api')
    ).not.toBeNull();

    wrapper.close();
    await waitFor(async () => {
      expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
    });
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    expect(await restarted.hello({ wrapperId: 'wr_2', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    const second = await restarted.next();
    if (second?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const secondHandle = second.credentials?.proxy?.handle ?? '';
    // The wrapper instance changed, so the old handle belongs to a superseded
    // fence and must be replaced by a fresh, resolvable one.
    expect(secondHandle).not.toBe(firstHandle);
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(secondHandle, origin, 'kilo-api')
    ).not.toBeNull();
    expect(await sessionStub.resolveRuntimeCredentialProxyGrant(firstHandle, origin)).toBeNull();
  });

  it('resends the identical handle on a plain reconnect without re-binding', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const firstHandle = first.credentials?.proxy?.handle ?? '';

    // A reconnect with the same wrapperId keeps the same allocation fence, so
    // the handle must be reused.
    wrapper.close();
    await waitFor(async () => {
      expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
    });
    const reconnected = await FakeWrapper.connect({ sandboxId, credential });
    expect(await reconnected.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    const second = await reconnected.next();
    if (second?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const secondHandle = second.credentials?.proxy?.handle ?? '';

    expect(secondHandle).toBe(firstHandle);
  });

  it('does not send a stale handle when the fence changes between bind and send', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const sessionStub = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);

    // Hold both tasks inside `bind` so a wrapper restart can change the fence
    // after the first task minted and bound for the old fence, before it sends.
    let releaseBind!: () => void;
    const bindGate = new Promise<void>(resolve => {
      releaseBind = resolve;
    });
    let bindCalls = 0;
    await runInDurableObject(sandboxStub, instance => {
      const original = instance.bindRuntimeCredentialProxyHandle.bind(instance);
      instance.bindRuntimeCredentialProxyHandle = async input => {
        bindCalls += 1;
        await bindGate;
        return original(input);
      };
    });

    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    await waitFor(() => expect(bindCalls).toBe(1));

    // The restart changes the fence while the first task is blocked; the
    // reconnect's own task mints for the new fence.
    wrapper.close();
    await waitFor(async () => {
      expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
    });
    const restarted = await FakeWrapper.connect({ sandboxId, credential });
    expect(await restarted.hello({ wrapperId: 'wr_2', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });
    await waitFor(() => expect(bindCalls).toBe(2));

    releaseBind();

    const frame = await restarted.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const handle = frame.credentials?.proxy?.handle ?? '';
    // Only the restarted task's frame reached the wrapper: welcome + prepare.
    expect(restarted.receivedFrames()).toBe(2);
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(handle, origin, 'kilo-api')
    ).not.toBeNull();
  });

  it.each([
    ['no session peer', 'prepare_dispatch_failed'],
    ['revoked authorization', 'runtime_authorization_denied'],
  ])('fails prepare with %s and no handle', async (condition, stage) => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const session = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
    });
    if (condition === 'no session peer') {
      await runInDurableObject(sandboxStub, instance => {
        instance.sessionPeerFor = (): ControlPlaneSessionPeer | null => null;
      });
    } else {
      await runInDurableObject(session, async (_instance, state) => {
        const authorization =
          await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
        await state.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...authorization, state: 'revoked' });
      });
    }
    const fields = vi.spyOn(logger, 'withFields');

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    expect(await wrapper.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });

    await waitFor(async () => {
      expect(await sandboxStub.status({ sessionId })).toEqual({
        sessionId,
        view: { state: 'failed', attemptId: expect.any(String), reason: 'workspace_setup_failed' },
        workspacePreparing: false,
        workspaceStopEpoch: 0,
        workspaceStopAt: 0,
      });
    });
    expect(fields).toHaveBeenCalledWith(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage,
      })
    );
    // No prepare reaches the wrapper: the attempt failed before the frame.
    expect(await wrapper.next(100)).toBeNull();
  });
});

describe('SandboxControlV2 runtime proxy prepare frame secrets', () => {
  const SECRET_VALUE = 'proxy-secret-value';

  function generateSecretsKeyPair() {
    return generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
  }

  function readRouteRow(sandboxStub: DurableObjectStub<SandboxControlV2>, sessionId: string) {
    return runInDurableObject(sandboxStub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const rows = await db.select().from(routesTable).where(eq(routesTable.session_id, sessionId));
      return rows[0] ?? null;
    });
  }

  async function captureRouteFailures<T>(
    action: () => Promise<T>
  ): Promise<{ result: T; failures: Record<string, unknown>[] }> {
    const failures: Record<string, unknown>[] = [];
    const withFields = vi.spyOn(logger, 'withFields').mockImplementation(fields => {
      const bounded = fields as unknown as Record<string, unknown>;
      if (bounded.diagnosticEvent === 'route_failed') failures.push(bounded);
      return logger;
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const result = await action();
      return { result, failures };
    } finally {
      withFields.mockRestore();
      info.mockRestore();
      warn.mockRestore();
    }
  }

  it('decrypts secrets into the proxy prepare frame and never persists plaintext', async () => {
    const { publicKey, privateKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(
      sandboxId,
      provider,
      createFakeCredentialBroker(),
      privateKey
    );
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      encryptedSecrets: { DATABASE_URL: envelope },
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    expect(
      await wrapper.hello({
        wrapperId: 'wr_1',
        allocationId: identity.allocationId,
        redactsNamedSecrets: true,
      })
    ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.spec.env?.DATABASE_URL).toBe(SECRET_VALUE);
    expect(frame.spec.secretEnvKeys).toEqual(['DATABASE_URL']);

    const row = await readRouteRow(sandboxStub, sessionId);
    expect(row?.spec ?? '').not.toContain(SECRET_VALUE);
    expect(row?.spec ?? '').not.toContain('secretEnvKeys');
    expect(row?.credential_source ?? '').toContain(envelope.encryptedData);
    expect(row?.credential_source ?? '').not.toContain(SECRET_VALUE);
  });

  it('fails without sending when the proxy wrapper did not advertise named-secret redaction', async () => {
    const { publicKey, privateKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(
      sandboxId,
      provider,
      createFakeCredentialBroker(),
      privateKey
    );
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      encryptedSecrets: { DATABASE_URL: envelope },
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const connected = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      expect(
        await connected.hello({ wrapperId: 'wr_1', allocationId: identity.allocationId })
      ).toEqual({
        type: 'welcome',
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      });

      await waitFor(async () => {
        expect(await sandboxStub.status({ sessionId })).toEqual({
          sessionId,
          view: {
            state: 'failed',
            attemptId: expect.any(String),
            reason: 'workspace_setup_failed',
          },
          workspacePreparing: false,
          workspaceStopEpoch: 0,
          workspaceStopAt: 0,
        });
      });
      return connected;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'wrapper_redaction_unsupported',
      })
    );
    expect(await wrapper.next(100)).toBeNull();
    expect(JSON.stringify(await readRouteRow(sandboxStub, sessionId))).not.toContain(SECRET_VALUE);
  });

  it('fails without sending when proxy secrets cannot be decrypted, leaking no value', async () => {
    const { publicKey } = generateSecretsKeyPair();
    const envelope = encryptWithPublicKey(SECRET_VALUE, publicKey);
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    // No AGENT_ENV_VARS_PRIVATE_KEY binding: decryption fails at send time.
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      encryptedSecrets: { DATABASE_URL: envelope },
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const connected = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    const { result: wrapper, failures } = await captureRouteFailures(async () => {
      expect(
        await connected.hello({
          wrapperId: 'wr_1',
          allocationId: identity.allocationId,
          redactsNamedSecrets: true,
        })
      ).toEqual({ type: 'welcome', protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION });

      await waitFor(async () => {
        expect(await sandboxStub.status({ sessionId })).toEqual({
          sessionId,
          view: {
            state: 'failed',
            attemptId: expect.any(String),
            reason: 'workspace_setup_failed',
          },
          workspacePreparing: false,
          workspaceStopEpoch: 0,
          workspaceStopAt: 0,
        });
      });
      return connected;
    });
    expect(failures).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'route_failed',
        reason: 'workspace_setup_failed',
        stage: 'frame_materialization_failed',
      })
    );
    expect(await wrapper.next(100)).toBeNull();
    expect(JSON.stringify(await readRouteRow(sandboxStub, sessionId))).not.toContain(SECRET_VALUE);
  });
});

type Receipt = Record<string, unknown>;

function receipts(spy: { mock: { calls: unknown[][] } }): Receipt[] {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('"event":"authority_receipt"'))
    .map(line => JSON.parse(line) as Receipt);
}

describe('runtime proxy fence receipts', () => {
  const fenceRequest = {
    ownerId: USER_ID,
    sessionId: 'session_1',
    kiloSessionId: 'kilo_1',
    directory: '/workspace/repo',
  };

  it('logs an invalid request as denied and publishes no session id', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await sandboxes
      .getByName(sandboxId)
      .getRuntimeCredentialProxyFence({ ...fenceRequest, ownerId: 42 as unknown as string });

    expect(result).toBeNull();
    expect(receipts(log)).toMatchObject([
      {
        operation: 'getRuntimeCredentialProxyFence',
        outcome: 'denied',
        decision: 'invalid_request',
        sandboxId,
      },
    ]);
    expect(receipts(log)[0]).not.toHaveProperty('sessionId');
  });

  it('logs a fence denial after validation as denied and publishes no session id', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    // A sandbox that never started has no allocation to fence a runtime proxy to.
    const result = await sandboxes
      .getByName(sandboxId)
      .getRuntimeCredentialProxyFence(fenceRequest);

    expect(result).toBeNull();
    expect(receipts(log)).toMatchObject([
      {
        operation: 'getRuntimeCredentialProxyFence',
        outcome: 'denied',
        decision: 'fence_denied',
        sandboxId,
      },
    ]);
    expect(receipts(log)[0]).not.toHaveProperty('sessionId');
  });

  it('logs a thrown dependency as error and rethrows the same failure unchanged', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('sandbox storage unavailable');

    await runInDurableObject(sandboxes.getByName(sandboxId), async (instance, state) => {
      await instance.getAllocationState();
      const restore = failSql(state, failure);
      try {
        await expect(instance.getRuntimeCredentialProxyFence(fenceRequest)).rejects.toBe(failure);
      } finally {
        restore();
      }
    });
    expect(receipts(error)).toMatchObject([
      {
        operation: 'getRuntimeCredentialProxyFence',
        outcome: 'error',
        decision: 'fence_error',
        sandboxId,
      },
    ]);
    expect(receipts(error)[0]).not.toHaveProperty('sessionId');
  });
});
