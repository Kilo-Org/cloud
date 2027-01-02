import { readRoute } from '../../src/control-plane/sandbox/routes.js';
import { readRuntimeContract } from '../../src/control-plane/sandbox/runtime-contract.js';
import {
  adoptWorkspaceSpec,
  workspaceSpecPayloadSchema,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import { runInDurableObject, env, reset } from 'cloudflare:test';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RuntimeHandleClaimsSchema,
  RuntimeHandleIssueSchema,
  RuntimeHandleVerifySchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  UTS_RUNTIME_HANDLE_PATH,
  UTS_RUNTIME_HANDLE_VERIFY_PATH,
  UTS_SANDBOX_GRANT_PATH,
  UTS_SANDBOX_TOKEN_PATH,
} from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { routes } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { controlPlaneRouteSpecSchema } from '../../src/shared/control-plane-protocol.js';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import {
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
} from '../../src/runtime-credential-proxy.js';
import {
  ACCEPTED_HANDLES_MAX,
  addAcceptedHandleSync,
  digestRuntimeProxyHandle,
  type AcceptedHandleFence,
} from '../../src/control-plane/sandbox/accepted-handles.js';
import { readScopeGrant, writeScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import type * as LocalCredentialTransport from '../../src/uts-local-credentials.js';
import { fakeRuntimeProxyOrigin } from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { expireAllocation } from './helpers/sandbox-control.js';
import { installFakeProvider } from './helpers/sandbox-seams.js';
import {
  USER_ID,
  OTHER_USER_ID,
  ORG_ID,
  newSessionId,
  kiloSessionId,
  launchIdentity,
  createSharedScope,
  currentFence,
  seedAccepted,
  reprepare,
  acceptedDigests,
  setAuthorizationState,
  resolveHandle,
  type Member,
} from './helpers/control-plane-scope-handle-test-helpers.js';

const { issueFaults } = vi.hoisted(() => ({
  issueFaults: new Map<string, { status: 'denied' | 'unavailable'; attempts: number }>(),
}));

vi.mock('../../src/uts-local-credentials.js', async importOriginal => {
  const real = await importOriginal<typeof LocalCredentialTransport>();
  const grants = new Map<string, { grantId: string; expiresAt: number }>();
  const requestUtsLocalCredential: typeof real.requestUtsLocalCredential = async (
    _env,
    path,
    _scope,
    body,
    _ctx,
    method
  ) => {
    if (path === UTS_RUNTIME_HANDLE_PATH) {
      const { binding } = RuntimeHandleIssueSchema.parse(body);
      const fault = issueFaults.get(binding.sessionId);
      if (fault && ++fault.attempts === 1) return { status: fault.status };
      const claims = {
        ...binding,
        aud: UTS_RUNTIME_HANDLE_AUDIENCE,
        userId: USER_ID,
        orgId: ORG_ID,
      };
      const header = Buffer.from(
        JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
      ).toString('base64url');
      const credential = `${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
      return { status: 'ok', body: { credential } };
    }
    if (path === UTS_RUNTIME_HANDLE_VERIFY_PATH) {
      const { credential } = RuntimeHandleVerifySchema.parse(body);
      return { status: 'ok', body: jwt.decode(credential) };
    }
    if (path === UTS_SANDBOX_GRANT_PATH) {
      if (method === 'DELETE') return { status: 'ok', body: {} };
      // The grant is keyed by session so a re-issue keeps its id and expiry: a rotated handle
      // preserves the canonical grant expiry.
      const rawSessionId = (body as { session_id?: unknown }).session_id;
      const key = typeof rawSessionId === 'string' ? rawSessionId : 'scope';
      let grant = grants.get(key);
      if (grant === undefined) {
        grant = {
          grantId: crypto.randomUUID(),
          expiresAt: Math.floor(Date.now() / 1000) + 7_200,
        };
        grants.set(key, grant);
      }
      return { status: 'ok', body: { grant_id: grant.grantId, expires_at: grant.expiresAt } };
    }
    if (path === UTS_SANDBOX_TOKEN_PATH) {
      const { scope } = body as { scope?: string };
      return {
        status: 'ok',
        body: {
          access_token: 'synthetic-sandbox-grant-token',
          token_type: 'Bearer',
          expires_in: 600,
          audience: 'kilo-gateway',
          scope,
        },
      };
    }
    throw new Error('Unexpected fixture credential route');
  };
  return { ...real, requestUtsLocalCredential };
});

afterEach(async () => {
  await reset();
});

describe('canonical handle adoption', () => {
  it('shares one adopted handle across siblings and the joiner carries the issuer session', async () => {
    const { members } = await createSharedScope(2);
    const [creator, sibling] = members;
    expect(sibling!.handle).toBe(creator!.handle);
    const claims = jwt.decode(creator!.handle) as { sessionId?: string } | null;
    expect(claims?.sessionId).toBe(creator!.sessionId);
  });
});

describe('rolling runtime compatibility', () => {
  it.each([
    { label: 'old wrapper', options: { wrapper: 'legacy' as const } },
    {
      label: 'existing allocation with a new wrapper',
      options: { allocation: 'existing' as const },
    },
  ])('keeps separate credentials for $label and admits siblings', async ({ options }) => {
    const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(2, options);
    const [first, second] = members;
    expect(first!.runtimeIsolation).toBe('per-session');
    expect(second!.runtimeIsolation).toBe('per-session');
    expect(first!.handle).not.toBe(second!.handle);
    expect(jwt.decode(first!.handle)).toMatchObject({ sessionId: first!.sessionId });
    expect(jwt.decode(second!.handle)).toMatchObject({ sessionId: second!.sessionId });
    await runInDurableObject(sandbox, async (instance, state) => {
      const restored = new SandboxControlV2(state, instance.env);
      installFakeProvider(restored, provider.adapter);
      expect((await restored.getAllocationState()).kind).toBe('connected');
      for (const member of members) {
        expect((await restored.status({ sessionId: member.sessionId })).view.state).toBe('ready');
      }
    });
    const { credential, allocationId } = launchIdentity(provider);
    // A newer wrapper reconnecting to this allocation must not enable sharing.
    const replacement = await FakeWrapper.connect({ sandboxId, credential });
    expect((await replacement.hello({ wrapperId: 'wr_1', allocationId }))?.type).toBe('welcome');
    await runInDurableObject(sandbox, (_instance, state) => {
      expect(readRuntimeContract(state.storage.kv, allocationId)).toBe('legacy');
    });
    expect((await sandbox.status({ sessionId: first!.sessionId })).view.state).toBe('ready');
    expect((await sandbox.status({ sessionId: second!.sessionId })).view.state).toBe('ready');
    replacement.close();
    wrapper.close();
  });

  it('enables sharing when an old allocation ends through its normal lifecycle', async () => {
    const { sandbox, provider, wrapper, sandboxId, members } = await createSharedScope(2, {
      wrapper: 'legacy',
    });
    const inputs = await runInDurableObject(sandbox, async (_instance, state) => {
      const db = drizzle(state.storage);
      return Promise.all(
        members.map(async member => {
          const route = await readRoute(db, member.sessionId);
          if (!route?.credentialSource) throw new Error('missing route');
          const { kilo: _kilo, ...spec } = route.spec;
          const git = spec.git;
          return {
            spec: {
              ...spec,
              ...(git
                ? { git: { url: git.url, ...(git.platform ? { platform: git.platform } : {}) } }
                : {}),
            },
            credentials: route.credentialSource,
          };
        })
      );
    });
    wrapper.close();
    await expireAllocation(sandbox);
    await sandbox.prepare(inputs[0]!);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
    const launch = provider.launchEnvs[1]!;
    const replacement = await FakeWrapper.connect({
      sandboxId,
      credential: launch.SANDBOX_CONTROL_CREDENTIAL!,
    });
    await replacement.hello({
      wrapperId: 'wr_2',
      allocationId: launch.CONTROL_PLANE_ALLOCATION_ID!,
    });
    let canonical: string | undefined;
    for (const [index, input] of inputs.entries()) {
      if (index > 0) await sandbox.prepare(input);
      const frame = await replacement.nextSkipping(['worktree.snapshot']);
      if (frame?.type !== 'session.prepare')
        throw new Error(`expected prepare, got ${frame?.type}`);
      expect(frame.spec.runtimeIsolation).toBeUndefined();
      expect(frame.credentials?.proxy?.handle).toBeTruthy();
      if (index === 0) canonical = frame.credentials?.proxy?.handle;
      else expect(frame.credentials?.proxy?.handle).toBe(canonical);
      replacement.send({ type: 'session.ready', sessionId: input.spec.sessionId });
      await waitFor(async () =>
        expect((await sandbox.status({ sessionId: input.spec.sessionId })).view.state).toBe('ready')
      );
    }
    expect(canonical).not.toBe(members[0]!.handle);
    replacement.close();
  });

  it('rejects an older reconnect without replacing a working shared wrapper', async () => {
    const { sandbox, provider, sandboxId, members } = await createSharedScope(2);
    expect(members[0]!.runtimeIsolation).toBeUndefined();
    const { credential, allocationId } = launchIdentity(provider);
    const incompatible = await FakeWrapper.connect({
      sandboxId,
      credential,
      runtimeContract: 'legacy',
    });
    expect(await incompatible.hello({ wrapperId: 'old', allocationId })).toMatchObject({
      type: 'shutdown',
      reason: 'hello_rejected',
    });
    expect((await sandbox.getAllocationState()).wrapperId).toBe('wr_1');
    expect((await sandbox.status({ sessionId: members[0]!.sessionId })).view.state).toBe('ready');
    expect(members[0]!.handle).toBe(members[1]!.handle);
  });
});

it.each([
  { mode: 'shared', status: null },
  { mode: 'per-session', status: 'unavailable' },
  { mode: 'per-session', status: 'denied' },
] as const)(
  'rotates ready $mode credentials on a UTS reconnect with issuer outcome $status',
  async ({ mode, status }) => {
    const issuerEnv = env as {
      RUNTIME_HANDLE_ISSUER?: string;
      SANDBOX_GRANT_ISSUER?: string;
    };
    const priorRuntime = issuerEnv.RUNTIME_HANDLE_ISSUER;
    const priorGrant = issuerEnv.SANDBOX_GRANT_ISSUER;
    issuerEnv.RUNTIME_HANDLE_ISSUER = 'uts';
    issuerEnv.SANDBOX_GRANT_ISSUER = 'uts';
    try {
      const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(
        1,
        mode === 'shared' ? {} : { wrapper: 'legacy' }
      );
      const [member] = members;
      if (!member) throw new Error('Expected a scope member');
      const original = jwt.decode(member.handle);
      const originalUts = RuntimeHandleClaimsSchema.safeParse(original);
      const ordinal =
        originalUts.success && originalUts.data.fence.plane === 'control'
          ? originalUts.data.fence.connectionOrdinal
          : 0;
      let activeWrapper = wrapper;
      let activeHandle = member.handle;
      const { credential, allocationId } = launchIdentity(provider);
      try {
        for (let offset = 1; offset <= 2; offset += 1) {
          const fault = status !== null && offset === 2 ? { status, attempts: 0 } : null;
          if (fault) issueFaults.set(member.sessionId, fault);
          activeWrapper.close();
          activeWrapper = await FakeWrapper.connect({
            sandboxId,
            credential,
            ...(mode === 'per-session' ? { runtimeContract: 'legacy' as const } : {}),
          });
          expect(await activeWrapper.hello({ wrapperId: 'wr_1', allocationId })).toMatchObject({
            type: 'welcome',
          });
          if (fault?.status === 'denied') {
            const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 2_500);
            expect(fault.attempts).toBe(1);
            expect(frame).toBeNull();
            continue;
          }
          const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 5_000);
          if (fault) expect(fault.attempts).toBe(2);
          if (frame?.type !== 'session.credentials' || !frame.proxy?.handle) {
            throw new Error(`Expected credentials, got ${frame?.type}`);
          }
          const current = await sandbox.getAllocationState();
          const previousExpiry =
            original !== null && typeof original === 'object' ? original.exp : undefined;
          expect(frame.proxy.handle).not.toBe(activeHandle);
          expect(jwt.decode(frame.proxy.handle)).toMatchObject({
            fence: { connectionId: current.connectionId, connectionOrdinal: ordinal + offset },
            exp: previousExpiry,
          });
          activeHandle = frame.proxy.handle;
        }
      } finally {
        issueFaults.delete(member.sessionId);
        activeWrapper.close();
      }
    } finally {
      if (priorRuntime === undefined) delete issuerEnv.RUNTIME_HANDLE_ISSUER;
      else issuerEnv.RUNTIME_HANDLE_ISSUER = priorRuntime;
      if (priorGrant === undefined) delete issuerEnv.SANDBOX_GRANT_ISSUER;
      else issuerEnv.SANDBOX_GRANT_ISSUER = priorGrant;
    }
  }
);

it('keeps ready credentials on a plain legacy reconnect', async () => {
  const { sandbox, provider, sandboxId, wrapper, members } = await createSharedScope(1);
  const [member] = members;
  if (!member) throw new Error('Expected a scope member');
  const { credential, allocationId } = launchIdentity(provider);
  let activeWrapper = wrapper;
  try {
    activeWrapper.close();
    activeWrapper = await FakeWrapper.connect({ sandboxId, credential });
    expect(await activeWrapper.hello({ wrapperId: 'wr_1', allocationId })).toMatchObject({
      type: 'welcome',
    });
    // A same-wrapper reconnect keeps the Worker-signed canonical grant: nothing is minted.
    const frame = await activeWrapper.nextSkipping(['worktree.snapshot'], 2_500);
    expect(frame).toBeNull();
    expect(await sandbox.getAllocationState()).toMatchObject({ kind: 'connected' });
  } finally {
    activeWrapper.close();
  }
});

describe('adopted-handle proxy scope view', () => {
  it('reads only member identities without parsing unrelated routes or credentials', async () => {
    const { sandbox, worktreeId, members, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      db.insert(routes)
        .values({
          session_id: 'unrelated',
          spec: 'invalid JSON',
          credential_source: 'invalid JSON',
          state: 'ready',
          attempt_id: 'unrelated',
          updated_at: Date.now(),
        })
        .run();
      db.update(routes)
        .set({ credential_source: 'invalid JSON' })
        .where(eq(routes.session_id, sibling.sessionId))
        .run();
    });
    const fence = await sandbox.getRuntimeCredentialProxyFence({
      ownerId: USER_ID,
      sessionId: creator.sessionId,
      kiloSessionId: creator.kiloId,
      directory: creator.directory,
      handle: creator.handle,
      originProof: origin,
    });
    expect(fence?.scopeView).toEqual({
      scopeId: worktreeId,
      expectedOrganizationId: ORG_ID,
      memberRoots: [
        { kiloSessionId: creator.kiloId, cloudAgentSessionId: creator.sessionId },
        { kiloSessionId: sibling.kiloId, cloudAgentSessionId: sibling.sessionId },
      ],
    });
  });

  it.each(['failed', 'missing', 'wrong-kilo', 'wrong-directory'])(
    'excludes a %s member from the current scope view',
    async condition => {
      const { sandbox, members, origin } = await createSharedScope(2);
      const [creator, sibling] = members;
      if (!creator || !sibling) throw new Error('Expected two scope members');
      const input = {
        ownerId: USER_ID,
        sessionId: creator.sessionId,
        kiloSessionId: creator.kiloId,
        directory: creator.directory,
        handle: creator.handle,
        originProof: origin,
      };
      expect(
        (await sandbox.getRuntimeCredentialProxyFence(input))?.scopeView?.memberRoots.map(
          root => root.kiloSessionId
        )
      ).toEqual([creator.kiloId, sibling.kiloId]);
      await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage);
        const where = eq(routes.session_id, sibling.sessionId);
        if (condition === 'missing') db.delete(routes).where(where).run();
        else if (condition === 'failed')
          db.update(routes).set({ state: 'failed' }).where(where).run();
        else {
          const row = db.select({ spec: routes.spec }).from(routes).where(where).get();
          if (!row) throw new Error('Expected the member route');
          const spec = controlPlaneRouteSpecSchema.parse(JSON.parse(row.spec));
          db.update(routes)
            .set({
              spec: JSON.stringify({
                ...spec,
                kiloSessionId: condition === 'wrong-kilo' ? kiloSessionId() : sibling.kiloId,
                directory: condition === 'wrong-directory' ? '/workspace/other' : input.directory,
              }),
            })
            .where(where)
            .run();
        }
      });
      expect(
        (await sandbox.getRuntimeCredentialProxyFence(input))?.scopeView?.memberRoots.map(
          root => root.kiloSessionId
        )
      ).toEqual([creator.kiloId]);
    }
  );
});

describe('SandboxControlV2 scope-handle resolution', () => {
  it('denies a handle that is not in the accepted set', async () => {
    const { sandbox, members, origin } = await createSharedScope(2);
    const issuer = members[0]!;
    const fence = await currentFence(sandbox);
    const unattached = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: issuer.sessionId,
      kiloSessionId: issuer.kiloId,
      userId: USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: Date.now() + 3_600_000,
      state: 'active',
    });
    const handle = await issueRuntimeCredentialProxyHandle(env, unattached);
    const outcome = await resolveHandle(sandbox, handle, origin);
    expect(outcome).toEqual({ type: 'denied' });
  });

  it('denies a handle for a different user without returning a sibling token', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [issuer] = members;
    const fence = await currentFence(sandbox);
    const grant = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: issuer!.sessionId,
      kiloSessionId: issuer!.kiloId,
      userId: OTHER_USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: Date.now() + 3_600_000,
      state: 'active',
    });
    const foreignHandle = await issueRuntimeCredentialProxyHandle(env, grant);
    const handleDigest = await digestRuntimeProxyHandle(foreignHandle);
    await runInDurableObject(sandbox, (_instance, state) => {
      addAcceptedHandleSync(state.storage.kv, scopeGrantId, {
        handleDigest,
        issuerSessionId: issuer!.sessionId,
        scopeId: scopeGrantId.split(':')[0] ?? scopeGrantId,
        exp: Date.now() + 3_600_000,
        fence,
      });
    });

    const outcome = await resolveHandle(sandbox, foreignHandle, origin);
    expect(outcome).toEqual({ type: 'denied' });
  });

  it('serves through a sibling when the issuer is locally revoked', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator!.handle,
      creator!,
      await currentFence(sandbox)
    );
    await setAuthorizationState(creator!.stub, 'revoked');

    const outcome = await resolveHandle(sandbox, creator!.handle, origin);
    expect(outcome.type).toBe('served');
    if (outcome.type !== 'served') throw new Error('expected served');
    expect(outcome.token).toBe(sibling!.token);
    expect(outcome.runtimeAuthorization.resourceId).toBe(sibling!.sessionId);
    expect(outcome.organizationId).toBe(ORG_ID);
  });

  it('does not fall back through a Factory workspace even with an accepted shared handle', async () => {
    const { sandbox, members, origin, worktreeId } = await createSharedScope(2);
    const [issuer] = members;
    if (!issuer) throw new Error('Expected a handle issuer');
    await setAuthorizationState(issuer.stub, 'revoked');
    await expect(resolveHandle(sandbox, issuer.handle, origin)).resolves.toMatchObject({
      type: 'served',
    });
    await runInDurableObject(sandbox, (_instance, state) => {
      adoptWorkspaceSpec(drizzle(state.storage), {
        workspaceId: worktreeId,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec: workspaceSpecPayloadSchema.parse({
          factoryGrantId: crypto.randomUUID(),
          mode: 'repository',
          directory: worktreeId,
          owner: { userId: USER_ID, orgId: ORG_ID },
          payer: { type: 'org', id: ORG_ID },
          provider: 'kilo-managed',
          providerBinding: { kind: 'cloudflare-containers' },
          allocation: 'cloudflare-containers-standard-3',
          repositories: [{ fullName: 'acme/repo' }],
        }),
      });
    });
    await expect(resolveHandle(sandbox, issuer.handle, origin)).resolves.toEqual({
      type: 'denied',
    });
  });

  it('serves a scope handle only with this sandbox origin proof', async () => {
    const { sandbox, members, scopeGrantId, origin } = await createSharedScope(2);
    const [creator] = members;
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator!.handle,
      creator!,
      await currentFence(sandbox)
    );
    await setAuthorizationState(creator!.stub, 'revoked');
    const otherSandboxId = await generateSandboxId(newSessionId());
    const otherOrigin = await fakeRuntimeProxyOrigin(otherSandboxId);

    for (const proof of [undefined, otherOrigin]) {
      expect(await resolveHandle(sandbox, creator!.handle, proof)).toEqual({ type: 'denied' });
    }
    expect((await resolveHandle(sandbox, creator!.handle, origin)).type).toBe('served');
  });
});

/** Signs a handle for `session` under `fence`, as the Session DO's mint would. */
function signFenceHandle(
  session: Member,
  fence: AcceptedHandleFence,
  options: { userId?: string; leaseExpiresAt?: number } = {}
): Promise<string> {
  return issueRuntimeCredentialProxyHandle(
    env,
    createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: crypto.randomUUID(),
      sessionId: session.sessionId,
      kiloSessionId: session.kiloId,
      userId: options.userId ?? USER_ID,
      orgId: ORG_ID,
      mode: 'direct',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
      leaseExpiresAt: options.leaseExpiresAt ?? Date.now() + 3_600_000,
      state: 'active',
    })
  );
}

describe('adopted-handle claim and accepted-set consistency', () => {
  it('records and serves the handle the member rows already hold', async () => {
    const { sandbox, wrapper, scopeGrantId, members, origin } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    const fence = await currentFence(sandbox);

    // A live accepted entry for a string no member row holds keeps the scope
    // adopted under this fence while the rows' own string has no entry.
    const markerHandle = await signFenceHandle(creator, fence);
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    await seedAccepted(sandbox, scopeGrantId, markerHandle, creator, fence);

    // A fresh attempt for the creator re-runs prepare on the same wrapper, so the
    // mint returns the fence's persisted grant: the string its row already holds.
    await reprepare(sandbox, creator);
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials']);
    if (frame?.type !== 'session.prepare') throw new Error(`expected prepare, got ${frame?.type}`);
    const served = frame.credentials?.proxy?.handle ?? '';
    expect(served).toBe(creator.handle);
    wrapper.send({ type: 'session.ready', sessionId: creator.sessionId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: creator.sessionId })).view.state).toBe('ready')
    );

    // The facade resolves the served string for this fence.
    await expect(resolveHandle(sandbox, served, origin)).resolves.toMatchObject({
      type: 'served',
    });

    // And the accepted set carries it, so a later resolution still works.
    const servedDigest = await digestRuntimeProxyHandle(served);
    const stored = await runInDurableObject(sandbox, (_instance, state) => {
      const store = state.storage.kv.get<
        Record<string, Array<{ handleDigest: string; exp: number }>>
      >('runtime_proxy_accepted_handles');
      return (store?.[scopeGrantId] ?? []).filter(
        entry => entry.handleDigest === servedDigest && entry.exp > Date.now()
      );
    });
    expect(stored).toHaveLength(1);
  });

  it('returns fail and serves nothing when the candidate handle does not verify for the owner', async () => {
    const { sandbox, wrapper, scopeGrantId, members } = await createSharedScope(2);
    const [member] = members;
    if (!member) throw new Error('Expected a scope member');
    const fence = await currentFence(sandbox);

    // A live accepted entry for a string no member row holds keeps the scope
    // adoptable under this fence, so the claim below reaches its candidate branch.
    const gateHandle = await signFenceHandle(member, fence);
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    await seedAccepted(sandbox, scopeGrantId, gateHandle, member, fence);

    const foreign = await signFenceHandle(member, fence, { userId: OTHER_USER_ID });
    // The member's row holds no accepted string, so its prepare mints and claims the foreign one.
    await reprepare(sandbox, member, foreign);
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: member.sessionId })).view.state).toBe('failed')
    );
    // The claim failed the attempt and served nothing.
    expect(
      await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials'], 200)
    ).toBeNull();

    // Nothing was accepted for the rejected string.
    expect(await acceptedDigests(sandbox)).not.toContain(await digestRuntimeProxyHandle(foreign));
  });

  it('serves the canonical the row holds when a full accepted set rejects the candidate and the canonical issuer left', async () => {
    const { sandbox, wrapper, scopeGrantId, members } = await createSharedScope(2);
    const [creator, sibling] = members;
    if (!creator || !sibling) throw new Error('Expected two scope members');
    // Both rows already serve the same canonical, minted by the creator.
    expect(sibling.handle).toBe(creator.handle);
    const fence = await currentFence(sandbox);

    // The canonical's issuer stops being a scope member; the sibling's row keeps
    // it. The issuer leaves both member projections together, as membership
    // removal does, because the persisted grant requires a runtime-proxy member
    // to also be a scope member.
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      const grant = readScopeGrant(db, scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      const proxy = grant.kilo.runtimeProxy;
      if (proxy === undefined) throw new Error('missing runtime proxy grant');
      writeScopeGrant(db, {
        ...grant,
        members: grant.members.filter(member => member.sessionId !== creator.sessionId),
        kilo: {
          ...grant.kilo,
          runtimeProxy: {
            ...proxy,
            members: proxy.members.filter(member => member.sessionId !== creator.sessionId),
          },
        },
      });
    });

    // A full accepted set that carries the canonical, so the fallback below can
    // keep serving it. The canonical's own entry sits a minute inside the reissue
    // threshold, which makes the claim adopt the later candidate rather than keep
    // the canonical, without relying on how long the fixture takes.
    await seedAccepted(
      sandbox,
      scopeGrantId,
      creator.handle,
      creator,
      fence,
      Date.now() + 3_540_000
    );
    for (let index = 1; index < ACCEPTED_HANDLES_MAX; index += 1) {
      const extra = await signFenceHandle(creator, fence);
      await seedAccepted(sandbox, scopeGrantId, extra, creator, fence);
    }
    // The set is at the cap, so the candidate cannot be appended.
    const acceptedCount = await runInDurableObject(sandbox, (_instance, state) => {
      const store = state.storage.kv.get<Record<string, unknown[]>>(
        'runtime_proxy_accepted_handles'
      );
      return (store?.[scopeGrantId] ?? []).length;
    });
    expect(acceptedCount).toBe(ACCEPTED_HANDLES_MAX);

    // The canonical is near its reissue threshold and the candidate outlives it,
    // so the claim adopts-candidate and the full set rejects the candidate.
    const candidate = await signFenceHandle(sibling, fence, {
      leaseExpiresAt: Date.now() + 5 * 3_600_000,
    });
    expect(candidate).not.toBe(sibling.handle);

    await reprepare(sandbox, sibling, candidate);
    const frame = await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials']);
    if (frame?.type !== 'session.prepare') throw new Error(`expected prepare, got ${frame?.type}`);

    // The row already serves the canonical, so the claim serves that string
    // rather than the rejected candidate or a failure.
    expect(frame.credentials?.proxy?.handle).toBe(sibling.handle);
  });

  it('returns fail for a candidate the member row already holds when the accepted set does not carry it', async () => {
    const { sandbox, wrapper, scopeGrantId, members, origin } = await createSharedScope(1);
    const [member] = members;
    if (!member) throw new Error('Expected a scope member');
    const fence = await currentFence(sandbox);

    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_accepted_handles');
    });
    // A live accepted entry for a string no member row holds keeps the scope
    // adoptable under this fence, so the claim below reaches its candidate branch.
    const markerHandle = await signFenceHandle(member, fence);
    await seedAccepted(sandbox, scopeGrantId, markerHandle, member, fence);

    // A string that verifies for this fence but belongs to another owner. Only the
    // accepted-set check stands between the row holding it and serving it; the
    // owner check behind that check refuses it.
    const unaccepted = await signFenceHandle(member, fence, { userId: OTHER_USER_ID });
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      const grant = readScopeGrant(db, scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      const proxy = grant.kilo.runtimeProxy;
      if (proxy === undefined) throw new Error('missing runtime proxy grant');
      writeScopeGrant(db, {
        ...grant,
        kilo: {
          ...grant.kilo,
          runtimeProxy: {
            ...proxy,
            members: proxy.members.map(row =>
              row.sessionId === member.sessionId ? { ...row, handle: unaccepted } : row
            ),
          },
        },
      });
    });

    // The member row already carries the string its Session DO mints, but that
    // string is not registered for the current fence, so the prepare must fail
    // rather than serve a value the facade would not resolve.
    await reprepare(sandbox, member, unaccepted);
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: member.sessionId })).view.state).toBe('failed')
    );
    expect(
      await wrapper.nextSkipping(['worktree.snapshot', 'session.credentials'], 200)
    ).toBeNull();

    // The facade denies the refused string for this fence.
    await expect(resolveHandle(sandbox, unaccepted, origin)).resolves.toEqual({ type: 'denied' });

    // Nothing was accepted for the refused string, anywhere.
    expect(await acceptedDigests(sandbox)).not.toContain(
      await digestRuntimeProxyHandle(unaccepted)
    );

    // And the claim changed no member row: the string is still there.
    const stored = await runInDurableObject(sandbox, (_instance, state) => {
      const grant = readScopeGrant(drizzle(state.storage), scopeGrantId);
      if (grant === null) throw new Error('missing scope grant');
      return grant.kilo.runtimeProxy?.members.find(row => row.sessionId === member.sessionId)
        ?.handle;
    });
    expect(stored).toBe(unaccepted);
  });
});
