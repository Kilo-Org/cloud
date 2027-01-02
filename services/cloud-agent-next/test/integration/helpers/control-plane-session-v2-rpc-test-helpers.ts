import { env, reset, runInDurableObject } from 'cloudflare:test';

import { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  sealRuntimeAuthorization,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization';
import type { EgressMode } from '@kilocode/worker-utils/egress-allowlist';

import { afterEach, vi } from 'vitest';

import type { SandboxControlV2 } from '../../../src/control-plane/sandbox/sandbox-do.js';

import { routes as sandboxRoutes } from '../../../src/control-plane/sandbox/sqlite-schema.js';
import type {
  ControlPlaneSessionRegistration,
  SandboxSessionV2,
} from '../../../src/control-plane/session/session-do.js';

import { generateSandboxId } from '../../../src/sandbox-id.js';

import {
  parseSessionMetadata,
  type SessionMetadata,
} from '../../../src/persistence/session-metadata.js';

import type { ControlPlanePromptPayload } from '../../../src/shared/control-plane-protocol.js';
import type { PublishCloudAgentSessionStatusParams } from '@kilocode/session-ingest-contracts';
import { FakeSandboxPeer } from './fake-sandbox-peer.js';

export function registerRpcCleanup(): void {
  afterEach(async () => {
    vi.restoreAllMocks();
    await reset();
  });
}

export type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_123';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BYOC = { organizationId: ORG_ID, credentialId: '22222222-2222-4222-8222-222222222222' };
let sequence = 0;

function b64url(value: string): string {
  return btoa(value).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** A Kilo token that decodes to `runtimeAuthorization` (modern authorization). */
function runtimeAuthorizedKiloToken(exp?: number, authorizationId = 'ra_1'): string {
  const header = b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }));
  // The combined audience the test Worker's default issuer mode reuses.
  const aud = ['kilo-api', 'kilo-gateway', 'session-ingest'];
  const payload = b64url(
    JSON.stringify({ runtimeAuthorization: { id: authorizationId }, aud, exp })
  );
  return `${header}.${payload}.sig`;
}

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

function authorizationFor(sessionId: string, id = crypto.randomUUID()): RuntimeAuthorization {
  const now = Date.now();
  return {
    version: 1,
    id,
    resourceKind: 'cloud-agent-next',
    resourceId: sessionId,
    userId: USER_ID,
    authorizationUserId: USER_ID,
    organizationId: ORG_ID,
    issuedAt: new Date(now).toISOString(),
    delegationExpiresAt: new Date(now + 60 * 60_000).toISOString(),
    state: 'active',
    bindings: { userPepperDigest: 'null', authorizationPepperDigest: 'null' },
    source: { admissionSource: 'user' },
  };
}

function sealFor(sessionId: string, secret: string, id?: string): Promise<string> {
  return sealRuntimeAuthorization(authorizationFor(sessionId, id), secret);
}

function metadata(input: {
  sessionId: string;
  kiloSessionId: string;
  sandboxId: string;
  sandboxProvider?: 'cloudflare' | 'aws-ec2' | 'cloudflare-containers';
  kiloToken?: string;
  repository?: Record<string, string>;
  worktreeId?: string;
  workspacePath?: string;
  egressMode?: EgressMode;
  egressAllowlist?: string[];
  egressAudit?: boolean;
}) {
  return parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: input.sessionId,
      userId: USER_ID,
      orgId: ORG_ID,
      createdOnPlatform: 'cloud-agent-web',
    },
    auth: {
      kiloSessionId: input.kiloSessionId,
      kilocodeToken: input.kiloToken ?? runtimeAuthorizedKiloToken(),
    },
    agent: { mode: 'code', model: 'test/model' },
    repository: input.repository ?? {
      type: 'github',
      repo: 'acme/widgets',
      upstreamBranch: 'main',
    },
    workspace: {
      branchName: 'kilo/test-branch',
      sandboxId: input.sandboxId,
      sandboxProvider: input.sandboxProvider ?? 'cloudflare-containers',
      ...(input.sandboxProvider === 'aws-ec2'
        ? { sandboxProviderBinding: { kind: 'aws-ec2', source: { kind: 'byoc', ...BYOC } } }
        : {}),
      ...(input.egressMode === undefined ? {} : { egressMode: input.egressMode }),
      ...(input.egressAllowlist === undefined ? {} : { egressAllowlist: input.egressAllowlist }),
      ...(input.egressAudit === undefined ? {} : { egressAudit: input.egressAudit }),
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function promptPayload(messageId: string, prompt = 'hello'): ControlPlanePromptPayload {
  return {
    messageId,
    turn: { type: 'prompt', prompt },
    agent: { mode: 'code', model: 'test/model' },
  };
}

async function readSandboxRouteRow(
  sandboxStub: DurableObjectStub<SandboxControlV2>,
  sessionId: string
): Promise<{ spec: Record<string, unknown>; state: string }> {
  return runInDurableObject(sandboxStub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const rows = await db.select().from(sandboxRoutes);
    const row = rows.find(candidate => candidate.session_id === sessionId);
    if (!row) throw new Error(`No sandbox route for ${sessionId}`);
    return { spec: JSON.parse(row.spec) as Record<string, unknown>, state: row.state };
  });
}

async function readRegistration(stub: DurableObjectStub<SandboxSessionV2>): Promise<
  | {
      sandboxId: string;
      spec: Record<string, unknown>;
      sandboxSelection?: {
        provider: string;
        allocationName?: string;
        egressMode?: EgressMode;
        egressAllowlist?: string[];
        egressAudit?: boolean;
      };
    }
  | undefined
> {
  return runInDurableObject(stub, (_instance, state) => state.storage.get('control_plane_session'));
}

async function readStoredRegistration(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<ControlPlaneSessionRegistration | undefined> {
  return runInDurableObject(stub, (_instance, state) =>
    state.storage.get<ControlPlaneSessionRegistration>('control_plane_session')
  );
}

const GENERATED_TITLE_AI_CALLS_KEY = 'test:generated-title:ai-calls';
const GENERATED_TITLE_PERSISTS_KEY = 'test:generated-title:persists';
const LIST_STATUS_PUBLISHES_KEY = 'test:list-status:publishes';
const HARNESS_RECORDS_KEY = 'test:runtime-harness:records';

type GeneratedTitleAiInput = {
  messages?: unknown;
  max_tokens?: number;
  temperature?: number;
};

type GeneratedTitleAiCall = { model: string; input: GeneratedTitleAiInput };

type GeneratedTitlePersist = {
  sessionId: string;
  kiloUserId: string;
  cloudAgentSessionId: string;
  title: string;
};

async function installGeneratedTitleFakes(
  stub: DurableObjectStub<SandboxSessionV2>,
  options: { aiRejects?: boolean; ingestRejects?: boolean } = {}
): Promise<void> {
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put(GENERATED_TITLE_AI_CALLS_KEY, []);
    await state.storage.put(GENERATED_TITLE_PERSISTS_KEY, []);
    await state.storage.put(LIST_STATUS_PUBLISHES_KEY, []);
    const AI = {
      async run(model: string, input: GeneratedTitleAiInput) {
        const calls =
          (await state.storage.get<GeneratedTitleAiCall[]>(GENERATED_TITLE_AI_CALLS_KEY)) ?? [];
        calls.push({ model, input });
        await state.storage.put(GENERATED_TITLE_AI_CALLS_KEY, calls);
        if (options.aiRejects === true) throw new Error('inference rejected');
        return { response: 'Generated title' };
      },
    };
    const SESSION_INGEST = {
      async publishCloudAgentSessionStatus(update: PublishCloudAgentSessionStatusParams) {
        const updates =
          (await state.storage.get<PublishCloudAgentSessionStatusParams[]>(
            LIST_STATUS_PUBLISHES_KEY
          )) ?? [];
        await state.storage.put(LIST_STATUS_PUBLISHES_KEY, [...updates, update]);
      },
      async canGenerateTitleForCloudAgent() {
        return true;
      },
      async setGeneratedTitleForCloudAgent(params: GeneratedTitlePersist) {
        const persists =
          (await state.storage.get<GeneratedTitlePersist[]>(GENERATED_TITLE_PERSISTS_KEY)) ?? [];
        persists.push(params);
        await state.storage.put(GENERATED_TITLE_PERSISTS_KEY, persists);
        if (options.ingestRejects === true) throw new Error('persistence rejected');
        return { applied: true };
      },
    };
    Object.assign(instance.env, { AI, SESSION_INGEST });
  });
}

async function readGeneratedTitleAiCalls(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<GeneratedTitleAiCall[]> {
  return runInDurableObject(
    stub,
    async (_instance, state) =>
      (await state.storage.get<GeneratedTitleAiCall[]>(GENERATED_TITLE_AI_CALLS_KEY)) ?? []
  );
}

async function readGeneratedTitlePersists(
  stub: DurableObjectStub<SandboxSessionV2>
): Promise<GeneratedTitlePersist[]> {
  return runInDurableObject(
    stub,
    async (_instance, state) =>
      (await state.storage.get<GeneratedTitlePersist[]>(GENERATED_TITLE_PERSISTS_KEY)) ?? []
  );
}

type GeneratedTitleSession = {
  peer: FakeSandboxPeer;
  stub: DurableObjectStub<SandboxSessionV2>;
  sessionId: string;
  kiloId: string;
  sessionMetadata: SessionMetadata;
  sandboxSelection: { provider: 'cloudflare-containers' };
};

async function setupGeneratedTitleSession(
  options: { aiRejects?: boolean; ingestRejects?: boolean } = {}
): Promise<GeneratedTitleSession> {
  const sessionId = newSessionId();
  const kiloId = kiloSessionId();
  const sandboxId = await generateSandboxId(sessionId);
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  await installGeneratedTitleFakes(stub, options);
  return {
    peer,
    stub,
    sessionId,
    kiloId,
    sessionMetadata: metadata({ sessionId, kiloSessionId: kiloId, sandboxId }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  };
}

export {
  BYOC,
  GENERATED_TITLE_AI_CALLS_KEY,
  GENERATED_TITLE_PERSISTS_KEY,
  HARNESS_RECORDS_KEY,
  LIST_STATUS_PUBLISHES_KEY,
  ORG_ID,
  USER_ID,
  authorizationFor,
  b64url,
  installGeneratedTitleFakes,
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
  runtimeAuthorizedKiloToken,
  sealFor,
  sessions,
  setupGeneratedTitleSession,
};
