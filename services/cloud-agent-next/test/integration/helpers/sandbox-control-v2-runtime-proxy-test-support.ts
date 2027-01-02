import { env, runInDurableObject } from 'cloudflare:test';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import jwt from 'jsonwebtoken';
import { expect } from 'vitest';
import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import {
  parseSessionMetadata,
  type SessionMetadata,
} from '../../../src/persistence/session-metadata.js';
import { runtimeCredentialProxyFacadeBaseUrl } from '../../../src/runtime-credential-proxy.js';
import { RUNTIME_AUTHORIZATION_KEY } from '../../../src/session/runtime-authorization-persistence.js';
import type { AgentSandboxProvider } from '../../../src/types.js';
import type { ProviderAdapter } from '../../../src/sandbox-control/provider.js';
import { generateSandboxId } from '../../../src/sandbox-id.js';
import { sessionDoName } from '../../../src/session-identity.js';
import { type ControlPlanePromptPayload } from '../../../src/shared/control-plane-protocol.js';
import {
  createFakeCredentialBroker,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
  fakeRuntimeProxyOrigin,
  installFakeSandboxEnv,
} from './fake-credentials.js';
import { FakeWrapper } from './fake-wrapper.js';
import { installFakeProvider } from './sandbox-seams.js';
import { waitFor } from '../wait-for.js';

type SandboxControlNamespace = DurableObjectNamespace<SandboxControlV2>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
export const sandboxes = (env as unknown as { SANDBOX_CONTROL: SandboxControlNamespace })
  .SANDBOX_CONTROL;
export const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

export const USER_ID = 'user_123';
export const ORG_ID = '11111111-1111-4111-8111-111111111111';
export const BYOC = {
  organizationId: ORG_ID,
  credentialId: '22222222-2222-4222-8222-222222222222',
};
export const WORKER_URL = 'https://control.test';
export const SECRET = (() => {
  if (typeof env.NEXTAUTH_SECRET !== 'string') {
    throw new Error('Expected string NEXTAUTH_SECRET test binding');
  }
  return env.NEXTAUTH_SECRET;
})();
export const FACADE_BASE = runtimeCredentialProxyFacadeBaseUrl(WORKER_URL);

export type FakeProvider = {
  adapter: ProviderAdapter;
  launchEnvs: Record<string, string>[];
};

let sequence = 0;

export function newSessionId(): string {
  sequence += 1;
  return `workspace_${crypto.randomUUID()}`;
}

export function kiloSessionId(): string {
  // `containedKiloSessionIdSchema` requires exactly 26 alphanumerics.
  return `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
}

export function messageId(): string {
  // `MessageIdSchema`: `msg_` + 12 lowercase hex + 14 base62.
  const hex = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  const suffix = crypto.randomUUID().replaceAll('-', '').slice(0, 14);
  return `msg_${hex}${suffix}`;
}

export function promptPayload(messageIdValue: string): ControlPlanePromptPayload {
  return {
    messageId: messageIdValue,
    turn: { type: 'prompt', prompt: 'hello' },
    agent: { mode: 'code', model: 'test/model' },
  };
}

export function metadata(input: {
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
export async function sealedRuntimeAuthorization(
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

export function createProvider(): FakeProvider {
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
      return 'terminal';
    },
    async ensureLeaseAtLeast() {},
    async logs() {
      return '';
    },
  };
  return provider;
}

export async function installSandbox(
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

export async function createSession(input: {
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

export function launchIdentity(provider: FakeProvider): {
  credential: string;
  allocationId: string;
} {
  const launchEnv = provider.launchEnvs[0];
  if (!launchEnv) throw new Error('provider.launch was not called');
  const credential = launchEnv.SANDBOX_CONTROL_CREDENTIAL;
  const allocationId = launchEnv.CONTROL_PLANE_ALLOCATION_ID;
  if (!credential || !allocationId) throw new Error('launch environment is missing identity');
  return { credential, allocationId };
}

export async function prepareProxy(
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

export async function revokeProxyAuthorization(session: DurableObjectStub<SandboxSessionV2>) {
  await runInDurableObject(session, async (_instance, state) => {
    const authorization =
      await state.storage.get<Record<string, unknown>>(RUNTIME_AUTHORIZATION_KEY);
    await state.storage.put(RUNTIME_AUTHORIZATION_KEY, { ...authorization, state: 'revoked' });
  });
}
