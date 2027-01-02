import { SELF, env, reset } from 'cloudflare:test';
import { sealRuntimeAuthorization } from '@kilocode/worker-utils/runtime-authorization';
import jwt from 'jsonwebtoken';
import { afterEach, describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';
import {
  buildFacadeSessionMetadata,
  clearFacadeRoots,
  facadeStubFor,
  installFacadeBackendResponder,
  seedFacadeRoots,
} from './helpers/kilo-facade-fixture.js';

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;

const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

const USER_ID = 'user_command_balance';
const ORG_ID = '11111111-2222-4333-8444-555555555555';
const SECRET = env.NEXTAUTH_SECRET as string;

const userId = USER_ID;
const kiloSessionId = `ses_${'c0mmandba1ancegate'.padEnd(26, '0')}`;
const cloudAgentSessionId = 'workspace_20000000-0000-4000-8000-000000000001';

/**
 * The public prompt and command routes resolve the payer scope before they read
 * any balance. This harness binds no database, so the scope cannot be read and
 * both routes answer the same retryable refusal. Routing, authorization, the
 * Durable Objects and the durable queue stay real, and the outbound backend
 * proves the gate stopped before any balance read.
 */
function metadata(input: { sandboxId: string; kiloToken: string }) {
  return buildFacadeSessionMetadata({
    sessionId: cloudAgentSessionId,
    userId: USER_ID,
    orgId: ORG_ID,
    createdOnPlatform: 'desktop',
    kiloSessionId,
    kiloToken: input.kiloToken,
    branchName: 'kilo/native-command',
    sandboxId: input.sandboxId,
  });
}

/** A live runtime authorization for the session, so admission is not blocked. */
async function sealedAuthorization(): Promise<{ seal: string; token: string }> {
  const now = Date.now();
  const authorizationId = crypto.randomUUID();
  const seal = await sealRuntimeAuthorization(
    {
      version: 1,
      id: authorizationId,
      resourceKind: 'cloud-agent-next',
      resourceId: cloudAgentSessionId,
      userId: USER_ID,
      authorizationUserId: USER_ID,
      organizationId: ORG_ID,
      issuedAt: new Date(now).toISOString(),
      delegationExpiresAt: new Date(now + 24 * 60 * 60_000).toISOString(),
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
    { runtimeAuthorization: { id: authorizationId }, exp: Math.floor(now / 1000) + 3600 },
    SECRET
  );
  return { seal, token };
}

/** A registered hosted session with a live runtime authorization and no compute. */
async function registerColdSession(): Promise<DurableObjectStub<SandboxSessionV2>> {
  const authorization = await sealedAuthorization();
  const stub = sessions.getByName(sessionDoName(USER_ID, cloudAgentSessionId));
  const created = await stub.registerSessionFromMetadata({
    metadata: metadata({
      sandboxId: await generateSandboxId(cloudAgentSessionId),
      kiloToken: authorization.token,
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
    runtimeAuthorizationSeal: authorization.seal,
  });
  if (created.success !== true) {
    throw new Error(`session registration failed: ${JSON.stringify(created)}`);
  }
  return stub;
}

function seedFacadeRoot(): Promise<void> {
  return seedFacadeRoots(USER_ID, [
    { kiloSessionId, cloudAgentSessionId, title: 'command balance' },
  ]);
}

function facadeSessionUrl(suffix: string): string {
  return `http://worker.test/kilo-test/kilo/session/${kiloSessionId}${suffix}?userId=${userId}`;
}

function postFacadeMutation(suffix: string, body: unknown, headers = {}) {
  return SELF.fetch(facadeSessionUrl(suffix), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

afterEach(async () => {
  await clearFacadeRoots(USER_ID).catch(() => undefined);
  await reset();
});

describe('hosted facade command balance gate', { timeout: 30_000 }, () => {
  it('refuses a prompt and a command turn when the payer scope is unavailable', async () => {
    const stub = await registerColdSession();
    await seedFacadeRoot();
    const backend = await installFacadeBackendResponder(facadeStubFor(USER_ID));
    try {
      const prompt = await postFacadeMutation('/prompt_async', {
        parts: [{ type: 'text', text: 'hello' }],
      });
      expect(prompt.status).toBe(503);
      await expect(prompt.json()).resolves.toMatchObject({
        error: 'KILO_BALANCE_VALIDATION_FAILED',
      });

      const messageId = 'msg_command_balance_scope_unavailable';
      const command = await postFacadeMutation('/command', {
        messageID: messageId,
        command: 'compact',
      });
      expect(command.status).toBe(503);
      await expect(command.json()).resolves.toMatchObject({
        error: 'KILO_BALANCE_VALIDATION_FAILED',
      });
      await expect(stub.getMessageResult(messageId)).resolves.toEqual({
        type: 'message-not-found',
      });
      // The gate stops a mutation whose payer scope cannot be read, so the
      // backend sees no balance read for either route.
      const issued = await backend.requests();
      expect(issued.filter(path => path.endsWith('/balance'))).toHaveLength(0);
    } finally {
      await backend.release();
    }
  });

  it('answers a request that carries the bypass header with its documented refusal', async () => {
    await seedFacadeRoot();
    const response = await postFacadeMutation(
      '/command',
      { command: 'compact' },
      { 'x-skip-balance-check': '1' }
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'KILO_BALANCE_BYPASS_UNSUPPORTED',
    });
  });
});
