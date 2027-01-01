import { createExecutionContext, env, reset, runInDurableObject } from 'cloudflare:test';
import { generateKeyPairSync } from 'node:crypto';
import { withTimeout } from '@kilocode/worker-utils';
import {
  renewRuntimeAuthorization,
  RuntimeAuthorizationRevokedError,
  sealRuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordSessionIngestRuntimeParent } from '../../src/session-ingest-runtime-token.js';
import { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import type { ControlPlaneSessionPeer } from '../../src/control-plane/sandbox/session-peers.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import {
  parseSessionMetadata,
  type SessionMetadata,
} from '../../src/persistence/session-metadata.js';
import {
  runtimeCredentialProxyFacadeBaseUrl,
  runtimeProxyHandleGrantId,
  RUNTIME_PROXY_GRANT_KEY,
} from '../../src/runtime-credential-proxy.js';
import { markHistoryHydrated } from '../../src/control-plane/session/history-hydration.js';
import {
  RUNTIME_AUTHORIZATION_KEY,
  renewStoredRuntimeAuthorization,
} from '../../src/session/runtime-authorization-persistence.js';
import worker from '../../src/server.js';
import { SessionSyncAuthorization } from '../../src/session-sync-authorization.js';
import { RUNTIME_PROXY_ORIGIN_HEADER } from '../../src/runtime-credential-proxy-origin.js';
import { logger } from '../../src/logger.js';
import type { AgentSandboxProvider, Env } from '../../src/types.js';
import type { ProviderAdapter, StopResult } from '../../src/sandbox-control/provider.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import {
  CONTROL_PLANE_PROTOCOL_VERSION,
  type ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import {
  createFakeCredentialBroker,
  type FakeCredentialBroker,
  type FakeGitSigning,
  fakeOutboundContainerId,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
} from './helpers/fake-credentials.js';
import { FakeWrapper } from './helpers/fake-wrapper.js';
import { INTEGRATION_WAIT_TIMEOUT_MS, waitFor } from './wait-for.js';
import { encryptWithPublicKey } from '../../src/utils/encryption.js';
import {
  allocation as allocationTable,
  routes as routesTable,
} from '../../src/control-plane/sandbox/sqlite-schema.js';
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
import {
  failSql,
  installAwsEgressAdmission,
  restart,
  seedAllocation,
  setEnv,
} from './helpers/sandbox-control.js';
import { installFakeProvider, setTimers } from './helpers/sandbox-seams.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace }).SANDBOX_CONTROL;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_123';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BYOC = { organizationId: ORG_ID, credentialId: '22222222-2222-4222-8222-222222222222' };
const WORKER_URL = 'https://control.test';
const SECRET = env.NEXTAUTH_SECRET as string;
const FACADE_BASE = runtimeCredentialProxyFacadeBaseUrl(WORKER_URL);

type FakeProvider = {
  adapter: ProviderAdapter;
  launchEnvs: Record<string, string>[];
};

let sequence = 0;

function newSessionId(): string {
  sequence += 1;
  return `workspace_${crypto.randomUUID()}`;
}

function kiloSessionId(): string {
  // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

function messageId(): string {
  // `MessageIdSchema`: `msg_` + 12 lowercase hex + 14 base62.
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

function promptPayload(messageIdValue: string): ControlPlanePromptPayload {
  return {
    messageId: messageIdValue,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

function metadata(input: {
  sessionId: string;
  kiloSessionIdValue: string;
  sandboxId: string;
  kiloToken: string;
  provider?: AgentSandboxProvider;
  worktreeId?: string;
  encryptedSecrets?: Record<string, unknown>;
  repository?: SessionMetadata['repository'];
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: { kiloSessionId: input.kiloSessionIdValue, kilocodeToken: input.kiloToken },
    agent: { mode: 'code', model: 'test/model' },
    ...(input.encryptedSecrets === undefined
      ? {}
      : { profile: { encryptedSecrets: input.encryptedSecrets } }),
    repository: input.repository ?? {
      type: 'git',
      url: 'https://github.com/acme/widgets.git',
      platform: 'github',
    },
    workspace: {
      ...(input.worktreeId === undefined
        ? {}
        : { worktreeId: input.worktreeId, workspacePath: `/workspace/${input.worktreeId}` }),
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: input.provider ?? 'cloudflare-containers',
      ...(input.provider === 'aws-ec2'
        ? { sandboxProviderBinding: { kind: 'aws-ec2', source: { kind: 'byoc', ...BYOC } } }
        : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

/**
 * A runtime authorization whose seal and metadata token agree on one active id,
 * so `getRuntimeToken` returns the token without a renewal call.
 */
async function sealedRuntimeAuthorization(
  sessionId: string,
  delegationExpiry?: number
): Promise<{ seal: string; token: string; authorizationId: string; delegationExpiresAt: string }> {
  const now = Date.now();
  const delegationExpiresAt = new Date(delegationExpiry ?? now + 24 * 60 * 60_000).toISOString();
  const authorizationId = crypto.randomUUID();
  const seal = await sealRuntimeAuthorization(
    {
      version: 1,
      id: authorizationId,
      resourceKind: 'cloud-agent-next',
      resourceId: sessionId,
      userId: USER_ID,
      authorizationUserId: USER_ID,
      organizationId: ORG_ID,
      issuedAt: new Date(now).toISOString(),
      delegationExpiresAt,
      state: 'active',
      bindings: {
        userPepperDigest: 'null',
        authorizationPepperDigest: 'null',
        userMembershipId: 'membership_1',
        authorizationUserMembershipId: 'membership_1',
      },
      source: { admissionSource: 'user' },
    },
    SECRET
  );
  const token = jwt.sign(
    {
      runtimeAuthorization: { id: authorizationId },
      // The combined audience the test Worker's default issuer mode reuses.
      aud: ['kilo-api', 'kilo-gateway', 'session-ingest'],
      exp: Math.floor((now + 60 * 60_000) / 1000),
    },
    SECRET
  );
  return { seal, token, authorizationId, delegationExpiresAt };
}

function createProvider(): FakeProvider {
  const provider: FakeProvider = { adapter: null as unknown as ProviderAdapter, launchEnvs: [] };
  provider.adapter = {
    async ensureBillingAdmission() {},
    async create(intent) {
      return { providerRef: `mem_${intent.intentId}` };
    },
    async launch(_ref, { env: launchEnv }) {
      provider.launchEnvs.push({ ...launchEnv });
      return { startSource: 'image' as const };
    },
    async observe(ref) {
      return { status: 'active', ...(ref === null ? {} : { providerRef: ref }) };
    },
    async stop() {
      return 'terminal' as StopResult;
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

async function installSandbox(
  sandboxId: string,
  provider: FakeProvider,
  broker = createFakeCredentialBroker(),
  privateKey?: string
): Promise<DurableObjectStub<SandboxControlV2>> {
  const sandboxStub = sandboxes.getByName(sandboxId);
  await runInDurableObject(sandboxStub, async instance => {
    await instance.getAllocationState();
    installFakeSandboxEnv(instance, broker, {
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
      WORKER_URL,
      KILOCODE_BACKEND_BASE_URL: WORKER_URL,
      KILO_OPENROUTER_BASE: WORKER_URL,
      KILO_SESSION_INGEST_URL: WORKER_URL,
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
    });
    installFakeProvider(instance, provider.adapter);
  });
  return sandboxStub;
}

async function createSession(input: {
  sessionId: string;
  kiloId: string;
  sandboxId: string;
  kiloToken: string;
  seal?: string;
  provider?: AgentSandboxProvider;
  contained?: boolean;
  worktreeId?: string;
  encryptedSecrets?: Record<string, unknown>;
  billing?: Record<string, unknown>;
  repository?: SessionMetadata['repository'];
}): Promise<DurableObjectStub<SandboxSessionV2>> {
  const provider = input.provider ?? 'cloudflare-containers';
  const sessionStub = sessions.getByName(sessionDoName(USER_ID, input.sessionId));
  await runInDurableObject(sessionStub, instance => {
    instance.env.WORKER_URL = WORKER_URL;
  });
  await sessionStub.createSessionWithInitialAdmission({
    metadata: metadata({
      sessionId: input.sessionId,
      kiloSessionIdValue: input.kiloId,
      sandboxId: input.sandboxId,
      kiloToken: input.kiloToken,
      provider,
      worktreeId: input.worktreeId,
      encryptedSecrets: input.encryptedSecrets,
      repository: input.repository,
    }),
    message: promptPayload(messageId()),
    sandboxSelection: {
      provider,
      ...(input.billing ? { billing: input.billing } : {}),
      ...(provider === 'aws-ec2' ? { byoc: BYOC } : {}),
      ...(input.contained === undefined
        ? {}
        : {
            containment: {
              kilocode: input.contained,
              github: input.contained,
              worktreeScoped: true,
            },
          }),
    },
    ...(input.seal ? { runtimeAuthorizationSeal: input.seal } : {}),
  });
  return sessionStub;
}

function launchIdentity(provider: FakeProvider): { credential: string; allocationId: string } {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('SandboxControlV2 runtime credential proxy (R1)', () => {
  async function prepareProxy(
    worktreeId?: string,
    delegationExpiry?: number,
    supportsGitSigning = false
  ) {
    const creatorId = newSessionId();
    const sandboxId = await generateSandboxId(creatorId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const provider = createProvider();
    const sandbox = await installSandbox(sandboxId, provider);
    const create = async (sessionId: string) => {
      const { seal, token } = await sealedRuntimeAuthorization(sessionId, delegationExpiry);
      return createSession({
        sessionId,
        kiloId: kiloSessionId(),
        sandboxId,
        kiloToken: token,
        seal,
        worktreeId,
      });
    };
    const creator = await create(creatorId);
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const identity = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
    await wrapper.hello({
      wrapperId: 'wr_shared',
      allocationId: identity.allocationId,
      supportsGitSigning,
    });
    const first = await wrapper.next();
    if (first?.type !== 'session.prepare' || !first.credentials.proxy)
      throw new Error('missing creator proxy');
    wrapper.send({ type: 'session.ready', sessionId: creatorId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: creatorId })).view.state).toBe('ready')
    );
    expect((await wrapper.next())?.type).toBe('session.prompt');
    return {
      creator,
      creatorId,
      create,
      origin,
      sandbox,
      provider,
      wrapper,
      sharedHandle: first.credentials.proxy.handle,
      directory: first.spec.directory,
    };
  }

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
      expect(response.status).toBe(403);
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

  async function prepareSharedProxy() {
    const prepared = await prepareProxy(`worktree_${crypto.randomUUID()}`);
    const { create, wrapper, sharedHandle, directory } = prepared;
    const siblingId = newSessionId();
    const sibling = await create(siblingId);
    let second = await wrapper.next();
    if (second?.type === 'worktree.snapshot') {
      wrapper.send({
        type: 'worktree.result',
        requestId: second.requestId,
        ok: false,
        error: {
          code: 'snapshot_unavailable',
          message: 'Fixture has no workspace snapshot',
          retryable: false,
        },
      });
      second = await wrapper.next();
    }
    if (second?.type !== 'session.prepare' || !second.credentials.proxy)
      throw new Error(`missing sibling proxy: frame=${second?.type}`);
    expect(second.spec.directory).toBe(directory);
    // Two sibling modern sessions in one worktree share one adopted handle.
    expect(second.credentials.proxy.handle).toBe(sharedHandle);
    return {
      ...prepared,
      sibling,
      siblingId,
      siblingRoot: second.spec.kiloSessionId,
    };
  }

  async function revokeProxyAuthorization(session: DurableObjectStub<SandboxSessionV2>) {
    await runInDurableObject(session, async (_instance, state) => {
      const authorization =
        await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
      await state.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...authorization, state: 'revoked' });
    });
  }

  function requestProxyProfile(handle: string, origin: string) {
    return worker.fetch(
      new Request(`${WORKER_URL}/api/runtime-credential-proxy/backend/api/profile`, {
        headers: { authorization: `Bearer ${handle}`, [RUNTIME_PROXY_ORIGIN_HEADER]: origin },
      }),
      { ...env, WORKER_URL, KILOCODE_BACKEND_BASE_URL: 'https://upstream.test' } as Env,
      createExecutionContext()
    );
  }

  async function expectTerminalProxyDenial(response: Response) {
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('retry-after')).toBe(false);
    expect(await response.json()).toEqual({
      error: { code: 'runtime_authorization_denied', message: 'Runtime authorization denied' },
    });
  }

  it('returns 403 for revoked ready scope members without changing the allocation binding', async () => {
    const { creator, creatorId, sibling, siblingId, sandbox, sharedHandle, wrapper, origin } =
      await prepareSharedProxy();
    wrapper.send({ type: 'session.ready', sessionId: siblingId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: siblingId })).view.state).toBe('ready')
    );
    await revokeProxyAuthorization(creator);
    await revokeProxyAuthorization(sibling);
    const before = await sandbox.getAllocationState();
    expect(before).toMatchObject({
      kind: 'connected',
      allocationId: expect.any(String),
      providerRef: expect.any(String),
      wrapperId: expect.any(String),
      connectionId: expect.any(String),
    });
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
    try {
      await expectTerminalProxyDenial(await requestProxyProfile(sharedHandle, origin));
      expect(upstream).not.toHaveBeenCalled();
      await waitFor(async () =>
        expect((await sandbox.status({ sessionId: creatorId })).view.state).toBe('failed')
      );
      expect(await sandbox.getAllocationState()).toMatchObject({
        kind: before.kind,
        allocationId: before.allocationId,
        providerRef: before.providerRef,
        wrapperId: before.wrapperId,
      });
    } finally {
      wrapper.close();
    }
  });

  it.each(['shared issuer alone', 'standalone issuer'] as const)(
    'returns 403 for a revoked %s',
    async topology => {
      const worktreeId =
        topology === 'shared issuer alone' ? `worktree_${crypto.randomUUID()}` : undefined;
      const { creator, sharedHandle, wrapper, origin } = await prepareProxy(worktreeId);
      await revokeProxyAuthorization(creator);
      const scope = vi.spyOn(SandboxControlV2.prototype, 'resolveScopeHandle');
      const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
      try {
        await expectTerminalProxyDenial(await requestProxyProfile(sharedHandle, origin));
        expect(scope).toHaveBeenCalledTimes(worktreeId ? 1 : 0);
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        wrapper.close();
      }
    }
  );

  it.each(['last member', 'revoked sibling remains'] as const)(
    'returns 401 for a released shared issuer (%s)',
    async topology => {
      const fixture =
        topology === 'last member'
          ? await prepareProxy(`worktree_${crypto.randomUUID()}`)
          : await prepareSharedProxy();
      const { creator, creatorId, sharedHandle, wrapper, origin } = fixture;
      await revokeProxyAuthorization(creator);
      if ('sibling' in fixture) await revokeProxyAuthorization(fixture.sibling);
      const resolveScope = SandboxControlV2.prototype.resolveScopeHandle;
      const scope = vi
        .spyOn(SandboxControlV2.prototype, 'resolveScopeHandle')
        .mockImplementationOnce(async function (this: SandboxControlV2, input) {
          await this.release({ sessionId: creatorId });
          expect((await this.status({ sessionId: creatorId })).view.state).toBe('unknown');
          const result = await resolveScope.call(this, input);
          expect(result.type).toBe('denied');
          return result;
        });
      const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
      try {
        expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(401);
        expect(scope).toHaveBeenCalledOnce();
        expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(401);
        expect(upstream).not.toHaveBeenCalled();
      } finally {
        wrapper.close();
      }
    }
  );

  it('returns 401 for a standalone issuer released after fence admission', async () => {
    const { creator, creatorId, sharedHandle, wrapper, origin } = await prepareProxy();
    await revokeProxyAuthorization(creator);
    const readFence = SandboxControlV2.prototype.getRuntimeCredentialProxyFence;
    const fence = vi
      .spyOn(SandboxControlV2.prototype, 'getRuntimeCredentialProxyFence')
      .mockImplementationOnce(async function (this: SandboxControlV2, input) {
        const admitted = await readFence.call(this, input);
        expect(admitted).not.toBeNull();
        await this.release({ sessionId: creatorId });
        expect((await this.status({ sessionId: creatorId })).view.state).toBe('unknown');
        return admitted;
      });
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
    try {
      expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(401);
      expect(fence).toHaveBeenCalledOnce();
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      wrapper.close();
    }
  });

  it.each([
    ['status', 'faults'],
    ['status', 'stalls'],
    ['getAllocationState', 'faults'],
    ['getAllocationState', 'stalls'],
  ] as const)('returns a bounded 503 when the gate %s read %s', async (operation, failure) => {
    const { creator, sharedHandle, wrapper, origin } = await prepareProxy();
    await revokeProxyAuthorization(creator);
    // The bound is deliberately far above scheduling jitter so the injected read is reached before
    // it fires, while still being far below the test budget that a leaked timeout would exhaust.
    const resolutionTimeoutMs = 2_000;
    await runInDurableObject(creator, instance => {
      const timers = instance['sessionTimers']();
      instance['sessionTimers'] = () => ({ ...timers, scopeResolutionMs: resolutionTimeoutMs });
    });
    let releaseStall: (() => void) | undefined;
    const stalled = new Promise<void>(resolve => {
      releaseStall = resolve;
    });
    let settled = false;
    const delayOrFail = async () => {
      if (failure === 'stalls') await stalled;
      settled = true;
      if (failure === 'faults') throw new Error('gate read unavailable');
    };
    const readStatus = SandboxControlV2.prototype.status;
    const readAllocation = SandboxControlV2.prototype.getAllocationState;
    let readFinished: Promise<void> = Promise.resolve();
    const trackRead = <T>(next: () => Promise<T>): Promise<T> => {
      const result = delayOrFail().then(next);
      readFinished = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };
    const read =
      operation === 'status'
        ? vi.spyOn(SandboxControlV2.prototype, 'status').mockImplementationOnce(async function (
            this: SandboxControlV2,
            input
          ) {
            return trackRead(() => readStatus.call(this, input));
          })
        : vi
            .spyOn(SandboxControlV2.prototype, 'getAllocationState')
            .mockImplementationOnce(async function (this: SandboxControlV2) {
              return trackRead(() => readAllocation.call(this));
            });
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
    try {
      const response = await withTimeout(
        requestProxyProfile(sharedHandle, origin),
        10_000,
        'proxy request stayed pending'
      );
      expect(response.status).toBe(503);
      expect(settled).toBe(failure === 'faults');
      expect(read).toHaveBeenCalledOnce();
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      releaseStall?.();
      await readFinished;
      wrapper.close();
    }
  });

  it('returns 401 when the binding changes during sibling renewal', async () => {
    const { creator, siblingId, sharedHandle, wrapper, origin, sandbox } =
      await prepareSharedProxy();
    await revokeProxyAuthorization(creator);
    // The spy below runs inside this DO's own request, where its state is this object.
    const state = await runInDurableObject(sandbox, (_instance, doState) => doState);
    const resolveScope = SandboxControlV2.prototype.resolveScopeHandle;
    let bindingReplaced = false;
    vi.spyOn(SandboxControlV2.prototype, 'resolveScopeHandle').mockImplementationOnce(
      async function (this: SandboxControlV2, input) {
        const sessionPeerFor = this.sessionPeerFor;
        this.sessionPeerFor = (ownerId, sessionId) => {
          const peer = sessionPeerFor(ownerId, sessionId);
          if (peer === null || sessionId !== siblingId) return peer;
          return {
            ...peer,
            issueRuntimeProxyBackingToken: async payload => {
              const backing = await peer.issueRuntimeProxyBackingToken(payload);
              expect(backing).not.toBeNull();
              const allocation = await this.getAllocationState();
              seedAllocation(state, { ...allocation, wrapperId: 'replacement-wrapper' });
              bindingReplaced = true;
              return backing;
            },
          };
        };
        try {
          return await resolveScope.call(this, input);
        } finally {
          this.sessionPeerFor = sessionPeerFor;
        }
      }
    );
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response());
    try {
      const response = await requestProxyProfile(sharedHandle, origin);
      expect(bindingReplaced).toBe(true);
      expect(response.status).toBe(401);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      wrapper.close();
    }
  });

  it('returns 401 when the allocation enters stopping before scope lookup', async () => {
    const { creator, sharedHandle, wrapper, origin, sandbox } = await prepareSharedProxy();
    await revokeProxyAuthorization(creator);
    // The spy below runs inside this DO's own request, where its state is this object.
    const state = await runInDurableObject(sandbox, (_instance, doState) => doState);
    const resolveScope = SandboxControlV2.prototype.resolveScopeHandle;
    vi.spyOn(SandboxControlV2.prototype, 'resolveScopeHandle').mockImplementationOnce(
      async function (this: SandboxControlV2, input) {
        const allocation = await this.getAllocationState();
        seedAllocation(state, { ...allocation, kind: 'stopping' });
        return resolveScope.call(this, input);
      }
    );
    try {
      expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(401);
    } finally {
      wrapper.close();
    }
  });

  it.each(['shared', 'standalone'] as const)(
    'returns 401 when a %s handle expires during renewal',
    async topology => {
      const signedExpiry = Math.floor(Date.now() / 1000) * 1000 + 90 * 60_000;
      const worktreeId = topology === 'shared' ? `worktree_${crypto.randomUUID()}` : undefined;
      const { creator, sharedHandle, wrapper, origin } = await prepareProxy(
        worktreeId,
        signedExpiry + 999
      );
      await revokeProxyAuthorization(creator);
      const now = vi.spyOn(Date, 'now').mockReturnValue(signedExpiry - 1);
      const scope = vi.spyOn(SandboxControlV2.prototype, 'resolveScopeHandle');
      await runInDurableObject(creator, instance => {
        instance['getStoredRuntimeToken'] = async (_secret, _destination, beforeRenew) => {
          if (!beforeRenew || !(await beforeRenew())) throw new Error('expected admitted renewal');
          now.mockReturnValue(signedExpiry);
          throw new RuntimeAuthorizationRevokedError();
        };
      });
      try {
        expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(401);
        expect(scope).toHaveBeenCalledTimes(worktreeId ? 1 : 0);
      } finally {
        wrapper.close();
      }
    }
  );

  it('returns 503 when the allocation read at the denial gate faults', async () => {
    const { creator, sibling, sharedHandle, wrapper, origin } = await prepareSharedProxy();
    await revokeProxyAuthorization(creator);
    await revokeProxyAuthorization(sibling);
    const readAllocation = vi
      .spyOn(SandboxControlV2.prototype, 'getAllocationState')
      .mockRejectedValueOnce(new Error('allocation unavailable'));
    try {
      expect((await requestProxyProfile(sharedHandle, origin)).status).toBe(503);
      expect(readAllocation).toHaveBeenCalledOnce();
    } finally {
      wrapper.close();
    }
  });

  async function expectScopeSigningSecretFailure({ get }: { get: () => Promise<string> }) {
    const { creator, siblingId, sharedHandle, wrapper, origin } = await prepareSharedProxy();
    await runInDurableObject(creator, async (_instance, state) => {
      const authorization =
        await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
      await state.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...authorization, state: 'revoked' });
    });
    await expect(
      creator.resolveRuntimeCredentialProxyGrant(sharedHandle, origin, 'kilo-api')
    ).resolves.toMatchObject({ runtimeAuthorization: { resourceId: siblingId } });

    const readSecret = vi.fn(get);
    const resolveScope = SandboxControlV2.prototype.resolveScopeHandle;
    const scopeResolution = vi
      .spyOn(SandboxControlV2.prototype, 'resolveScopeHandle')
      .mockImplementation(async function (this: SandboxControlV2, input) {
        const restore = setEnv(this, { NEXTAUTH_SECRET: { get: readSecret } });
        try {
          return await resolveScope.call(this, input);
        } finally {
          restore();
        }
      });
    try {
      const response = await worker.fetch(
        new Request(`${WORKER_URL}/api/runtime-credential-proxy/backend/api/profile`, {
          headers: {
            authorization: `Bearer ${sharedHandle}`,
            [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
          },
        }),
        { ...env, WORKER_URL } as Env,
        createExecutionContext()
      );
      expect(scopeResolution).toHaveBeenCalledOnce();
      expect(readSecret).toHaveBeenCalledOnce();
      expect(response.status).toBe(503);
    } finally {
      scopeResolution.mockRestore();
      wrapper.close();
    }
  }

  it.each([
    {
      fault: 'rejected read',
      get: async () => {
        throw new Error('signing secret unavailable');
      },
    },
    { fault: 'empty key', get: async () => '' },
  ])(
    'returns 503 when scope verification cannot read the signing secret despite a serving sibling ($fault)',
    expectScopeSigningSecretFailure
  );

  it('keeps a shared modern sibling authorized after releasing the creator and denies its deleted handle', async () => {
    const {
      creator,
      sibling,
      siblingId,
      siblingRoot,
      sharedHandle,
      sandbox,
      provider,
      wrapper,
      origin,
    } = await prepareSharedProxy();
    expect(
      await creator.resolveRuntimeCredentialProxyGrant(sharedHandle, origin, 'kilo-api')
    ).not.toBeNull();
    expect(
      await sibling.resolveRuntimeCredentialProxyGrant(sharedHandle, origin, 'kilo-api')
    ).not.toBeNull();

    // A revoked local grant: a caller without a destination is denied locally
    // without asking the scope members, while an explicit destination still
    // reaches the surviving sibling.
    const saved = await runInDurableObject(creator, async (_instance, state) => {
      const authorization =
        await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
      await state.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...authorization, state: 'revoked' });
      return { authorization };
    });
    const scopeResolution = vi.spyOn(SandboxControlV2.prototype, 'resolveScopeHandle');
    try {
      expect(await creator.resolveRuntimeCredentialProxyGrant(sharedHandle, origin)).toBeNull();
      expect(scopeResolution).not.toHaveBeenCalled();
      const reclaimed = await creator.resolveRuntimeCredentialProxyGrant(
        sharedHandle,
        origin,
        'kilo-api'
      );
      expect(reclaimed).toMatchObject({ runtimeAuthorization: { resourceId: siblingId } });
      expect(scopeResolution).toHaveBeenCalledOnce();

      const backingLookup = vi.fn(async () => {
        throw new Error('sibling storage unavailable');
      });
      await runInDurableObject(sibling, instance => {
        const original = instance.issueRuntimeProxyBackingToken;
        vi.spyOn(
          Object.getPrototypeOf(instance),
          'issueRuntimeProxyBackingToken'
        ).mockImplementation(function (
          this: SandboxSessionV2,
          input: Parameters<SandboxSessionV2['issueRuntimeProxyBackingToken']>[0]
        ) {
          return input.kiloSessionId === siblingRoot ? backingLookup() : original.call(this, input);
        });
      });
      const response = await worker.fetch(
        new Request(`${WORKER_URL}/api/runtime-credential-proxy/backend/api/profile`, {
          headers: {
            authorization: `Bearer ${sharedHandle}`,
            [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
          },
        }),
        { ...env, WORKER_URL } as Env,
        createExecutionContext()
      );
      expect(response.status).toBe(503);
      expect(backingLookup).toHaveBeenCalledOnce();
    } finally {
      scopeResolution.mockRestore();
      await runInDurableObject(sibling, instance => {
        const lookup = instance.issueRuntimeProxyBackingToken;
        if (vi.isMockFunction(lookup)) lookup.mockRestore();
      });
      await runInDurableObject(creator, async (_instance, state) => {
        await state.storage.put(RUNTIME_AUTHORIZATION_KEY, saved.authorization);
      });
    }
    expect(
      await creator.resolveRuntimeCredentialProxyGrant(sharedHandle, origin, 'kilo-api')
    ).not.toBeNull();
    await creator.deleteSession();
    // The adopted handle survives the creator's deletion: the survivor serves it.
    const afterRelease = await creator.resolveRuntimeCredentialProxyGrant(
      sharedHandle,
      origin,
      'kilo-api'
    );
    expect(afterRelease).not.toBeNull();
    expect(afterRelease).toMatchObject({ runtimeAuthorization: { resourceId: siblingId } });
    const sync = new SessionSyncAuthorization(createExecutionContext(), env as Env);
    const { allocationId } = launchIdentity(provider);
    await expect(
      sync.authorizePresenceRunner({ handle: sharedHandle, originProof: origin })
    ).resolves.toMatchObject({
      userID: USER_ID,
      organizationID: ORG_ID,
      instanceID: `hosted-${allocationId}`,
    });
    expect(
      await sibling.resolveRuntimeCredentialProxyGrant(sharedHandle, origin, 'kilo-api')
    ).not.toBeNull();
    expect((await sandbox.getAllocationState()).kind).toBe('connected');
    expect(provider.launchEnvs).toHaveLength(1);
    wrapper.send({ type: 'session.failed', sessionId: siblingId, reason: 'agent_unavailable' });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: siblingId })).view.state).toBe('failed')
    );
    expect(await sibling.resolveRuntimeCredentialProxyGrant(sharedHandle, origin)).toBeNull();
    await waitFor(async () =>
      expect(await sibling.getSession()).toMatchObject({ messages: [{ state: 'failed' }] })
    );
    wrapper.close();
    await waitFor(async () =>
      expect((await sandbox.getAllocationState()).kind).toBe('disconnected')
    );
  });

  it('denies the shared handle once a member refuses its runtime Session Ingest parent, asking no other member', async () => {
    const { creator, siblingId, siblingRoot, sharedHandle, sandbox, wrapper, origin } =
      await prepareSharedProxy();
    wrapper.send({ type: 'session.ready', sessionId: siblingId });
    await waitFor(async () =>
      expect((await sandbox.status({ sessionId: siblingId })).view.state).toBe('ready')
    );
    // The creator (the first candidate: ready and the issuer) holds a runtime parent that UTS
    // refuses; the sibling holds an ordinary backing token that must never stand in.
    await runInDurableObject(creator, async (instance, state) => {
      Object.assign(instance.env, {
        ENVIRONMENT: 'development',
        STS: {
          mintTokens: async (request: { tokens: { audience: string; scope: string }[] }) => ({
            status: 'ok',
            tokens: request.tokens.map(entry => ({
              status: 'issued',
              audience: entry.audience,
              scope: entry.scope,
              token: 'sts-stand-in',
              jti: crypto.randomUUID(),
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            })),
          }),
        },
      });
      await recordSessionIngestRuntimeParent(state.storage, {
        parentId: crypto.randomUUID(),
        rootSessionId: `ses_${'a'.repeat(26)}`,
        orgId: null,
      });
    });
    const realFetch = globalThis.fetch;
    const mint = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input, init) =>
        new Request(input, init).url.endsWith('/internal/session-ingest/runtime-tokens')
          ? Response.json({ error: 'invalid_grant' }, { status: 400 })
          : realFetch(input, init)
      );
    let siblingAsked = 0;
    await runInDurableObject(creator, instance => {
      const original = instance.issueRuntimeProxyBackingToken;
      vi.spyOn(Object.getPrototypeOf(instance), 'issueRuntimeProxyBackingToken').mockImplementation(
        function (
          this: SandboxSessionV2,
          input: Parameters<SandboxSessionV2['issueRuntimeProxyBackingToken']>[0]
        ) {
          if (input.kiloSessionId === siblingRoot) siblingAsked += 1;
          return original.call(this, input);
        }
      );
    });
    try {
      expect(
        await sandbox.resolveScopeHandle({
          handle: sharedHandle,
          destination: 'session-ingest',
          originProof: origin,
        })
      ).toEqual({ type: 'denied' });
      expect(mint).toHaveBeenCalled();
      expect(siblingAsked).toBe(0);
    } finally {
      mint.mockRestore();
      await runInDurableObject(creator, instance => {
        const lookup = instance.issueRuntimeProxyBackingToken;
        if (vi.isMockFunction(lookup)) lookup.mockRestore();
      });
    }
  });

  it.each([true, false])(
    'contained=%s fences credential renewal and rejects a request racing allocation replacement',
    async contained => {
      const startedAt = Date.now();
      const sessionId = newSessionId();
      const kiloId = kiloSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      const origin = await fakeRuntimeProxyOrigin(sandboxId);
      const provider = createProvider();
      const broker = createFakeCredentialBroker();
      const sandboxStub = await installSandbox(sandboxId, provider, broker);
      const fence = vi.spyOn(SandboxControlV2.prototype, 'getRuntimeCredentialProxyFence');
      const { seal, token, delegationExpiresAt } = await sealedRuntimeAuthorization(sessionId);
      const sessionStub = await createSession({
        sessionId,
        kiloId,
        sandboxId,
        kiloToken: token,
        seal,
        contained,
      });
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const identity = launchIdentity(provider);
      const wrapper = await FakeWrapper.connect({ sandboxId, credential: identity.credential });
      await wrapper.hello({ wrapperId: 'wr_1', allocationId: identity.allocationId });
      const frame = await wrapper.next();
      if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
      const handle = frame.credentials?.proxy?.handle;
      expect(handle).toEqual(expect.any(String));
      if (!handle) throw new Error('missing runtime proxy handle');
      expect(JSON.stringify(frame).includes(token)).toBe(false);
      expect(frame.spec.runtimeIsolation).toBeUndefined();
      expect(
        await sandboxStub.resolveCredential({
          credential: frame.spec.kilo?.token ?? '',
          outboundContainerId: fakeOutboundContainerId(sandboxId),
          url: `${WORKER_URL}/api/profile`,
          method: 'GET',
        })
      ).toBeNull();
      await runInDurableObject(sessionStub, async instance => {
        expect(await instance.ctx.storage.get(RUNTIME_PROXY_GRANT_KEY)).toMatchObject({
          mode: 'contained',
        });
      });
      wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () =>
        expect((await sandboxStub.status({ sessionId })).view.state).toBe('ready')
      );
      await waitFor(async () =>
        expect(await sessionStub.getSession()).toMatchObject({ messages: [{ state: 'accepted' }] })
      );

      let membershipPresent = true;
      let membershipReads = 0;
      let membershipGate: Promise<void> | undefined;
      await runInDurableObject(sessionStub, instance => {
        // Keep the real persisted renewal and binding policy; only the database reads are
        // fake. The issuer mints one token per destination here.
        instance['getStoredRuntimeToken'] = async (secret, destination, beforeRenew) =>
          renewStoredRuntimeAuthorization({
            beforeRenew,
            destination,
            metadata: await instance.getMetadata(),
            getAuthorization: () => instance.ctx.storage.get(RUNTIME_AUTHORIZATION_KEY),
            putAuthorization: authorization =>
              instance.ctx.storage.put(RUNTIME_AUTHORIZATION_KEY, authorization),
            getMetadata: () => instance.getMetadata(),
            putMetadata: async updated => {
              await instance.ctx.storage.put('session_metadata', updated);
              Object.assign(instance, { metadata: updated });
            },
            renew: authorization =>
              renewRuntimeAuthorization({
                authorization,
                secret,
                audienceMode: 'per-destination',
                connectionString: 'fake',
                now: new Date(Date.now()),
                adapters: {
                  getPrincipal: async ({ userId }) => ({
                    id: userId,
                    apiTokenPepper: null,
                    blockedAt: null,
                    blockedReason: null,
                    isBot: false,
                  }),
                  getMembership: async () => {
                    membershipReads += 1;
                    await membershipGate;
                    return membershipPresent
                      ? { id: 'membership_1', role: 'member', organizationDeletedAt: null }
                      : null;
                  },
                },
              }),
          });
      });
      vi.spyOn(Date, 'now').mockReturnValue(startedAt + 61 * 60_000);
      expect(() => jwt.verify(token, SECRET)).toThrow(/expired/);
      const destinations: string[] = [];
      const upstream = 'https://upstream.test';
      const paths = [
        '/api/openrouter/chat/completions',
        '/api/profile',
        `/api/session/${kiloId}/ingest`,
      ];
      const methods = ['POST', 'GET', 'POST'];
      const audienceOf: Record<string, string> = {
        '/chat/completions': 'kilo-gateway',
        '/api/profile': 'kilo-api',
        [`/api/session/${kiloId}/ingest`]: 'session-ingest',
      };
      vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const request = input instanceof Request ? input : new Request(input);
        const url = new URL(request.url);
        expect(url.origin).toBe(upstream);
        expect(['/chat/completions', ...paths.slice(1)]).toContain(url.pathname);
        const bearer = request.headers.get('authorization')?.slice('Bearer '.length) ?? '';
        const claims = jwt.verify(bearer, SECRET) as jwt.JwtPayload;
        expect(bearer === token).toBe(false);
        expect(claims.runtimeAuthorization.resourceId).toBe(sessionId);
        expect(claims.aud).toBe(audienceOf[url.pathname]);
        expect(claims.organizationId).toBe(ORG_ID);
        expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
        expect(request.headers.get('x-kilocode-organizationid')).toBe(ORG_ID);
        expect(request.headers.has(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(false);
        destinations.push(url.pathname);
        return new Response('authorized');
      });
      const sessionIngestFetch = vi.fn(
        async (_request: Request) => new Response('Not found', { status: 404 })
      );
      const requestEnv = {
        ...env,
        WORKER_URL,
        KILOCODE_BACKEND_BASE_URL: upstream,
        KILO_OPENROUTER_BASE: upstream,
        KILO_SESSION_INGEST_URL: upstream,
        INTERNAL_API_SECRET_PROD: { get: async () => 'integration-test-secret' },
        SESSION_INGEST: { fetch: sessionIngestFetch },
      } as Env;
      const request = (currentHandle: string, path: string, method: string) =>
        worker.fetch(
          new Request(`${WORKER_URL}${path}`, {
            method,
            headers: {
              authorization: `Bearer ${currentHandle}`,
              [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
            },
          }),
          requestEnv,
          createExecutionContext()
        );
      const forward = async (currentHandle: string, expectedFenceReads: number[]) => {
        for (const [index, path] of paths.entries()) {
          const before = fence.mock.calls.length;
          const response = await worker.fetch(
            new Request(`${WORKER_URL}${path}`, {
              method: methods[index],
              headers: {
                authorization: `Bearer ${currentHandle}`,
                [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
              },
            }),
            requestEnv,
            createExecutionContext()
          );
          expect(response.status).toBe(200);
          expect(await response.text()).toBe('authorized');
          expect(fence.mock.calls.length - before).toBe(expectedFenceReads[index]);
        }
      };
      await forward(handle, [2, 1, 1]);

      vi.mocked(Date.now).mockReturnValue(startedAt + 122 * 60_000);
      const renewal = Promise.withResolvers<void>();
      membershipGate = renewal.promise;
      const previousMembershipReads = membershipReads;
      const previousFenceReads = fence.mock.calls.length;
      const racing = request(handle, '/api/profile', 'GET');
      try {
        await waitFor(() => expect(membershipReads).toBeGreaterThan(previousMembershipReads));
        expect(fence.mock.calls.length - previousFenceReads).toBe(1);
        await sessionStub.stop();
        wrapper.heartbeat(false);
        await waitFor(async () =>
          expect((await sandboxStub.getAllocationState()).kind).toBe('stopped')
        );
        await sessionStub.send(promptPayload(messageId()));
        await waitFor(() => expect(provider.launchEnvs).toHaveLength(2));
        await waitFor(async () => {
          const allocation = await sandboxStub.getAllocationState();
          expect(allocation.kind).toBe('starting');
          expect(allocation.allocationId).not.toBe(identity.allocationId);
        });
        const grant = await runInDurableObject(sessionStub, (_instance, state) =>
          state.storage.get(RUNTIME_PROXY_GRANT_KEY)
        );
        expect(grant).toMatchObject({ grantId: runtimeProxyHandleGrantId(handle) });
      } finally {
        membershipGate = undefined;
        renewal.resolve();
      }
      expect((await racing).status).toBe(401);
      expect(destinations).toHaveLength(3);
      expect(fence.mock.calls.length - previousFenceReads).toBe(2);

      const nextEnv = provider.launchEnvs[1];
      const replacement = await FakeWrapper.connect({
        sandboxId,
        credential: nextEnv.SANDBOX_CONTROL_CREDENTIAL,
      });
      await replacement.hello({
        wrapperId: 'wr_2',
        allocationId: nextEnv.CONTROL_PLANE_ALLOCATION_ID,
      });
      const nextFrame = await replacement.next();
      if (nextFrame?.type !== 'session.prepare') throw new Error('expected replacement prepare');
      const nextHandle = nextFrame.credentials?.proxy?.handle ?? '';
      expect(nextHandle === handle).toBe(false);
      expect(await sessionStub.resolveRuntimeCredentialProxyGrant(handle, origin)).toBeNull();
      expect((await request(handle, paths[0], 'POST')).status).toBe(401);
      await forward(nextHandle, [1, 1, 1]);
      expect(destinations).toHaveLength(6);
      const siblingKiloSessionId = kiloSessionId();
      const siblingDenied = await worker.fetch(
        new Request(`${WORKER_URL}/api/session/${siblingKiloSessionId}/ingest`, {
          method: 'POST',
          headers: { authorization: `Bearer ${nextHandle}`, [RUNTIME_PROXY_ORIGIN_HEADER]: origin },
        }),
        requestEnv,
        createExecutionContext()
      );
      expect(siblingDenied.status).toBe(404);
      expect(sessionIngestFetch).toHaveBeenCalledOnce();
      const scopedRequest = sessionIngestFetch.mock.calls[0]?.[0];
      expect(scopedRequest && new URL(scopedRequest.url).pathname).toBe(
        `/internal/cloud-agent/v1/session/${siblingKiloSessionId}/ingest`
      );
      expect(scopedRequest?.headers.get('X-Kilo-Root-Session')).toBe(kiloId);
      expect(destinations).toHaveLength(6);
      await runInDurableObject(sessionStub, async instance => {
        const authorization = await instance.ctx.storage.get<{ delegationExpiresAt: string }>(
          RUNTIME_AUTHORIZATION_KEY
        );
        expect(authorization?.delegationExpiresAt).toBe(delegationExpiresAt);
      });
      vi.mocked(Date.now).mockReturnValue(startedAt + 25 * 60 * 60_000);
      const expired = await worker.fetch(
        new Request(`${WORKER_URL}/api/profile`, {
          headers: { authorization: `Bearer ${nextHandle}`, [RUNTIME_PROXY_ORIGIN_HEADER]: origin },
        }),
        requestEnv,
        createExecutionContext()
      );
      expect(expired.status).toBe(404);
      expect(
        (await request(nextHandle, '/api/runtime-credential-proxy/backend/api/profile', 'GET'))
          .status
      ).toBe(401);
      expect(destinations).toHaveLength(6);

      membershipPresent = false;
      vi.mocked(Date.now).mockReturnValue(startedAt + 183 * 60_000);
      const savedAuthorization = await runInDurableObject(sessionStub, (_instance, state) =>
        state.storage.get(RUNTIME_AUTHORIZATION_KEY)
      );
      const readsBeforeFault = fence.mock.calls.length;
      const readAllocation = vi
        .spyOn(SandboxControlV2.prototype, 'getAllocationState')
        .mockRejectedValueOnce(new Error('allocation unavailable'));
      const fault = await request(nextHandle, paths[0], 'POST');
      expect(fault.status).toBe(503);
      expect(fence.mock.calls.length - readsBeforeFault).toBe(1);
      expect(readAllocation).toHaveBeenCalledOnce();
      expect(destinations).toHaveLength(6);
      await runInDurableObject(sessionStub, (_instance, state) =>
        state.storage.put(RUNTIME_AUTHORIZATION_KEY, savedAuthorization)
      );

      const expectDenied = async (response: Response) => {
        expect(response.status).toBe(403);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.has('retry-after')).toBe(false);
        expect(await response.json()).toEqual({
          error: { code: 'runtime_authorization_denied', message: 'Runtime authorization denied' },
        });
      };
      await expectDenied(await request(nextHandle, paths[0], 'POST'));
      expect(destinations).toHaveLength(6);
      await runInDurableObject(sessionStub, async instance => {
        expect(await instance.ctx.storage.get(RUNTIME_AUTHORIZATION_KEY)).toMatchObject({
          state: 'revoked',
        });
      });
      const explicitPath = '/api/runtime-credential-proxy/backend/api/profile';
      await expectDenied(await request(nextHandle, explicitPath, 'GET'));
      const currentFence = await sandboxStub.getRuntimeCredentialProxyFence({
        ownerId: USER_ID,
        sessionId,
        kiloSessionId: kiloId,
        directory: nextFrame.spec.directory,
        handle: nextHandle,
        originProof: origin,
      });
      if (!currentFence) throw new Error('expected live runtime proxy fence');
      await expect(sessionStub.issueRuntimeCredentialProxyGrant(currentFence)).resolves.toEqual({
        type: 'denied',
        reason: 'revoked',
      });
      await runInDurableObject(sessionStub, async (_instance, state) => {
        const authorization =
          await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
        await state.storage.put(RUNTIME_AUTHORIZATION_KEY, {
          ...authorization,
          state: 'active',
          delegationExpiresAt: new Date(Date.now() - 1).toISOString(),
        });
      });
      await expect(sessionStub.issueRuntimeCredentialProxyGrant(currentFence)).resolves.toEqual({
        type: 'denied',
        reason: 'expired',
      });
      await expect(
        sessionStub.resolveRuntimeCredentialProxyGrant(nextHandle, origin, 'kilo-api')
      ).resolves.toEqual({ type: 'denied', reason: 'expired' });
      await expectDenied(await request(nextHandle, explicitPath, 'GET'));
      expect(destinations).toHaveLength(6);
    }
  );

  it('rejects retired Vercel admission before storing or queuing the session', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    const result = await stub.createSessionWithInitialAdmission({
      metadata: metadata({
        sessionId,
        kiloSessionIdValue: kiloSessionId(),
        sandboxId,
        kiloToken: 'legacy-token',
        provider: 'vercel',
      }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'vercel', byoc: BYOC },
    });
    expect(result).toMatchObject({ success: false, code: 'BAD_REQUEST' });
    expect(await stub.getSession()).toEqual({ type: 'session-not-found' });
  });

  it('resolves a fresh token with one fence read and rejects it if the allocation is replaced first', async () => {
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
      provider: 'cloudflare-containers',
    });

    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    expect(await wrapper.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
      type: 'welcome',
      protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
    });

    const frame = await wrapper.next();
    expect(frame?.type).toBe('session.prepare');
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const handle = frame.credentials?.proxy?.handle;
    expect(typeof handle).toBe('string');
    expect((handle ?? '').length).toBeGreaterThan(0);
    expect(frame.credentials?.proxy?.targets.backendBaseUrl).toBe(FACADE_BASE);
    const fence = vi.spyOn(SandboxControlV2.prototype, 'getRuntimeCredentialProxyFence');
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(handle ?? '', origin, 'kilo-api')
    ).not.toBeNull();
    expect(fence).toHaveBeenCalledOnce();

    // A caller without a destination is a permanent denial (401) after the one
    // fence read that admits the handle, not a retryable failure.
    fence.mockClear();
    await expect(
      sessionStub.resolveRuntimeCredentialProxyGrant(handle ?? '', origin)
    ).resolves.toBeNull();
    expect(fence).toHaveBeenCalledOnce();

    let tokenRead = false;
    const releaseToken = Promise.withResolvers<void>();
    await runInDurableObject(sessionStub, instance => {
      const original = instance['getStoredRuntimeToken'].bind(instance);
      instance['getStoredRuntimeToken'] = async (secret, beforeRenew) => {
        const current = await original(secret, beforeRenew);
        tokenRead = true;
        await releaseToken.promise;
        return current;
      };
    });
    fence.mockClear();
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('authorized'));
    const racing = worker.fetch(
      new Request(`${WORKER_URL}/api/profile`, {
        headers: {
          authorization: `Bearer ${handle}`,
          [RUNTIME_PROXY_ORIGIN_HEADER]: origin,
        },
      }),
      { ...env, WORKER_URL } as Env,
      createExecutionContext()
    );
    try {
      await waitFor(() => expect(tokenRead).toBe(true));
      const { providerRef } = await sandboxStub.getAllocationState();
      if (providerRef === null) throw new Error('missing allocation provider reference');
      expect(
        await sandboxStub.requestBillingStop({
          allocationRef: providerRef,
          billingFailure: {
            code: 'INSUFFICIENT_CREDITS',
            payer: { type: 'user', id: USER_ID },
            retryable: true,
            remainingMicrodollars: 0,
            minimumRequiredMicrodollars: 5_000_000,
          },
        })
      ).toBe(true);
      await waitFor(async () => {
        const replacement = await sandboxStub.getAllocationState();
        expect(replacement.kind).toBe('starting');
        expect(replacement.allocationId).not.toBe(allocationId);
      });
      expect(
        await runInDurableObject(sessionStub, (_instance, state) =>
          state.storage.get(RUNTIME_PROXY_GRANT_KEY)
        )
      ).toMatchObject({ grantId: runtimeProxyHandleGrantId(handle ?? '') });
    } finally {
      releaseToken.resolve();
    }
    expect((await racing).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    expect(fence).toHaveBeenCalledOnce();
  });

  it('forwards request bodies for body-bearing methods and omits them for GET', async () => {
    const { sharedHandle: handle, origin } = await prepareProxy();
    const upstream = 'https://upstream.test';
    const upstreamFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const request = input instanceof Request ? input : new Request(input);
      return new Response(`${request.method}:${await request.text()}`);
    });
    const forward = (path: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${handle}`);
      headers.set(RUNTIME_PROXY_ORIGIN_HEADER, origin);
      return worker.fetch(
        new Request(`${WORKER_URL}${path}`, { ...init, headers }),
        { ...env, WORKER_URL, KILO_OPENROUTER_BASE: upstream } as Env,
        createExecutionContext()
      );
    };

    const post = await forward('/api/openrouter/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"input":"forwarded"}',
    });
    expect(post.status).toBe(200);
    expect(await post.text()).toBe('POST:{"input":"forwarded"}');

    const get = await forward('/api/openrouter/models', { method: 'GET' });
    expect(get.status).toBe(200);
    expect(await get.text()).toBe('GET:');
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
  });

  it('serves a runtime proxy handle only through its own sandbox egress', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    const otherSandboxId = await generateSandboxId(newSessionId());
    const otherOrigin = await fakeRuntimeProxyOrigin(otherSandboxId);
    const provider = createProvider();
    const sandboxStub = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const sessionStub = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      contained: true,
      // The Worker pins the paying organization for Containers.
      billing: {
        sandboxId,
        subject: { type: 'org', id: ORG_ID },
        actor: { type: 'user', id: USER_ID },
      },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    const handle = frame.credentials?.proxy?.handle ?? '';
    expect(handle.length).toBeGreaterThan(0);

    // A copied handle used from outside, or through another sandbox's egress, is denied.
    expect(await sessionStub.resolveRuntimeCredentialProxyGrant(handle)).toBeNull();
    expect(await sessionStub.resolveRuntimeCredentialProxyGrant(handle, otherOrigin)).toBeNull();
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(handle, origin, 'kilo-api')
    ).not.toBeNull();

    const sync = new SessionSyncAuthorization(createExecutionContext(), env as Env);
    const upload = { handle, sessionID: frame.spec.kiloSessionId };
    const runner = { handle, originProof: origin };
    expect(await sync.authorizePresenceRunner(runner)).toMatchObject({
      userID: USER_ID,
      organizationID: ORG_ID,
      instanceID: `hosted-${allocationId}`,
    });
    expect(await sync.authorizePresenceRunner({ handle })).toBeNull();
    expect(await sync.authorizeUpload(upload)).toBeNull();
    expect(await sync.authorizeUpload({ ...upload, originProof: otherOrigin })).toBeNull();
    // A joined duplicate header is not one proof, so it counts as absent and fails closed.
    expect(
      await sync.authorizeUpload({ ...upload, originProof: `${otherOrigin}, ${origin}` })
    ).toBeNull();
    expect(await sync.authorizeUpload({ ...upload, originProof: origin })).toEqual({
      userID: USER_ID,
      organizationID: ORG_ID,
      expiresAt: expect.any(Number),
    });

    // Only a listed sandbox owner or paying organization needs the proof.
    const enforceFor = (ids: string) =>
      runInDurableObject(sandboxStub, instance => {
        setEnv(instance, { RUNTIME_PROXY_ORIGIN_ENFORCE_IDS: ids });
      });
    try {
      for (const ids of ['', 'user_other']) {
        await enforceFor(ids);
        expect(
          await sessionStub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api')
        ).not.toBeNull();
        expect(await sync.authorizeUpload(upload)).toMatchObject({ userID: USER_ID });
        expect(await sync.authorizePresenceRunner(runner)).toMatchObject({ userID: USER_ID });
        expect(
          await sync.authorizePresenceRunner({ ...runner, originProof: otherOrigin })
        ).toBeNull();
      }
      for (const ids of [`user_other,${USER_ID}`, ORG_ID]) {
        await enforceFor(ids);
        expect(await sessionStub.resolveRuntimeCredentialProxyGrant(handle)).toBeNull();
        expect(await sync.authorizeUpload(upload)).toBeNull();
      }
    } finally {
      // The Durable Object shares the test Worker's env object.
      await enforceFor('*');
    }

    // An allocation that started before origin proofs stays exempt until it stops.
    await runInDurableObject(sandboxStub, (_instance, state) => {
      state.storage.kv.delete('runtime_proxy_origin_allocation');
    });
    expect(
      await sessionStub.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api')
    ).not.toBeNull();
    expect(await sync.authorizeUpload(upload)).toMatchObject({ userID: USER_ID });
    expect(await sync.authorizePresenceRunner(runner)).toBeNull();
  });

  it('serves an AWS BYOC runtime handle without proof under wildcard enforcement', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandbox = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const session = await createSession({
      sessionId,
      kiloId: kiloSessionId(),
      sandboxId,
      kiloToken: token,
      seal,
      provider: 'aws-ec2',
      contained: true,
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_1', allocationId });
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare' || !frame.credentials?.proxy?.handle)
      throw new Error('Expected session.prepare with a runtime proxy handle');

    await runInDurableObject(sandbox, (instance, state) => {
      expect(instance['env'].RUNTIME_PROXY_ORIGIN_ENFORCE_IDS).toBe('*');
      expect(state.storage.kv.get('runtime_proxy_origin_allocation')).toBe(allocationId);
    });
    const handle = frame.credentials.proxy.handle;
    await expect(
      session.resolveRuntimeCredentialProxyGrant(handle, undefined, 'kilo-api')
    ).resolves.toMatchObject({
      runtimeAuthorization: { userId: USER_ID, resourceId: sessionId },
    });
    const sync = new SessionSyncAuthorization(createExecutionContext(), env as Env);
    const origin = await fakeRuntimeProxyOrigin(sandboxId);
    expect(await sync.authorizePresenceRunner({ handle, originProof: origin })).toBeNull();
    await expect(
      sync.authorizeUpload({ handle, sessionID: frame.spec.kiloSessionId })
    ).resolves.toMatchObject({
      userID: USER_ID,
      organizationID: ORG_ID,
    });
  });

  it('delivers a private scoped MCP grant separately from model aliases and never in launch env or persisted route specs', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    const sandbox = await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const mcpGrant = {
      url: 'https://mcp.kiloapps.io/mcp',
      token: 'private-scoped-mcp-fixture',
      expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
    };
    const sessionStub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    await runInDurableObject(sandbox, instance => {
      const peerFor = instance.sessionPeerFor.bind(instance);
      instance.sessionPeerFor = (ownerId, id) => {
        const peer = peerFor(ownerId, id);
        if (!peer) return null;
        return {
          onRoute: update => peer.onRoute(update),
          onEvents: notification => peer.onEvents(notification),
          onOutcome: outcome => peer.onOutcome(outcome),
          issueRuntimeCredentialProxyGrant: fence => peer.issueRuntimeCredentialProxyGrant(fence),
        };
      };
      instance.cloudAgentMcpGrantFor = async () => mcpGrant;
    });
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
    await wrapper.hello({ wrapperId: 'wr_scoped', allocationId });
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    expect(frame.credentials.cloudAgentMcp).toEqual(mcpGrant);
    expect(frame.credentials.proxy?.handle).toEqual(expect.any(String));
    expect(frame.credentials.kilo.token).not.toBe(mcpGrant.token);
    expect(JSON.stringify(frame.spec)).not.toContain(mcpGrant.token);
    expect(JSON.stringify(provider.launchEnvs)).not.toContain(mcpGrant.token);
    await runInDurableObject(sandbox, (_instance, state) => {
      const db = drizzle(state.storage);
      expect(JSON.stringify(db.select().from(routesTable).all())).not.toContain(mcpGrant.token);
    });
    expect(JSON.stringify(await sessionStub.getMetadata())).not.toContain(mcpGrant.token);
    wrapper.close();
    await waitFor(async () =>
      expect((await sandbox.getAllocationState()).kind).toBe('disconnected')
    );
    mcpGrant.token = 'recovered-scoped-mcp-fixture';
    mcpGrant.expiresAt += 24 * 3600;
    const reconnected = await FakeWrapper.connect({ sandboxId, credential });
    await reconnected.hello({ wrapperId: 'wr_scoped', allocationId });
    const recovered = await reconnected.next();
    if (recovered?.type !== 'session.prepare')
      throw new Error('expected reconnected session.prepare');
    expect(recovered.credentials.cloudAgentMcp).toEqual(mcpGrant);
    expect(JSON.stringify(recovered.spec)).not.toContain(mcpGrant.token);
  });

  it.each(['rejection', 'timeout'] as const)(
    'prepares without optional MCP credentials after issuance %s and retries on reconnect',
    async failure => {
      const sessionId = newSessionId();
      const sandboxId = await generateSandboxId(sessionId);
      const origin = await fakeRuntimeProxyOrigin(sandboxId);
      const provider = createProvider();
      const sandbox = await installSandbox(sandboxId, provider);
      const { seal, token } = await sealedRuntimeAuthorization(sessionId);
      const mcpGrant = {
        url: 'https://mcp.kiloapps.io/mcp',
        token: 'recovered-optional-prepare-mcp-grant',
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
      };
      let failIssuance = true;
      const issueMcpGrant = vi.fn(async () => {
        if (!failIssuance) return mcpGrant;
        if (failure === 'rejection') throw new Error(`MCP failure containing ${mcpGrant.token}`);
        return new Promise<typeof mcpGrant>(() => {});
      });
      const fields = vi.spyOn(logger, 'withFields').mockReturnValue(logger);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      let mintCalls = 0;
      await runInDurableObject(sandbox, instance => {
        const peerFor = instance.sessionPeerFor.bind(instance);
        instance.sessionPeerFor = (ownerId, id) => {
          const peer = peerFor(ownerId, id);
          if (!peer) return null;
          return {
            onRoute: update => peer.onRoute(update),
            onEvents: notification => peer.onEvents(notification),
            onOutcome: outcome => peer.onOutcome(outcome),
            issueRuntimeCredentialProxyGrant: async fence => {
              mintCalls += 1;
              // The optional MCP bound must not also bound the mandatory handle mint.
              if (mintCalls >= 2) await new Promise(resolve => setTimeout(resolve, 150));
              return peer.issueRuntimeCredentialProxyGrant(fence);
            },
          };
        };
        instance.cloudAgentMcpGrantFor = issueMcpGrant;
        setTimers(instance, { mcpGrantIssueMs: 100 });
      });
      const session = await createSession({
        sessionId,
        kiloId: kiloSessionId(),
        sandboxId,
        kiloToken: token,
        seal,
      });
      await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
      const { credential, allocationId } = launchIdentity(provider);
      const wrapper = await FakeWrapper.connect({ sandboxId, credential });
      await wrapper.hello({ wrapperId: 'wr_optional_mcp', allocationId });
      const frame = await wrapper.next(INTEGRATION_WAIT_TIMEOUT_MS);
      if (frame?.type !== 'session.prepare' || frame.credentials === undefined)
        throw new Error('expected session.prepare credentials');
      expect(frame.credentials.cloudAgentMcp).toBeUndefined();
      expect(frame.credentials.kilo.token).toEqual(expect.any(String));
      expect(
        await session.resolveRuntimeCredentialProxyGrant(
          frame.credentials.proxy?.handle ?? '',
          origin,
          'kilo-api'
        )
      ).not.toBeNull();
      expect(await sandbox.status({ sessionId })).toMatchObject({ view: { state: 'preparing' } });
      expect(issueMcpGrant).toHaveBeenCalledTimes(1);
      expect(fields).toHaveBeenCalledWith({ sandboxId, sessionId, workspaceSessionId: sessionId });
      expect(warn).toHaveBeenCalledWith(
        'Optional Cloud Agent MCP grant unavailable; continuing without it'
      );
      expect(JSON.stringify([fields.mock.calls, warn.mock.calls])).not.toContain(mcpGrant.token);

      wrapper.close();
      await waitFor(async () =>
        expect((await sandbox.getAllocationState()).kind).toBe('disconnected')
      );
      failIssuance = false;
      const reconnected = await FakeWrapper.connect({ sandboxId, credential });
      await reconnected.hello({ wrapperId: 'wr_optional_mcp', allocationId });
      const recovered = await reconnected.next(INTEGRATION_WAIT_TIMEOUT_MS);
      if (recovered?.type !== 'session.prepare' || recovered.credentials === undefined)
        throw new Error('expected recovered session.prepare credentials');
      expect(recovered.credentials.cloudAgentMcp).toEqual(mcpGrant);
      expect(issueMcpGrant).toHaveBeenCalledTimes(2);
    }
  );

  it.each(['before request', 'during token resolution'] as const)(
    'authorizes the model facade while disconnected %s and completes after same-wrapper reconnect',
    async disconnectAt => {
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
      const frame = await wrapper.next();
      if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
      const handle = frame.credentials?.proxy?.handle ?? '';
      wrapper.send({ type: 'session.ready', sessionId });
      await waitFor(async () => {
        expect((await sandboxStub.status({ sessionId })).view.state).toBe('ready');
      });
      const prompt = await wrapper.next();
      if (prompt?.type !== 'session.prompt') throw new Error('expected session.prompt');
      const initialMessageId = prompt.payload.messageId;
      await waitFor(async () =>
        expect(await sessionStub.getSession()).toMatchObject({
          messages: [{ messageId: initialMessageId, state: 'accepted' }],
        })
      );

      const upstream = 'https://upstream.test';
      const upstreamFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
        const request = input instanceof Request ? input : new Request(input);
        expect(request.url).toBe(`${upstream}/chat/completions`);
        expect(request.method).toBe('POST');
        expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
        expect(request.headers.get('x-kilocode-organizationid')).toBe(ORG_ID);
        expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
        return new Response('authorized');
      });
      const forward = () =>
        worker.fetch(
          new Request(`${WORKER_URL}/api/openrouter/chat/completions`, {
            method: 'POST',
            headers: { authorization: `Bearer ${handle}`, [RUNTIME_PROXY_ORIGIN_HEADER]: origin },
          }),
          { ...env, WORKER_URL, KILO_OPENROUTER_BASE: upstream } as Env,
          createExecutionContext()
        );
      const tokenGate = Promise.withResolvers<void>();
      let resolvingToken = false;
      if (disconnectAt === 'during token resolution') {
        await runInDurableObject(sessionStub, instance => {
          const original = instance['getStoredRuntimeToken'].bind(instance);
          instance['getStoredRuntimeToken'] = async (secret, beforeRenew) => {
            resolvingToken = true;
            await tokenGate.promise;
            return original(secret, beforeRenew);
          };
        });
      }
      const pendingResponse = disconnectAt === 'during token resolution' ? forward() : null;
      if (pendingResponse) await waitFor(() => expect(resolvingToken).toBe(true));

      wrapper.close();
      await waitFor(async () => {
        expect((await sandboxStub.getAllocationState()).kind).toBe('disconnected');
      });
      tokenGate.resolve();
      const response = await (pendingResponse ?? forward());
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('authorized');
      expect(upstreamFetch).toHaveBeenCalledTimes(1);
      const reconnected = await FakeWrapper.connect({ sandboxId, credential });
      expect(await reconnected.hello({ wrapperId: 'wr_1', allocationId })).toEqual({
        type: 'welcome',
        protocolVersion: CONTROL_PLANE_PROTOCOL_VERSION,
      });

      expect(
        await sessionStub.resolveRuntimeCredentialProxyGrant(handle, origin, 'kilo-api')
      ).not.toBeNull();
      await runInDurableObject(sessionStub, async instance => {
        const grant = await instance.ctx.storage.get<{ grantId: string }>(RUNTIME_PROXY_GRANT_KEY);
        expect(grant?.grantId).toBe(runtimeProxyHandleGrantId(handle));
      });
      expect(await sessionStub.getSession()).toMatchObject({
        messages: [{ messageId: initialMessageId, state: 'accepted' }],
      });
      expect(await reconnected.next(100)).toBeNull();
      expect(reconnected.receivedFrames()).toBe(1);
      expect(provider.launchEnvs).toHaveLength(1);
      reconnected.send({
        type: 'session.outcome',
        sessionId,
        status: 'completed',
        lastMessageId: initialMessageId,
      });
      await waitFor(async () =>
        expect(await sessionStub.getSession()).toMatchObject({
          messages: [{ messageId: initialMessageId, state: 'completed' }],
        })
      );
    }
  );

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

describe('wrapper history pages', () => {
  async function setupHistory() {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createProvider();
    await installSandbox(sandboxId, provider);
    const { seal, token } = await sealedRuntimeAuthorization(sessionId);
    const sessionStub = await createSession({
      sessionId,
      kiloId,
      sandboxId,
      kiloToken: token,
      seal,
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const { credential, allocationId } = launchIdentity(provider);
    const wrapper = await FakeWrapper.connect({ sandboxId, credential });
    await wrapper.hello({ wrapperId: 'wr_history', allocationId });
    const frame = await wrapper.next();
    if (frame?.type !== 'session.prepare') throw new Error('expected session.prepare');
    await runInDurableObject(sessionStub, (_instance, state) => {
      markHistoryHydrated(state.storage);
    });
    async function readPage(input: {
      sessionId?: string;
      kiloSessionId?: string;
      cursor?: string;
    }) {
      const requestId = crypto.randomUUID();
      wrapper.send({
        type: 'history.page',
        requestId,
        sessionId: input.sessionId ?? sessionId,
        kiloSessionId: input.kiloSessionId ?? kiloId,
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      });
      for (;;) {
        const result = await wrapper.next(5_000);
        if (result === null) throw new Error('expected history.result');
        if (result.type === 'history.result' && result.requestId === requestId) return result;
      }
    }
    return { sessionId, kiloId, sessionStub, readPage };
  }

  it('serves a cold page, then every page of seeded native history', async () => {
    const { sessionId, kiloId, sessionStub, readPage } = await setupHistory();
    expect(await readPage({})).toMatchObject({
      ok: true,
      page: { kind: 'success', info: { id: kiloId }, messages: [], nextCursor: null },
    });

    const source = {
      version: 'v2',
      session: {
        id: kiloId,
        location: { directory: `/workspace/${sessionId}` },
        time: { created: 1, updated: 2 },
      },
    };
    const ids = Array.from({ length: 101 }, () => messageId());
    await sessionStub.onEvents({
      events: [
        { type: 'conversation.source', properties: { sessionID: kiloId, source } },
        ...ids.map((id, index) => ({
          type: 'conversation.message.updated',
          properties: {
            sessionID: kiloId,
            source,
            message: { id, type: 'user', time: { created: index + 1 }, text: `prompt ${index}` },
          },
        })),
      ],
    });

    const read: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await readPage({ cursor });
      if (!result.ok) throw new Error(result.error.code);
      const page = result.page as {
        source: { version: string };
        messages: Array<{ message: { id: string } }>;
        nextCursor: string | null;
      };
      expect(page.source.version).toBe('v2');
      read.push(...page.messages.map(item => item.message.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(read.toSorted()).toEqual(ids.toSorted());
  });

  it('rejects sessions this sandbox does not host and cursors of another session', async () => {
    const { readPage } = await setupHistory();
    const other = await setupHistory();
    expect(await readPage({ sessionId: newSessionId() })).toMatchObject({
      ok: false,
      error: { code: 'not_found', retryable: false },
    });
    expect(await readPage({ kiloSessionId: kiloSessionId() })).toMatchObject({
      ok: false,
      error: { code: 'not_found', retryable: false },
    });
    // The other sandbox's route is not hosted here, even with its own identity.
    expect(
      await readPage({ sessionId: other.sessionId, kiloSessionId: other.kiloId })
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await readPage({ cursor: 'not-a-cursor' })).toMatchObject({
      ok: false,
      error: { code: 'unavailable' },
    });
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

type Receipt = Record<string, unknown>;

function receipts(spy: { mock: { calls: unknown[][] } }): Receipt[] {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('"event":"authority_receipt"'))
    .map(line => JSON.parse(line) as Receipt);
}

/**
 * The receipts the fence RPC writes: each test asserts the receipt and that the RPC's result or
 * rejection is unchanged.
 */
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
