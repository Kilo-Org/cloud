import { createExecutionContext, env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { networkSecretFixture } from '../helpers/network-secrets.js';
import { ContainersOutbound } from '../../src/sandbox-containers/containers-outbound.js';
import { admitNetworkSecretCredential } from '../../src/network-secrets/admission.js';
import {
  networkSecretSnapshot,
  replaceWorkspaceNetworkSecretGrants,
} from '../../src/control-plane/sandbox/network-secret-snapshot.js';
import { readRoute, writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { networkSecretSnapshots } from '../../src/control-plane/sandbox/sqlite-schema.js';
import {
  retireScopeGrants,
  writeScopeGrant,
} from '../../src/control-plane/sandbox/scope-grants.js';
import { initialAllocationState } from '../../src/control-plane/sandbox/allocation.js';
import { adoptWorkspaceSpec } from '../../src/control-plane/sandbox/workspace-spec.js';
import { issueWorkspacePrepareGrant } from '../../src/control-plane/sandbox/workspace-grant.js';
import { networkSecretInfrastructureUrls } from '../../src/network-secrets/grants.js';
import { NetworkSecretConfigurationError } from '../../src/network-secrets/errors.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { seedAllocation, setEnv } from './helpers/sandbox-control.js';
import {
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  fakeOutboundContainerId,
} from './helpers/fake-credentials.js';

afterEach(() => vi.unstubAllGlobals());

describe('network secrets in Workers', () => {
  it('fails preparation immediately for a configured SCM destination', async () => {
    const fixture = await networkSecretFixture();
    const stub = env.SANDBOX_CONTROL.getByName(`ses-${crypto.randomUUID().replaceAll('-', '')}`);
    const result = await stub.prepare({
      spec: {
        sessionId: fixture.preparation.sessionId,
        kiloSessionId: fixture.preparation.source.kiloSessionId,
        attemptId: crypto.randomUUID(),
        directory: '/workspace/test',
      },
      credentials: {
        ...fixture.preparation.source,
        repository: { type: 'gitlab', url: 'https://gitlab.example.com/team/repository.git' },
        networkSecrets: {
          SERVICE_TOKEN: {
            ...fixture.snapshot.SERVICE_TOKEN,
            allowedHosts: ['gitlab.example.com'],
            locations: ['header'],
          },
        },
      },
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    expect(result).toMatchObject({
      state: 'failed',
      reason: 'network_secret_configuration_invalid',
    });
  });
  it('substitutes, refuses a wrong host, records safe audit decisions, and does not follow redirects', async () => {
    const fixture = await networkSecretFixture();
    const audits: unknown[] = [];
    const workerEnv = {
      ...env,
      SANDBOX_CONTROL: {
        getByName: () => ({
          resolveCredential: (input: {
            credential: string;
            outboundContainerId: string;
            url: string;
          }) =>
            admitNetworkSecretCredential(
              input.credential,
              {
                ...fixture.deps,
                authenticate: async () =>
                  input.outboundContainerId === fixture.context.outboundContainerId
                    ? { ok: true, isCurrent: () => true }
                    : { ok: false, status: 403, code: 'invalid_identity' },
              },
              fixture.keys,
              [],
              input.url
            ),
        }),
      },
      SANDBOX_CONTAINERS: {
        idFromString: (id: string) => id,
        idFromName: (id: string) => ({
          toString: () => (id === 'ses-abcdef' ? 'synthetic-container' : id),
        }),
        get: () => ({
          recordEgressRequest: async (input: unknown) => {
            audits.push(input);
          },
        }),
      },
    } as unknown as Cloudflare.Env;
    const worker = new ContainersOutbound(
      Object.assign(createExecutionContext(), {
        props: {
          containerId: 'synthetic-container',
          allocationRef: 'synthetic-allocation',
          egressAudit: true,
          egressAllowlist: ['api.example.com', 'other.example.com'],
          credentialTarget: 'sandbox',
        },
      }),
      workerEnv
    );
    const upstream = vi.fn(async (request: Request) => {
      expect(request.headers.get('authorization')).toBe(`Bearer ${fixture.value}`);
      expect(request.redirect).toBe('manual');
      return new Response('match', {
        status: 307,
        headers: { location: 'https://other.example.com/' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    const response = await worker.fetch(
      new Request('https://api.example.com/path?private=query', {
        headers: { authorization: `Bearer ${fixture.alias}` },
      })
    );
    expect(response.status).toBe(307);
    expect(await response.text()).toBe('match');
    const denied = await worker.fetch(
      new Request('https://other.example.com/path?private=query', {
        headers: { authorization: `Bearer ${fixture.alias}` },
      })
    );
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      error: 'network_secret_host_mismatch',
      key: 'SERVICE_TOKEN',
      host: 'other.example.com',
    });
    expect(upstream).toHaveBeenCalledOnce();
    expect(audits).toEqual([
      expect.objectContaining({
        credentialKey: 'SERVICE_TOKEN',
        credentialDecision: 'substituted',
        decision: 'allowed',
      }),
      expect.objectContaining({
        credentialKey: 'SERVICE_TOKEN',
        credentialDecision: 'denied_host_mismatch',
        decision: 'denied',
      }),
    ]);
    expect(JSON.stringify(audits)).not.toContain(fixture.alias);
    expect(JSON.stringify(audits)).not.toContain(fixture.value);
    expect(JSON.stringify(audits)).not.toContain('private=query');
  });
  it('keeps the workspace snapshot and aliases after active grants retire', async () => {
    const fixture = await networkSecretFixture();
    const stub = env.SANDBOX_CONTROL.getByName('ses-network-persisted-fixture');
    const first = await runInDurableObject(stub, async (instance, state) => {
      await instance.resolveCredential({
        credential: 'invalid',
        outboundContainerId: 'none',
        url: 'https://api.example.com',
        method: 'GET',
      });
      const db = drizzle(state.storage);
      const snapshot = networkSecretSnapshot(db, {
        scopeId: 'synthetic-workspace',
        sandboxId: 'ses-network-persisted-fixture',
        secrets: fixture.snapshot,
        excludedUrls: [],
      });
      writeScopeGrant(db, fixture.grant);
      retireScopeGrants(db, state.storage.kv);
      return snapshot;
    });
    const second = await runInDurableObject(stub, async (_instance, state) =>
      networkSecretSnapshot(drizzle(state.storage), {
        scopeId: 'synthetic-workspace',
        sandboxId: 'ses-network-persisted-fixture',
        secrets: {},
        excludedUrls: [],
      })
    );
    expect(second).toEqual(first);
    expect(JSON.stringify(second)).not.toContain(fixture.value);
  });
  it('keeps a standalone snapshot through route release and removes it on session deletion', async () => {
    const fixture = await networkSecretFixture();
    const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
    const sessionId = fixture.preparation.sessionId;
    const stub = env.SANDBOX_CONTROL.getByName(sandboxId);
    const readSnapshot = () =>
      runInDurableObject(stub, (_instance, state) =>
        drizzle(state.storage)
          .select()
          .from(networkSecretSnapshots)
          .where(eq(networkSecretSnapshots.scope_id, sessionId))
          .get()
      );
    const first = await runInDurableObject(stub, async (instance, state) => {
      await instance.resolveCredential({
        credential: 'invalid',
        outboundContainerId: 'none',
        url: 'https://api.example.com',
        method: 'GET',
      });
      const db = drizzle(state.storage);
      writeRoute(db, {
        sessionId,
        spec: {
          sessionId,
          kiloSessionId: fixture.preparation.source.kiloSessionId,
          directory: '/workspace/test',
          attemptId: 'attempt-1',
        },
        grant: null,
        credentialSource: { ...fixture.preparation.source, scopeId: sessionId },
        environment: null,
        state: 'ready',
        attemptId: 'attempt-1',
        attemptDeadlineAt: 0,
        reason: null,
      });
      expect((await readRoute(db, sessionId))?.credentialSource?.scopeId).toBe(sessionId);
      return networkSecretSnapshot(db, {
        scopeId: sessionId,
        sandboxId,
        secrets: fixture.snapshot,
        excludedUrls: [],
      });
    });
    expect(first).toHaveLength(1);

    await stub.release({ sessionId });
    const afterRelease = await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      expect(await readRoute(db, sessionId)).toBeNull();
      return networkSecretSnapshot(db, {
        scopeId: sessionId,
        sandboxId,
        secrets: {},
        excludedUrls: [],
      });
    });
    expect(afterRelease).toEqual(first);

    await stub.release({ sessionId, reason: 'standalone_session_deleted' });
    expect(await readSnapshot()).toBeUndefined();
  });

  const configuredInfrastructureHosts = [
    ['KILOCODE_BACKEND_BASE_URL', 'backend.kilo.test'],
    ['KILO_OPENROUTER_BASE', 'provider.kilo.test'],
    ['KILO_SESSION_INGEST_URL', 'ingest.kilo.test'],
  ] as const;

  const infrastructureEnv = {
    KILOCODE_BACKEND_BASE_URL: 'https://backend.kilo.test',
    KILO_OPENROUTER_BASE: 'https://provider.kilo.test',
    KILO_SESSION_INGEST_URL: 'https://ingest.kilo.test',
  };

  async function seedInfrastructureSandbox(
    stub: DurableObjectStub<SandboxControlV2>,
    fixture: Awaited<ReturnType<typeof networkSecretFixture>>
  ): Promise<void> {
    await runInDurableObject(stub, async (instance, state) => {
      await instance.getAllocationState();
      setEnv(instance, {
        SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
        WORKER_URL: 'https://worker.example.com',
        ...infrastructureEnv,
        AGENT_ENV_VARS_PRIVATE_KEY: fixture.privateKeyPem,
      });
      seedAllocation(state, {
        ...initialAllocationState(),
        kind: 'connected',
        allocationId: 'synthetic-allocation',
        providerRef: 'synthetic-provider',
        connectionId: 'synthetic-connection',
      });
      await state.storage.put('control_plane_owner', fixture.preparation.source.userId);
    });
  }

  function seedWorkspaceGrant(
    state: DurableObjectState,
    workspaceId: string,
    sandboxId: string,
    secrets: unknown
  ) {
    const db = drizzle(state.storage);
    adoptWorkspaceSpec(db, {
      workspaceId,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: {
        mode: 'blank',
        directory: '/workspace/test',
        owner: { userId: 'synthetic-user', orgId: null },
        provider: 'kilo-managed',
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
        payer: { type: 'user', id: 'synthetic-user' },
        placement: {},
        repositories: [],
        environment: null,
        environmentSetupCommandCount: 0,
        environmentId: null,
        profileId: null,
        label: null,
        idleTimeoutMs: null,
      },
    });
    const now = Date.now();
    issueWorkspacePrepareGrant(db, {
      workspaceId,
      gitHost: null,
      networkSecretNames: ['SERVICE_TOKEN'],
      issuedAt: now,
      expiresAt: now + 60_000,
    });
    return replaceWorkspaceNetworkSecretGrants(db, {
      workspaceId,
      sandboxId,
      secrets,
      excludedUrls: [],
    });
  }

  it.each(configuredInfrastructureHosts)(
    'denies a workspace network secret targeting the configured %s host',
    async (_envKey, host) => {
      const fixture = await networkSecretFixture();
      const sandboxId = fixture.preparation.sandboxId;
      const workspaceId = 'workspace_22222222-2222-4222-8222-222222222222';
      const stub = env.SANDBOX_CONTROL.getByName(sandboxId);
      await seedInfrastructureSandbox(stub, fixture);
      const grants = await runInDurableObject(stub, (_instance, state) =>
        seedWorkspaceGrant(state, workspaceId, sandboxId, {
          SERVICE_TOKEN: { ...fixture.snapshot.SERVICE_TOKEN, allowedHosts: [host] },
        })
      );
      const alias = grants[0]?.alias;
      if (alias === undefined) throw new Error('Expected a workspace network alias');
      await expect(
        stub.resolveCredential({
          credential: alias,
          outboundContainerId: fakeOutboundContainerId(sandboxId),
          url: `https://${host}/resource`,
          method: 'GET',
        })
      ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'policy_denied' });
    }
  );

  it.each(configuredInfrastructureHosts)(
    'denies a session network secret targeting the configured %s host',
    async (_envKey, host) => {
      const fixture = await networkSecretFixture();
      const sandboxId = fixture.preparation.sandboxId;
      const outboundContainerId = fakeOutboundContainerId(sandboxId);
      const sessionId = fixture.preparation.sessionId;
      const stub = env.SANDBOX_CONTROL.getByName(sandboxId);
      await seedInfrastructureSandbox(stub, fixture);
      await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage);
        const secret = fixture.grant.networkSecrets?.[0];
        if (secret === undefined) throw new Error('Expected a session network secret');
        writeScopeGrant(db, {
          ...fixture.grant,
          outboundContainerId,
          networkSecrets: [{ ...secret, allowedHosts: [host] }],
        });
        writeRoute(db, {
          sessionId,
          spec: {
            sessionId,
            kiloSessionId: fixture.preparation.source.kiloSessionId,
            directory: '/workspace/test',
            attemptId: 'attempt-1',
          },
          grant: null,
          credentialSource: { ...fixture.preparation.source, scopeId: sessionId },
          environment: null,
          state: 'ready',
          attemptId: 'attempt-1',
          attemptDeadlineAt: 0,
          reason: null,
        });
      });
      await expect(
        stub.resolveCredential({
          credential: fixture.alias,
          outboundContainerId,
          url: `https://${host}/resource`,
          method: 'GET',
        })
      ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'policy_denied' });
    }
  );

  it('resolves a workspace network secret targeting a legitimate external host', async () => {
    const fixture = await networkSecretFixture();
    const sandboxId = fixture.preparation.sandboxId;
    const workspaceId = 'workspace_22222222-2222-4222-8222-222222222222';
    const stub = env.SANDBOX_CONTROL.getByName(sandboxId);
    await seedInfrastructureSandbox(stub, fixture);
    const grants = await runInDurableObject(stub, (_instance, state) =>
      seedWorkspaceGrant(state, workspaceId, sandboxId, fixture.snapshot)
    );
    const alias = grants[0]?.alias;
    if (alias === undefined) throw new Error('Expected a workspace network alias');
    await expect(
      stub.resolveCredential({
        credential: alias,
        outboundContainerId: fakeOutboundContainerId(sandboxId),
        url: 'https://api.example.com/resource',
        method: 'GET',
      })
    ).resolves.toMatchObject({
      type: 'network',
      key: 'SERVICE_TOKEN',
      value: fixture.value,
    });
  });

  it('rejects invalid Kilo target configuration instead of deriving an empty exclusion list', () => {
    expect(() =>
      networkSecretInfrastructureUrls({ KILOCODE_BACKEND_BASE_URL: 'http://backend.example.com' })
    ).toThrow(NetworkSecretConfigurationError);
  });
});
