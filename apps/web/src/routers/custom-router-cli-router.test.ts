import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import {
  customRouterCliDecide,
  customRouterCliEvalCase,
  customRouterCliEvalPlan,
  customRouterCliEvalResult,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { TRPCError } from '@trpc/server';
import { customRouterCliRouter } from './custom-router-cli-router';

jest.mock('@kilocode/web-shared/lib/ai-gateway/auto-routing-admin-client', () => ({
  customRouterCliDecide: jest.fn(),
  customRouterCliEvalCase: jest.fn(),
  customRouterCliEvalPlan: jest.fn(),
  customRouterCliEvalResult: jest.fn(),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/routers/organizations/utils'
  ),
  ensureOrganizationAccess: jest.fn(),
}));

const createCaller = createCallerFactory(
  createTRPCRouter({ customRouterCli: customRouterCliRouter })
);

const USER = { id: 'user-1', is_admin: false } as User;
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333';
const ROUTER_ID = '11111111-1111-4111-8111-111111111111';

const decideRequest = {
  model: 'kilo-auto/custom/mine',
  messages: [{ role: 'user', content: 'hi' }],
  sessionId: 'session-1',
  clientEntries: [],
};

const decision = {
  entry: { kind: 'gateway' as const, model: 'anthropic/claude-sonnet-4' },
  model: 'anthropic/claude-sonnet-4',
  variant: null,
  stale: false,
  fallback: false,
  sticky: false,
  taskType: null,
  subtaskType: null,
  tableVersion: null,
};

const plan = {
  baseRouter: 'efficient' as const,
  engineIdentity: 'router:v3:abc',
  repetitions: 1,
  items: [],
  staleEntries: [],
};

const evalCase = {
  caseId: 'case-1',
  baseRouter: 'efficient' as const,
  prompt: 'Solve the task',
  timeoutMs: 180_000,
};

const evalUpload = {
  routerId: ROUTER_ID,
  engineIdentity: 'router:v3:abc',
  entry: { kind: 'client' as const, provider: 'ollama', model: 'qwen3:32b' },
  variant: null,
  caseId: 'case-1',
  rep: 0,
  output: 'done',
  costUsd: 0,
  durationMs: 1200,
  exitCode: 0,
  timedOut: false,
};

function createCliCaller(overrides: Record<string, unknown> = {}) {
  return createCaller({
    user: USER,
    authViaToken: false,
    credential: 'session',
    tokenSource: null,
    headersList: new Headers(),
    ...overrides,
  });
}

const mockedDecide = jest.mocked(customRouterCliDecide);
const mockedEvalPlan = jest.mocked(customRouterCliEvalPlan);
const mockedEvalCase = jest.mocked(customRouterCliEvalCase);
const mockedEvalResult = jest.mocked(customRouterCliEvalResult);
const mockedEnsureOrganizationAccess = jest.mocked(ensureOrganizationAccess);

beforeEach(() => {
  jest.resetAllMocks();
  mockedEnsureOrganizationAccess.mockResolvedValue('admin');
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('customRouterCli', () => {
  test('runs a personal decide request with the authenticated user identity', async () => {
    mockedDecide.mockResolvedValue({ ok: true, body: { decision, decisionId: 'signed-token' } });

    const result = await createCliCaller().customRouterCli.decide(decideRequest);

    expect(result).toEqual({ decision, decisionId: 'signed-token' });
    expect(mockedDecide).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: null },
      decideRequest
    );
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
  });

  test('permits an organization member to decide from the organization context', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('member');
    mockedDecide.mockResolvedValue({ ok: true, body: { decision, decisionId: 'signed-token' } });

    await createCliCaller().customRouterCli.decide({
      ...decideRequest,
      organizationId: ORG_ID,
    });

    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    expect(mockedDecide).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: ORG_ID },
      decideRequest
    );
  });

  test('canonicalizes an uppercase organization id before access and forwarding', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('member');
    mockedDecide.mockResolvedValue({ ok: true, body: { decision, decisionId: 'signed-token' } });

    await createCliCaller().customRouterCli.decide({
      ...decideRequest,
      organizationId: ORG_ID.toUpperCase(),
    });

    expect(mockedEnsureOrganizationAccess).toHaveBeenCalledWith(expect.anything(), ORG_ID);
    expect(mockedDecide).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: ORG_ID },
      decideRequest
    );
  });

  test('allows an organization billing manager to read an eval plan', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('billing_manager');
    mockedEvalPlan.mockResolvedValue({ ok: true, body: plan });

    const result = await createCliCaller().customRouterCli.evalPlan({
      routerId: ROUTER_ID,
      organizationId: ORG_ID,
    });

    expect(result).toEqual(plan);
    expect(mockedEvalPlan).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: ORG_ID },
      { routerId: ROUTER_ID }
    );
  });

  test('refuses organization evals for a member who cannot edit', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('member');

    await expect(
      createCliCaller().customRouterCli.evalPlan({
        routerId: ROUTER_ID,
        organizationId: ORG_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedEvalPlan).not.toHaveBeenCalled();
  });

  test('refuses an organization the caller cannot access before calling the worker', async () => {
    mockedEnsureOrganizationAccess.mockRejectedValue(
      new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'You do not have access to this organization',
      })
    );

    await expect(
      createCliCaller().customRouterCli.evalPlan({
        routerId: ROUTER_ID,
        organizationId: ORG_ID,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockedEvalPlan).not.toHaveBeenCalled();
  });

  test('refuses an organization target outside a signed organization credential', async () => {
    await expect(
      createCliCaller({ signedOrganizationId: OTHER_ORG_ID }).customRouterCli.decide({
        ...decideRequest,
        organizationId: ORG_ID,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockedEnsureOrganizationAccess).not.toHaveBeenCalled();
    expect(mockedDecide).not.toHaveBeenCalled();
  });

  test('maps structured worker failures to stable tRPC errors', async () => {
    mockedDecide.mockResolvedValue({
      ok: false,
      error: {
        status: 402,
        code: 'insufficient_balance',
        message: 'raw upstream balance detail',
      },
    });

    await expect(createCliCaller().customRouterCli.decide(decideRequest)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: 'Insufficient balance for this custom router request',
    });
  });

  test('runs organization eval cases and uploads only for editors', async () => {
    mockedEnsureOrganizationAccess.mockResolvedValue('owner');
    mockedEvalCase.mockResolvedValue({ ok: true, body: evalCase });
    mockedEvalResult.mockResolvedValue({ ok: true, body: { score: 1 } });

    const caller = createCliCaller();
    await expect(
      caller.customRouterCli.evalCase({
        routerId: ROUTER_ID,
        caseId: 'case-1',
        organizationId: ORG_ID,
      })
    ).resolves.toEqual(evalCase);
    await expect(
      caller.customRouterCli.evalResult({
        ...evalUpload,
        organizationId: ORG_ID,
      })
    ).resolves.toEqual({ score: 1 });

    expect(mockedEvalCase).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: ORG_ID },
      { routerId: ROUTER_ID, caseId: 'case-1' }
    );
    expect(mockedEvalResult).toHaveBeenCalledWith(
      { userId: USER.id, organizationId: ORG_ID },
      evalUpload
    );
  });
});
