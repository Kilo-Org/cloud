import {
  STS_ISSUERS,
  STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL,
  STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
} from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import type { AutomationRuntimeAdmission } from '@kilocode/uts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  WorkerEntrypoint: class WorkerEntrypoint {
    constructor(
      readonly ctx: ExecutionContext,
      readonly env: Env
    ) {}
  },
}));

const issuer = STS_ISSUERS.production;
const callerPhases = [
  ['cloud-agent-next', 'prepare'],
  ['uts', 'lease'],
] as const;

const request = {
  source: {
    scope: 'cloud-agent-next:webhook.personal.execute',
    subject: 'user-id',
    organizationId: null,
    grantId: '11111111-1111-4111-8111-111111111111',
    requestId: '22222222-2222-4222-8222-222222222222',
    target: 'user/user-id/trigger-id',
  },
  cloudAgentSessionId: 'workspace_33333333-3333-4333-8333-333333333333',
  phase: 'prepare',
} satisfies AutomationRuntimeAdmission;

let signer: TestSigner;
beforeAll(async () => {
  signer = await testSigner();
});
afterEach(() => vi.unstubAllGlobals());

function token(
  workload: string,
  permission: { audience: string; scope: string } = STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION
) {
  return signToken(signer, serviceClaims({ issuer, workload, ...permission }));
}

async function harness(caller: string, mode: string | undefined, jwksStatus = 200) {
  // Each test gets a fresh module-scope verifier and JWKS cache.
  vi.resetModules();
  const fetchJwks = vi.fn(async (url: string) => {
    expect(url).toBe(`${issuer}/.well-known/jwks.json`);
    return jwksStatus === 200
      ? Response.json(signer.jwks)
      : new Response(null, { status: jwksStatus });
  });
  vi.stubGlobal('fetch', fetchJwks);
  // A static import would retain the entrypoint and its verifier after resetModules.
  const { WebhookRuntimeAdmission } = await import('./automation-runtime-admission');
  const authorizeAutomationDispatch = vi.fn(async () => true);
  const idFromName = vi.fn((name: string) => name);
  const get = vi.fn(() => ({ authorizeAutomationDispatch }));
  const ctx = {
    props: { caller },
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
  } as unknown as ExecutionContext;
  // Only the bindings used by the entrypoint are needed by the harness.
  const env = {
    STS_ENVIRONMENT: 'production',
    STS_ISSUER: issuer,
    WEBHOOK_RPC_AUTH_MODE: mode,
    TRIGGER_DO: { idFromName, get },
  } as unknown as Env;
  return {
    rpc: new WebhookRuntimeAdmission(ctx, env),
    authorizeAutomationDispatch,
    fetchJwks,
    expectNoLookup() {
      expect(idFromName).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    },
  };
}

describe.each(['expand', 'enforce'])('%s mode', mode => {
  it.each(callerPhases)('admits a valid %s token for %s', async (caller, phase) => {
    const h = await harness(caller, mode);
    const input = { ...request, phase };
    await expect(h.rpc.authorizeDispatch(input, await token(caller))).resolves.toBe(true);
    expect(h.authorizeAutomationDispatch).toHaveBeenCalledExactlyOnceWith(input);
  });

  it.each(callerPhases)('refuses a cross-caller token on %s props', async (caller, phase) => {
    const h = await harness(caller, mode);
    const otherCaller = caller === 'uts' ? 'cloud-agent-next' : 'uts';
    await expect(
      h.rpc.authorizeDispatch({ ...request, phase }, await token(otherCaller))
    ).resolves.toBe(false);
    h.expectNoLookup();
  });

  it('refuses wrong scope, wrong workload, invalid signature, and malformed tokens', async () => {
    const h = await harness('cloud-agent-next', mode);
    for (const auth of [
      await token('cloud-agent-next', STS_WEBHOOK_AGENT_INGEST_INTERNAL_CALL),
      await token('web'),
      await signToken(
        await testSigner(signer.kid),
        serviceClaims({
          issuer,
          workload: 'cloud-agent-next',
          ...STS_WEBHOOK_AGENT_INGEST_RUNTIME_ADMISSION,
        })
      ),
      'not-a-jwt',
    ]) {
      await expect(h.rpc.authorizeDispatch(request, auth)).resolves.toBe(false);
    }
    h.expectNoLookup();
  });

  it('throws unavailable on a presented token when JWKS is unavailable', async () => {
    const h = await harness('cloud-agent-next', mode, 503);
    await expect(h.rpc.authorizeDispatch(request, await token('cloud-agent-next'))).rejects.toThrow(
      'Webhook runtime admission authentication unavailable'
    );
    expect(h.fetchJwks).toHaveBeenCalled();
    h.expectNoLookup();
  });
});

it.each([undefined, 'expand'])('admits an omitted token in mode %j', async mode => {
  const h = await harness('cloud-agent-next', mode);
  await expect(h.rpc.authorizeDispatch(request)).resolves.toBe(true);
  expect(h.authorizeAutomationDispatch).toHaveBeenCalledExactlyOnceWith(request);
  expect(h.fetchJwks).not.toHaveBeenCalled();
});

it('refuses an omitted token in enforce mode', async () => {
  const h = await harness('cloud-agent-next', 'enforce');
  await expect(h.rpc.authorizeDispatch(request)).resolves.toBe(false);
  h.expectNoLookup();
});

it.each([
  ['cloud-agent-next', 'lease'],
  ['uts', 'prepare'],
  ['unknown-caller', 'prepare'],
])('preserves the caller and phase checks for %s / %s', async (caller, phase) => {
  const h = await harness(caller, 'expand');
  await expect(h.rpc.authorizeDispatch({ ...request, phase })).resolves.toBe(false);
  h.expectNoLookup();
});

it.each(['', 'invalid'])('throws unavailable with an invalid mode %j', async mode => {
  const h = await harness('cloud-agent-next', mode);
  await expect(h.rpc.authorizeDispatch(request)).rejects.toThrow(
    'Webhook runtime admission authentication unavailable'
  );
  await expect(h.rpc.authorizeDispatch(request, await token('cloud-agent-next'))).rejects.toThrow(
    'Webhook runtime admission authentication unavailable'
  );
  h.expectNoLookup();
});
