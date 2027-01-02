import { createExecutionContext, env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { RUNTIME_PROXY_GRANT_KEY } from '../../src/runtime-credential-proxy.js';
import worker from '../../src/server.js';
import { RUNTIME_PROXY_ORIGIN_HEADER } from '../../src/runtime-credential-proxy-origin.js';
import type { Env } from '../../src/types.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import {
  createFakeCredentialBroker,
  type FakeCredentialBroker,
  type FakeGitSigning,
  fakeOutboundContainerId,
  fakeRuntimeProxyOrigin,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { waitFor } from './wait-for.js';
import { allocation as allocationTable } from '../../src/control-plane/sandbox/sqlite-schema.js';
import { readRoute, writeRoute } from '../../src/control-plane/sandbox/routes.js';
import { readProviderPinJson } from '../../src/control-plane/sandbox/allocation-store.js';
import type { StoredProviderPin } from '../../src/control-plane/sandbox/provider-adapters.js';
import { listScopeGrants, writeScopeGrant } from '../../src/control-plane/sandbox/scope-grants.js';
import { resolveSessionCredential } from '../../src/sandbox-control/session-credentials.js';
import { answerStackProxyRequest } from '../../src/aws-stack-proxy/stack-proxy-requests.js';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import { awsEgressFixture } from '../fixtures/aws-egress.js';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { installAwsEgressAdmission, restart, setEnv } from './helpers/sandbox-control.js';
import {
  BYOC,
  USER_ID,
  WORKER_URL,
  createProvider,
  createSession,
  installSandbox,
  kiloSessionId,
  launchIdentity,
  newSessionId,
  prepareProxy,
  revokeProxyAuthorization,
  sealedRuntimeAuthorization,
} from './helpers/sandbox-control-v2-runtime-proxy-test-support.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxControlV2 runtime credential proxy signing (R1)', () => {
  it('applies the strict personal signing admission gates before any signer call', async () => {
    const { creator, creatorId, sandbox, origin, directory } = await prepareProxy(
      undefined,
      undefined,
      true
    );
    const metadata = await creator.getMetadata();
    const kiloId = metadata?.auth.kiloSessionId;
    if (!kiloId) throw new Error('missing kilo session id');
    const fence = await sandbox.getRuntimeCredentialProxyFence({
      ownerId: USER_ID,
      sessionId: creatorId,
      kiloSessionId: kiloId,
      directory,
      originProof: origin,
    });
    if (fence === null) throw new Error('missing live fence');

    // No platform proof: refused even with the rollout allowlist unset.
    expect(await sandbox.authorizeGitCommitSigning({ sessionId: creatorId, fence })).toMatchObject({
      type: 'denied',
      reason: 'origin_unverified',
    });
    // A handle from another allocation cannot pass the live binding.
    expect(
      await sandbox.authorizeGitCommitSigning({
        sessionId: creatorId,
        fence: { ...fence, allocationId: 'allocation-other' },
        originProof: origin,
      })
    ).toMatchObject({ type: 'denied', reason: 'runtime_binding_changed' });
    // The verified request reaches the workspace rule: this fixture has no
    // personal signing grant, so the whole workspace signs nothing.
    expect(
      await sandbox.authorizeGitCommitSigning({
        sessionId: creatorId,
        fence,
        originProof: origin,
      })
    ).toMatchObject({ type: 'denied', reason: 'workspace_mixed' });
    // An AWS sandbox has no runtime proxy origin proof: its stack proxy grant is
    // the proof, so the facade's header-only request fails closed before the
    // route read. The sandbox starts again pinned to AWS.
    const restarted = await runInDurableObject(sandbox, async (instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      const pin = JSON.parse(String(await readProviderPinJson(db))) as StoredProviderPin;
      await db
        .update(allocationTable)
        .set({
          provider_pin: JSON.stringify({
            ...pin,
            provider: 'aws-ec2',
            configuration: undefined,
            byoc: BYOC,
          }),
        })
        .where(eq(allocationTable.id, 'current'));
      const fresh = await restart(instance, state, () => {});
      return fresh.authorizeGitCommitSigning({ sessionId: creatorId, fence, originProof: origin });
    });
    expect(restarted).toMatchObject({
      type: 'denied',
      reason: 'origin_unverified',
      provider: 'aws-ec2',
    });
  });

  it('refuses signing for a wrapper that did not negotiate it', async () => {
    const { creator, creatorId, sandbox, origin, directory } = await prepareProxy();
    const metadata = await creator.getMetadata();
    const kiloId = metadata?.auth.kiloSessionId;
    if (!kiloId) throw new Error('missing kilo session id');
    const fence = await sandbox.getRuntimeCredentialProxyFence({
      ownerId: USER_ID,
      sessionId: creatorId,
      kiloSessionId: kiloId,
      directory,
      originProof: origin,
    });
    if (fence === null) throw new Error('missing live fence');
    expect(
      await sandbox.authorizeGitCommitSigning({ sessionId: creatorId, fence, originProof: origin })
    ).toMatchObject({ type: 'denied', reason: 'wrapper_unsupported' });
  });

  const SIGNING_EMAIL = 'user-1@users.noreply.github.com';
  const SIGNING_IDENTITY = {
    authorizationId: '11111111-1111-4111-8111-111111111111',
    connectionGeneration: '22222222-2222-4222-8222-222222222222',
    signingKeyVersion: 1,
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeSigningKeyFixtureForTestsOnly',
    email: SIGNING_EMAIL,
  };

  function signingCommit(body: string): Uint8Array {
    return new TextEncoder().encode(
      [
        `tree ${'a'.repeat(40)}`,
        `author user-1 <${SIGNING_EMAIL}> 1765209600 +0000`,
        `committer user-1 <${SIGNING_EMAIL}> 1765209600 +0000`,
        '',
        body,
        '',
      ].join('\n')
    );
  }

  async function sha256Hex(bytes: Uint8Array): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
  }

  type FakeSigner = {
    calls: Array<{ capability: string; outboundContainerId: string; commitBytes: Uint8Array }>;
    signGitCommit: (input: {
      capability: string;
      outboundContainerId: string;
      commitBytes: Uint8Array;
    }) => Promise<{ success: true; signature: string } | { success: false; reason: string }>;
  };

  /** Signs nothing: the armor carries the digest of the exact bytes received. */
  function createFakeSigner(): FakeSigner {
    const calls: FakeSigner['calls'] = [];
    return {
      calls,
      async signGitCommit(input) {
        const commitBytes =
          input.commitBytes instanceof Uint8Array
            ? input.commitBytes
            : new Uint8Array(input.commitBytes);
        calls.push({
          capability: input.capability,
          outboundContainerId: input.outboundContainerId,
          commitBytes,
        });
        return {
          success: true,
          signature: `-----BEGIN SSH SIGNATURE-----\n${await sha256Hex(commitBytes)}\n-----END SSH SIGNATURE-----`,
        };
      },
    };
  }

  /** A broker whose GitHub issuance can change, to model a signing-key rotation. */
  function createRotatingBroker(initial: FakeCredentialBroker) {
    let active = initial;
    const broker: FakeCredentialBroker = {
      githubIssued: () => active.githubIssued(),
      githubCapabilityRepositories: () => active.githubCapabilityRepositories(),
      issueGitHubSessionCapability: params => active.issueGitHubSessionCapability(params),
    };
    return { broker, use: (next: FakeCredentialBroker) => (active = next) };
  }

  function personalSigningBroker(identity: FakeGitSigning): FakeCredentialBroker {
    return createFakeCredentialBroker('standard', { source: 'user', gitSigning: identity });
  }

  function requestGitSign(handle: string, origin: string, body: Uint8Array, signer: FakeSigner) {
    return worker.fetch(
      new Request(`${WORKER_URL}/api/git-sign`, {
        method: 'POST',
        headers: { authorization: `Bearer ${handle}`, [RUNTIME_PROXY_ORIGIN_HEADER]: origin },
        body,
      }),
      { ...env, WORKER_URL, GIT_COMMIT_SIGNER: signer } as unknown as Env,
      createExecutionContext()
    );
  }

  async function prepareSigningProxy(broker?: FakeCredentialBroker) {
    const creatorId = newSessionId();
    const sandboxId = await generateSandboxId(creatorId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const provider = createProvider();
    const credentialBroker =
      broker ??
      createFakeCredentialBroker('standard', {
        source: 'user',
        gitSigning: SIGNING_IDENTITY,
      });
    const sandbox = await installSandbox(sandboxId, provider, credentialBroker);
    const { seal, token } = await sealedRuntimeAuthorization(creatorId);
    const creator = await createSession({
      sessionId: creatorId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      contained: true,
      repository: { type: 'github', repo: 'acme/widgets', allowUserAuthorization: true },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    await wrapper.hello({
      wrapperId: 'wr_signing',
      allocationId: identity.allocationId,
      supportsGitSigning: true,
    });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare' || !first.credentials.proxy)
      throw new Error('missing signing proxy');
    wrapper.send({ type: 'session.ready', sessionId: creatorId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: creatorId })).view.state).toBe('ready')
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    return {
      creator,
      creatorId,
      sandbox,
      sandboxId,
      origin,
      handle: first.credentials.proxy.handle,
      wrapper,
    };
  }

  function readQuota(sandbox: DurableObjectStub<SandboxControlV2>) {
    return runInDurableObject(sandbox, (_instance, state) =>
      state.storage.get<{ utcDay: string; count: number }>('git_sign_quota')
    );
  }

  it('signs one admitted commit through both durable objects with the exact bytes', async () => {
    const { sandbox, sandboxId, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    const bytes = signingCommit('personal signing');
    try {
      const response = await requestGitSign(handle, origin, bytes, signer);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(await sha256Hex(bytes));
      expect(signer.calls).toHaveLength(1);
      expect(signer.calls[0]).toMatchObject({
        capability: expect.stringMatching(/^kgh2\./),
        outboundContainerId: fakeOutboundContainerId(sandboxId),
      });
      expect(signer.calls[0]?.commitBytes).toEqual(bytes);
      expect(await readQuota(sandbox)).toEqual({
        utcDay: new Date().toISOString().slice(0, 10),
        count: 1,
      });
    } finally {
      wrapper.close();
    }
  });

  it('admits only the remaining quota slot under concurrent requests', async () => {
    const { sandbox, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    const utcDay = new Date().toISOString().slice(0, 10);
    try {
      await runInDurableObject(sandbox, (_instance, state) =>
        state.storage.put('git_sign_quota', { utcDay, count: 999 })
      );
      const responses = await Promise.all([
        requestGitSign(handle, origin, signingCommit('first'), signer),
        requestGitSign(handle, origin, signingCommit('second'), signer),
      ]);
      expect(responses.map(response => response.status).sort()).toEqual([200, 429]);
      await Promise.all(responses.map(response => response.text()));
      expect(signer.calls).toHaveLength(1);
      expect(await readQuota(sandbox)).toEqual({ utcDay, count: 1_000 });
    } finally {
      wrapper.close();
    }
  });

  it('answers 429 when the signer refuses its own per-user quota', async () => {
    const { origin, handle, wrapper } = await prepareSigningProxy();
    const signer: FakeSigner = {
      calls: [],
      signGitCommit: async () => ({ success: false, reason: 'quota_exceeded' }),
    };
    try {
      const response = await requestGitSign(handle, origin, signingCommit('limited'), signer);
      expect(response.status).toBe(429);
      expect(await response.text()).toBe('Signing quota exceeded');
    } finally {
      wrapper.close();
    }
  });

  it('refuses a malformed commit without consuming quota or reaching the signer', async () => {
    const { sandbox, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    const utcDay = new Date().toISOString().slice(0, 10);
    try {
      await runInDurableObject(sandbox, (_instance, state) =>
        state.storage.put('git_sign_quota', { utcDay, count: 5 })
      );
      const response = await requestGitSign(
        handle,
        origin,
        new TextEncoder().encode('not a commit object'),
        signer
      );
      expect(response.status).toBe(400);
      expect(signer.calls).toHaveLength(0);
      expect(await readQuota(sandbox)).toEqual({ utcDay, count: 5 });
    } finally {
      wrapper.close();
    }
  });

  it('refreshes a stale SCM capability before signing a warm session', async () => {
    const { sandbox, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    try {
      // A warm route can outlive the three-hour capability cache; the route
      // itself stays live.
      await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = listScopeGrants(db)[0];
        if (grant === undefined || grant.scm?.capability === undefined)
          throw new Error('missing signing grant');
        writeScopeGrant(db, {
          ...grant,
          scm: {
            ...grant.scm,
            capability: { ...grant.scm.capability, expiresAt: Date.now() - 1 },
          },
        });
      });

      const response = await requestGitSign(
        handle,
        origin,
        signingCommit('stale capability'),
        signer
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('BEGIN SSH SIGNATURE');
      expect(signer.calls).toHaveLength(1);

      const expiresAt = await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        return listScopeGrants(db)[0]?.scm?.capability?.expiresAt;
      });
      expect(expiresAt).toBeGreaterThan(Date.now());

      // The refresh keeps the identity the grant was issued with.
      const identity = await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        return listScopeGrants(db)[0]?.scm?.signing;
      });
      expect(identity).toMatchObject({
        publicKey: SIGNING_IDENTITY.publicKey,
        email: SIGNING_IDENTITY.email,
        signingKeyVersion: SIGNING_IDENTITY.signingKeyVersion,
      });
    } finally {
      wrapper.close();
    }
  });

  it('refuses a refresh that seals a rotated signing key and leaves the grant unchanged', async () => {
    const rotation = createRotatingBroker(personalSigningBroker(SIGNING_IDENTITY));
    const rotatedIdentity = {
      ...SIGNING_IDENTITY,
      signingKeyVersion: SIGNING_IDENTITY.signingKeyVersion + 1,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotatedSigningKeyFixtureForTests',
    };
    const { sandbox, origin, handle, wrapper } = await prepareSigningProxy(rotation.broker);
    const signer = createFakeSigner();
    try {
      const expiredAt = Date.now() - 1;
      await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = listScopeGrants(db)[0];
        if (grant === undefined || grant.scm?.capability === undefined)
          throw new Error('missing signing grant');
        writeScopeGrant(db, {
          ...grant,
          scm: {
            ...grant.scm,
            capability: { ...grant.scm.capability, expiresAt: expiredAt },
          },
        });
      });

      // The key rotates before the stale capability is refreshed.
      rotation.use(personalSigningBroker(rotatedIdentity));
      const response = await requestGitSign(handle, origin, signingCommit('rotated key'), signer);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('Signing denied');
      expect(signer.calls).toHaveLength(0);

      const stored = await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = listScopeGrants(db)[0];
        return {
          expiresAt: grant?.scm?.capability?.expiresAt,
          signing: grant?.scm?.signing,
        };
      });
      expect(stored.expiresAt).toBe(expiredAt);
      expect(stored.signing).toMatchObject({
        publicKey: SIGNING_IDENTITY.publicKey,
        email: SIGNING_IDENTITY.email,
        signingKeyVersion: SIGNING_IDENTITY.signingKeyVersion,
      });
    } finally {
      wrapper.close();
    }
  });

  it('renews Git credentials after a key rotation without granting signing', async () => {
    const rotation = createRotatingBroker(personalSigningBroker(SIGNING_IDENTITY));
    const rotatedIdentity = {
      ...SIGNING_IDENTITY,
      signingKeyVersion: SIGNING_IDENTITY.signingKeyVersion + 1,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIRotatedSigningKeyFixtureForTests',
    };
    const { sandbox, origin, handle, wrapper } = await prepareSigningProxy(rotation.broker);
    const signer = createFakeSigner();
    try {
      await runInDurableObject(sandbox, (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = listScopeGrants(db)[0];
        if (grant === undefined || grant.scm?.capability === undefined)
          throw new Error('missing signing grant');
        writeScopeGrant(db, {
          ...grant,
          scm: {
            ...grant.scm,
            capability: { ...grant.scm.capability, expiresAt: Date.now() - 1 },
          },
        });
      });

      // The user rotates the key, then a managed Git request renews the
      // capability through the same resolve + persist pair the sandbox uses.
      rotation.use(personalSigningBroker(rotatedIdentity));
      const renewed = await runInDurableObject(sandbox, async (instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const grant = listScopeGrants(db)[0];
        if (
          grant === undefined ||
          grant.scm?.alias === undefined ||
          grant.outboundContainerId === undefined
        ) {
          throw new Error('missing signing grant');
        }
        const result = await resolveSessionCredential({
          env: instance.env,
          grant,
          credential: grant.scm.alias,
          url: 'https://github.com/acme/widgets.git',
          method: 'GET',
          outboundContainerId: grant.outboundContainerId,
        });
        if (result === null) throw new Error('Git credential renewal failed');
        writeScopeGrant(db, result.grant);
        return { signing: result.grant.scm?.signing, credential: result.credential };
      });
      // The renewal succeeds and the grant keeps no signing authority.
      expect(renewed.credential).toMatch(/^kgh2\./);
      expect(renewed.signing).toBeUndefined();

      const response = await requestGitSign(
        handle,
        origin,
        signingCommit('after rotation'),
        signer
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('Signing denied');
      expect(signer.calls).toHaveLength(0);
    } finally {
      wrapper.close();
    }
  });

  it('denies a signing handle after its runtime authorization is revoked', async () => {
    const { creator, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    try {
      await revokeProxyAuthorization(creator);
      const response = await requestGitSign(handle, origin, signingCommit('revoked'), signer);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe('Signing denied');
      expect(signer.calls).toHaveLength(0);
    } finally {
      wrapper.close();
    }
  });

  it('denies a signing handle whose stored grant names a replaced allocation', async () => {
    const { creator, origin, handle, wrapper } = await prepareSigningProxy();
    const signer = createFakeSigner();
    try {
      // A reconnect or replacement mints a new allocation; the stored grant still
      // attributes the handle to the previous one.
      await runInDurableObject(creator, async (_instance, state) => {
        const grant = await state.storage.get<Record<string, unknown>>(RUNTIME_PROXY_GRANT_KEY);
        if (grant === null) throw new Error('missing runtime proxy grant');
        await state.storage.put(RUNTIME_PROXY_GRANT_KEY, {
          ...grant,
          allocationId: 'allocation-replaced',
        });
      });
      const response = await requestGitSign(handle, origin, signingCommit('replaced'), signer);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('Signing denied');
      expect(signer.calls).toHaveLength(0);
    } finally {
      wrapper.close();
    }
  });
});

describe('AWS personal commit signing through the stack proxy', () => {
  const AWS_SIGNING_EMAIL = 'user-2@users.noreply.github.com';
  const AWS_SIGNING_IDENTITY = {
    authorizationId: '33333333-3333-4333-8333-333333333333',
    connectionGeneration: '44444444-4444-4444-8444-444444444444',
    signingKeyVersion: 1,
    publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAwsSigningKeyFixtureForTestsOnly',
    email: AWS_SIGNING_EMAIL,
  };

  function awsCommit(body: string): Uint8Array {
    return new TextEncoder().encode(
      [
        `tree ${'b'.repeat(40)}`,
        `author user-2 <${AWS_SIGNING_EMAIL}> 1765209600 +0000`,
        `committer user-2 <${AWS_SIGNING_EMAIL}> 1765209600 +0000`,
        '',
        body,
        '',
      ].join('\n')
    );
  }

  function awsSigner() {
    const calls: Array<{
      capability: string;
      outboundContainerId: string;
      commitBytes: Uint8Array;
    }> = [];
    return {
      calls,
      async signGitCommit(input: {
        capability: string;
        outboundContainerId: string;
        commitBytes: Uint8Array;
      }) {
        calls.push(input);
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input.commitBytes));
        const hex = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
        return { success: true as const, signature: `-----BEGIN SSH SIGNATURE-----\n${hex}\n` };
      },
    };
  }

  async function prepareAwsSigningProxy(protocolVersion = 3) {
    const creatorId = newSessionId();
    const sandboxId = await generateSandboxId(creatorId);
    const provider = createProvider();
    const fixture = await awsEgressFixture();
    const sandbox = await installSandbox(
      sandboxId,
      provider,
      createFakeCredentialBroker('standard', {
        source: 'user',
        gitSigning: AWS_SIGNING_IDENTITY,
      })
    );
    const status = {
      connected: true,
      protocolVersion,
      instanceId: fixture.proof.instanceId,
    };
    await runInDurableObject(sandbox, instance => {
      installAwsEgressAdmission(instance, fixture.api);
      setEnv(instance, {
        AWS_STACK_PROXY: { getByName: () => ({ status: async () => status }) },
      });
    });
    const { seal, token } = await sealedRuntimeAuthorization(creatorId);
    await createSession({
      sessionId: creatorId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      provider: 'aws-ec2',
      contained: true,
      repository: { type: 'github', repo: 'acme/widgets', allowUserAuthorization: true },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    await wrapper.hello({
      wrapperId: 'wr_aws_signing',
      allocationId: identity.allocationId,
      supportsGitSigning: true,
    });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare' || !first.credentials.proxy)
      throw new Error('missing signing proxy');
    wrapper.send({ type: 'session.ready', sessionId: creatorId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: creatorId })).view.state).toBe('ready')
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    const grant: AwsStackProxyGrant = {
      address: '10.84.1.20',
      instanceId: fixture.proof.instanceId,
      sandboxId,
      allocationId: fixture.proof.allocationId,
      allocationRef: 'aws-ec2/test',
      audit: false,
      interceptedHosts: [],
    };
    return {
      sandbox,
      sandboxId,
      creatorId,
      handle: first.credentials.proxy.handle,
      prepare: first,
      wrapper,
      fixture,
      status,
      grant,
    };
  }

  function requestGitSign(
    signingEnv: Env,
    grant: AwsStackProxyGrant,
    handle: string,
    bytes: Uint8Array,
    signer: ReturnType<typeof awsSigner>
  ) {
    return answerStackProxyRequest(
      { ...signingEnv, GIT_COMMIT_SIGNER: signer } as unknown as Env,
      grant,
      {
        type: 'git_sign',
        id: crypto.randomUUID(),
        sandboxId: grant.sandboxId,
        allocationId: grant.allocationId,
        handle,
        commit: { base64: Buffer.from(bytes).toString('base64') },
      }
    );
  }

  function readAwsQuota(sandbox: DurableObjectStub<SandboxControlV2>) {
    return runInDurableObject(sandbox, (_instance, state) =>
      state.storage.get<{ utcDay: string; count: number }>('git_sign_quota')
    );
  }

  it('signs the exact AWS commit bytes and charges one attempt', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    const bytes = awsCommit('aws signing');
    try {
      expect(
        h.prepare.type === 'session.prepare' && h.prepare.credentials.git?.signing
      ).toMatchObject({
        publicKey: AWS_SIGNING_IDENTITY.publicKey,
        email: AWS_SIGNING_EMAIL,
        signUrl: 'http://10.84.0.10:3129/git-sign',
      });
      const reply = await requestGitSign(env as Env, h.grant, h.handle, bytes, signer);
      expect(reply).toMatchObject({
        type: 'git_sign_result',
        result: { kind: 'signed' },
      });
      expect(signer.calls).toHaveLength(1);
      expect(signer.calls[0].capability).toMatch(/^kgh2\./);
      expect(signer.calls[0].outboundContainerId).toBe(h.sandboxId);
      expect(signer.calls[0].commitBytes).toEqual(bytes);
      expect(await readAwsQuota(h.sandbox)).toEqual({
        utcDay: new Date().toISOString().slice(0, 10),
        count: 1,
      });
      if (reply.type === 'git_sign_result' && reply.result.kind === 'signed')
        expect(reply.result.signature).toContain('BEGIN SSH SIGNATURE');
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses a grant whose allocation no longer holds the workspace', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    try {
      const workspace = h.fixture.context.workspace;
      if (!workspace) throw new Error('missing workspace');
      h.fixture.setWorkspace({
        ...workspace,
        allocation: { ...workspace.allocation, granted: false },
      });
      const reply = await requestGitSign(env as Env, h.grant, h.handle, awsCommit('stale'), signer);
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 403 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses a grant that names another sandbox for this handle', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    try {
      const reply = await requestGitSign(
        env as Env,
        { ...h.grant, sandboxId: 'sbx_other_sandbox' },
        h.handle,
        awsCommit('cross sandbox'),
        signer
      );
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 401 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses an admission that expires before the signing decision and charges no quota', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    const identity = h.fixture.api.identity;
    const authenticate = identity.authenticate;
    const startedAt = h.fixture.now;
    // Hold the checked admission past its 60-second window before the decision is used.
    identity.authenticate = async (...args: Parameters<typeof authenticate>) => {
      const admission = await authenticate(...args);
      h.fixture.setNow(startedAt + 61_000);
      return admission;
    };
    try {
      const reply = await requestGitSign(
        env as Env,
        h.grant,
        h.handle,
        awsCommit('expired admission'),
        signer
      );
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 403 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses a signing request when a sibling route disagrees on the signing identity', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    const siblingId = newSessionId();
    await runInDurableObject(h.sandbox, async instance => {
      const db = (instance as unknown as { db: Parameters<typeof readRoute>[0] }).db;
      const creator = await readRoute(db, h.creatorId);
      if (creator === null || creator.grant === null) throw new Error('missing creator route');
      // A second ready route in the same sandbox whose grant carries another
      // personal signing identity.
      const other = structuredClone(creator.grant);
      other.scopeId = crypto.randomUUID();
      if (other.scm?.signing !== undefined) {
        other.scm = {
          ...other.scm,
          signing: {
            ...other.scm.signing,
            authorizationId: '55555555-5555-4555-8555-555555555555',
            publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOtherSigningKeyFixtureForTests',
          },
        };
      }
      writeScopeGrant(db, other);
      writeRoute(db, {
        ...creator,
        sessionId: siblingId,
        spec: { ...creator.spec, sessionId: siblingId },
        grant: other,
        state: 'ready',
        attemptDeadlineAt: 0,
        reason: null,
      });
    });
    try {
      const reply = await requestGitSign(
        env as Env,
        h.grant,
        h.handle,
        awsCommit('mixed workspace'),
        signer
      );
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 403 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses a grant of another allocation without charging quota', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    try {
      const reply = await requestGitSign(
        env as Env,
        { ...h.grant, allocationId: crypto.randomUUID() },
        h.handle,
        awsCommit('other allocation'),
        signer
      );
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 403 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses a malformed commit before the session or the quota', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    try {
      const reply = await requestGitSign(
        env as Env,
        h.grant,
        h.handle,
        new TextEncoder().encode('not a commit object'),
        signer
      );
      expect(reply).toMatchObject({ result: { kind: 'deny', status: 400 } });
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('refuses the public facade route for an AWS session', async () => {
    const h = await prepareAwsSigningProxy();
    const signer = awsSigner();
    try {
      const origin = await fakeRuntimeProxyOrigin(h.sandboxId);
      const response = await worker.fetch(
        new Request(`${WORKER_URL}/api/git-sign`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${h.handle}`,
            [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
          },
          body: awsCommit('facade'),
        }),
        { ...env, WORKER_URL, GIT_COMMIT_SIGNER: signer } as unknown as Env,
        createExecutionContext()
      );
      expect(response.status).toBe(403);
      expect(signer.calls).toHaveLength(0);
      expect(await readAwsQuota(h.sandbox)).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });

  it('projects no signing for a stack proxy that cannot answer git_sign', async () => {
    const h = await prepareAwsSigningProxy(2);
    try {
      const git = h.prepare.type === 'session.prepare' ? h.prepare.credentials.git : undefined;
      expect(git).toBeDefined();
      expect(git?.signing).toBeUndefined();
    } finally {
      h.wrapper.close();
    }
  });
});
