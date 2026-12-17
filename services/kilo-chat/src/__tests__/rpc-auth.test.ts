import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import {
  STS_ISSUERS,
  STS_KILO_CHAT_MESSAGES_POST_AS_USER,
  STS_KILO_CHAT_SANDBOX_DESTROY,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KiloChatService } from '../index';

const WEBHOOK = 'cloudflare-webhook-agent-ingest';
const KILOCLAW = 'kiloclaw';
const POST = STS_KILO_CHAT_MESSAGES_POST_AS_USER;
const DESTROY = STS_KILO_CHAT_SANDBOX_DESTROY;
const REFUSED = 'KiloChat RPC caller refused';
const UNAVAILABLE = 'KiloChat RPC authentication unavailable';
const BOT_STATUS = { online: true, at: 1700000000000 };

let signer: TestSigner;
let ctx: ExecutionContext;
let sandboxId: string;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  ctx = createExecutionContext();
  sandboxId = `rpc-auth-${crypto.randomUUID()}`;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === `${STS_ISSUERS.production}/.well-known/jwks.json`) {
      return Response.json(signer.jwks);
    }
    if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`) {
      return new Response(null, { status: 503 });
    }
    throw new Error(`Unexpected outbound fetch: ${url}`);
  });
});

afterEach(async () => {
  try {
    await waitOnExecutionContext(ctx);
  } finally {
    vi.unstubAllGlobals();
  }
});

function service(mode: string | undefined, environment: StsEnvironment = 'production') {
  return new KiloChatService(ctx, {
    ...env,
    KILO_CHAT_RPC_AUTH_MODE: mode,
    // Wrangler's generated binding only describes production, not the local issuer fixture.
    STS_ENVIRONMENT: environment,
  } as Env);
}

function token(
  workload: string,
  contract: typeof POST | typeof DESTROY,
  environment: StsEnvironment = 'production',
  overrides: Record<string, unknown> = {}
) {
  return signToken(signer, {
    ...serviceClaims({ workload, ...contract, issuer: STS_ISSUERS[environment], environment }),
    ...overrides,
  });
}

function post(worker: KiloChatService, ...auth: [auth?: unknown]) {
  // The real handler rejects an empty message immediately, without touching ownership services.
  return worker.postMessageAsUser(
    { userId: 'rpc-test-user', sandboxId, message: '', source: 'webhook' },
    ...auth
  );
}

async function seedBotStatus() {
  const status = env.SANDBOX_STATUS_DO.get(env.SANDBOX_STATUS_DO.idFromName(sandboxId));
  await status.putBotStatus(BOT_STATUS);
  return status;
}

describe('KiloChat RPC authentication', () => {
  it('exposes no ungated helper methods on the KiloChatService prototype', () => {
    expect(Object.getOwnPropertyNames(KiloChatService.prototype).sort()).toEqual([
      'constructor',
      'destroySandboxData',
      'fetch',
      'postMessageAsUser',
    ]);
  });
  it.each(['expand', 'enforce'])(
    'admits only the right caller and scope per method in %s',
    async mode => {
      const worker = service(mode);
      const webhook = await token(WEBHOOK, POST);
      const kiloclaw = await token(KILOCLAW, DESTROY);
      const status = await seedBotStatus();

      await expect(post(worker, webhook)).resolves.toMatchObject({
        ok: false,
        code: 'invalid_request',
      });
      await expect(post(worker, kiloclaw)).resolves.toEqual({
        ok: false,
        code: 'forbidden',
        error: REFUSED,
      });
      await expect(worker.destroySandboxData(sandboxId, webhook)).rejects.toThrow(REFUSED);
      expect(await status.getBotStatus()).toMatchObject(BOT_STATUS);

      await expect(worker.destroySandboxData(sandboxId, kiloclaw)).resolves.toEqual({
        ok: true,
        conversationsDeleted: 0,
        failedConversations: [],
      });
      expect(await status.getBotStatus()).toBeNull();
    }
  );

  it.each([undefined, 'expand'])('admits omitted auth with mode %s', async mode => {
    const worker = service(mode);
    const status = await seedBotStatus();

    await expect(post(worker)).resolves.toMatchObject({ ok: false, code: 'invalid_request' });
    await expect(worker.destroySandboxData(sandboxId)).resolves.toMatchObject({ ok: true });
    expect(await status.getBotStatus()).toBeNull();
  });

  it('refuses omitted auth in enforce mode', async () => {
    const worker = service('enforce');
    const status = await seedBotStatus();

    await expect(post(worker)).resolves.toEqual({ ok: false, code: 'forbidden', error: REFUSED });
    await expect(worker.destroySandboxData(sandboxId)).rejects.toThrow(REFUSED);
    expect(await status.getBotStatus()).toMatchObject(BOT_STATUS);
  });

  it.each(['expand', 'enforce'])('never falls back from rejected credentials in %s', async mode => {
    const worker = service(mode);
    const status = await seedBotStatus();
    const wrongSigner = await testSigner(signer.kid);
    const badSignature = await signToken(
      wrongSigner,
      serviceClaims({ workload: WEBHOOK, ...POST, issuer: STS_ISSUERS.production })
    );
    const invalidPosts = [
      null,
      '',
      'not-a-token',
      badSignature,
      await token(WEBHOOK, DESTROY),
      await token(KILOCLAW, POST),
      await token(WEBHOOK, POST, 'production', { req: KILOCLAW }),
    ];
    for (const auth of invalidPosts) {
      await expect(post(worker, auth)).resolves.toEqual({
        ok: false,
        code: 'forbidden',
        error: REFUSED,
      });
    }
    const invalidDestroys = [
      null,
      '',
      'not-a-token',
      await token(KILOCLAW, POST),
      await token(WEBHOOK, DESTROY),
      await token(KILOCLAW, DESTROY, 'production', { req: WEBHOOK }),
    ];
    for (const auth of invalidDestroys) {
      await expect(worker.destroySandboxData(sandboxId, auth)).rejects.toThrow(REFUSED);
    }
    expect(await status.getBotStatus()).toMatchObject(BOT_STATUS);
  });

  it.each(['', 'unexpected'])('fails closed with mode %j', async mode => {
    const worker = service(mode);
    const status = await seedBotStatus();

    await expect(post(worker)).resolves.toEqual({
      ok: false,
      code: 'internal',
      error: UNAVAILABLE,
    });
    await expect(worker.destroySandboxData(sandboxId)).rejects.toThrow(UNAVAILABLE);
    expect(await status.getBotStatus()).toMatchObject(BOT_STATUS);
  });

  it('reports unavailable when the issuer returns a 503 instead of a key set', async () => {
    const worker = service('expand', 'development');
    const status = await seedBotStatus();

    await expect(post(worker, await token(WEBHOOK, POST, 'development'))).resolves.toEqual({
      ok: false,
      code: 'internal',
      error: UNAVAILABLE,
    });
    await expect(
      worker.destroySandboxData(sandboxId, await token(KILOCLAW, DESTROY, 'development'))
    ).rejects.toThrow(UNAVAILABLE);
    expect(await status.getBotStatus()).toMatchObject(BOT_STATUS);
  });
});
