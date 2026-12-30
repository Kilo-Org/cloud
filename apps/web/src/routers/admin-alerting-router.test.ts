import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as TRPCServer from '@trpc/server';
import type * as AdminAlertingRouterModule from './admin-alerting-router';

const mockFetchO11yJson = jest.fn<(params: Record<string, unknown>) => Promise<unknown>>();

jest.mock('@/lib/o11y-client', () => {
  class O11yRequestError extends Error {
    status: number;

    constructor(message: string, status: number) {
      super(message);
      this.status = status;
    }
  }

  return {
    O11yRequestError,
    fetchO11yJson: (params: Record<string, unknown>) => mockFetchO11yJson(params),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/model-utils', () => ({
  normalizeModelId: (modelId: string) => modelId.split(':')[0],
}));

jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => ({
  inputFieldTarget: (kind: string, field: string) => ({ kind, field }),
}));

jest.mock('@kilocode/web-shared/lib/trpc/init', () => {
  const { initTRPC } = jest.requireActual<typeof TRPCServer>('@trpc/server');
  const t = initTRPC.create();
  return {
    createTRPCRouter: t.router,
    adminProcedure: t.procedure,
  };
});

const { O11yRequestError } = jest.requireMock<{
  O11yRequestError: new (message: string, status: number) => Error;
}>('@/lib/o11y-client');
const { adminAlertingRouter } =
  jest.requireActual<typeof AdminAlertingRouterModule>('./admin-alerting-router');

type Caller = {
  listConfigs: () => Promise<unknown>;
  updateConfig: (input: unknown) => Promise<unknown>;
  deleteConfig: (input: { model: string }) => Promise<unknown>;
  getBaseline: (input: { model: string }) => Promise<unknown>;
  listTtfbConfigs: () => Promise<unknown>;
  updateTtfbConfig: (input: unknown) => Promise<unknown>;
  deleteTtfbConfig: (input: { model: string }) => Promise<unknown>;
  getTtfbBaseline: (input: { model: string }) => Promise<unknown>;
};

const createCaller = (adminAlertingRouter as unknown as { createCaller: (ctx: object) => Caller })
  .createCaller;

type ProcedureMeta = {
  adminAudit?: Record<string, unknown>;
};

const procedures = (
  adminAlertingRouter as unknown as {
    _def: { procedures: Record<string, { _def: { meta?: ProcedureMeta } }> };
  }
)._def.procedures;

const errorRateInput = {
  model: 'example/model:free',
  enabled: true,
  errorRateSlo: 0.05,
  minRequestsPerWindow: 10,
};

const ttfbInput = {
  model: 'example/model:free',
  enabled: true,
  ttfbThresholdMs: 1500,
  ttfbSlo: 0.9,
  minRequestsPerWindow: 10,
};

const lastCall = () => mockFetchO11yJson.mock.calls.at(-1)?.[0];

const lastSearchParams = () => {
  const params = lastCall()?.searchParams;
  if (!(params instanceof URLSearchParams)) {
    throw new Error('Expected URLSearchParams');
  }
  return params;
};

let caller: Caller;

beforeEach(() => {
  mockFetchO11yJson.mockReset().mockResolvedValue({ success: true });
  caller = createCaller({});
});

describe('adminAlertingRouter forwarding', () => {
  it('forwards error-rate config reads and mutations', async () => {
    await caller.listConfigs();
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/config',
      schema: expect.anything(),
      errorMessage: 'Failed to fetch alerting config',
      parseErrorMessage: 'Invalid alerting config response',
    });

    await caller.updateConfig(errorRateInput);
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/config',
      schema: expect.anything(),
      method: 'PUT',
      body: { ...errorRateInput, model: 'example/model' },
      errorMessage: 'Failed to update alerting config',
      parseErrorMessage: 'Invalid alerting config response',
    });

    await caller.deleteConfig({ model: errorRateInput.model });
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/config',
      schema: expect.anything(),
      method: 'DELETE',
      searchParams: expect.any(URLSearchParams),
      errorMessage: 'Failed to delete alerting config',
      parseErrorMessage: 'Invalid delete response',
    });
    expect(lastSearchParams().toString()).toBe('model=example%2Fmodel');

    await caller.getBaseline({ model: errorRateInput.model });
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/baseline',
      schema: expect.anything(),
      searchParams: expect.any(URLSearchParams),
      errorMessage: 'Failed to fetch baseline',
      parseErrorMessage: 'Invalid baseline response',
    });
    expect(lastSearchParams().toString()).toBe('model=example%2Fmodel');
  });

  it('forwards TTFB config reads and mutations', async () => {
    await caller.listTtfbConfigs();
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/ttfb-config',
      schema: expect.anything(),
      errorMessage: 'Failed to fetch TTFB alerting config',
      parseErrorMessage: 'Invalid TTFB alerting config response',
    });

    await caller.updateTtfbConfig(ttfbInput);
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/ttfb-config',
      schema: expect.anything(),
      method: 'PUT',
      body: { ...ttfbInput, model: 'example/model' },
      errorMessage: 'Failed to update TTFB alerting config',
      parseErrorMessage: 'Invalid TTFB alerting config response',
    });

    await caller.deleteTtfbConfig({ model: ttfbInput.model });
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/ttfb-config',
      schema: expect.anything(),
      method: 'DELETE',
      searchParams: expect.any(URLSearchParams),
      errorMessage: 'Failed to delete TTFB alerting config',
      parseErrorMessage: 'Invalid delete response',
    });
    expect(lastSearchParams().toString()).toBe('model=example%2Fmodel');

    await caller.getTtfbBaseline({ model: ttfbInput.model });
    expect(mockFetchO11yJson).toHaveBeenLastCalledWith({
      path: '/alerting/ttfb-baseline',
      schema: expect.anything(),
      searchParams: expect.any(URLSearchParams),
      errorMessage: 'Failed to fetch TTFB baseline',
      parseErrorMessage: 'Invalid TTFB baseline response',
    });
    expect(lastSearchParams().toString()).toBe('model=example%2Fmodel');
  });
});

describe('adminAlertingRouter audit metadata', () => {
  it('exposes all eight procedures with their admin audit specs', () => {
    expect(Object.keys(procedures).sort()).toEqual([
      'deleteConfig',
      'deleteTtfbConfig',
      'getBaseline',
      'getTtfbBaseline',
      'listConfigs',
      'listTtfbConfigs',
      'updateConfig',
      'updateTtfbConfig',
    ]);

    expect(procedures.updateConfig._def.meta?.adminAudit).toEqual({
      kind: 'declarative',
      action: 'alerting.config.update',
      target: { kind: 'model', field: 'model' },
    });
    expect(procedures.deleteConfig._def.meta?.adminAudit).toEqual({
      kind: 'declarative',
      action: 'alerting.config.delete',
      target: { kind: 'model', field: 'model' },
    });
    expect(procedures.getBaseline._def.meta?.adminAudit).toEqual({
      kind: 'exempt',
      reason: 'mutation-typed read: GETs the alert baseline from the o11y service',
    });
    expect(procedures.updateTtfbConfig._def.meta?.adminAudit).toEqual({
      kind: 'declarative',
      action: 'alerting.ttfb_config.update',
      target: { kind: 'model', field: 'model' },
    });
    expect(procedures.deleteTtfbConfig._def.meta?.adminAudit).toEqual({
      kind: 'declarative',
      action: 'alerting.ttfb_config.delete',
      target: { kind: 'model', field: 'model' },
    });
    expect(procedures.getTtfbBaseline._def.meta?.adminAudit).toEqual({
      kind: 'exempt',
      reason: 'mutation-typed read: GETs the TTFB alert baseline from the o11y service',
    });
  });
});

describe('adminAlertingRouter error mapping', () => {
  it('maps unauthorized o11y errors to UNAUTHORIZED', async () => {
    mockFetchO11yJson.mockRejectedValueOnce(new O11yRequestError('not allowed', 401));

    await expect(caller.listConfigs()).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'not allowed',
    });
  });

  it('maps other o11y errors to INTERNAL_SERVER_ERROR with the service message', async () => {
    mockFetchO11yJson.mockRejectedValueOnce(new O11yRequestError('service unavailable', 503));

    await expect(caller.updateTtfbConfig(ttfbInput)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'service unavailable',
    });
  });

  it('falls back to the procedure error message for non-o11y errors', async () => {
    mockFetchO11yJson.mockRejectedValueOnce(new Error('unexpected'));

    await expect(caller.deleteConfig({ model: 'example/model' })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to delete alerting config',
    });
  });
});
