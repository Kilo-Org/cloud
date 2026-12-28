import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type * as TRPCServer from '@trpc/server';
import type * as AdminAIAttributionRouterModule from './admin-ai-attribution-router';

const mockGetDebugData = jest.fn<(input: unknown) => Promise<unknown>>();
const mockDeleteAttribution = jest.fn<(input: unknown) => Promise<unknown>>();

jest.mock('@/lib/ai-attribution-service', () => ({
  getAIAttributionDebugData: (input: unknown) => mockGetDebugData(input),
  deleteAIAttribution: (input: unknown) => mockDeleteAttribution(input),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));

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

const { adminAIAttributionRouter } = jest.requireActual<typeof AdminAIAttributionRouterModule>(
  './admin-ai-attribution-router'
);

type Caller = {
  getDebugData: (input: unknown) => Promise<unknown>;
  deleteAttribution: (input: unknown) => Promise<unknown>;
};

const createCaller = (
  adminAIAttributionRouter as unknown as { createCaller: (ctx: object) => Caller }
).createCaller;

const validDebugInput = {
  organization_id: 'org-example',
  project_id: 'project-example',
  file_path: 'src/example.ts',
  branch: 'main',
  limit: 25,
  cursor: { created_at: '2026-01-01T00:00:00.000Z', id: 7 },
};

const validDeleteInput = {
  organization_id: 'org-example',
  project_id: 'project-example',
  file_path: 'src/example.ts',
  attribution_id: 42,
};

let caller: Caller;

beforeEach(() => {
  mockGetDebugData.mockReset().mockResolvedValue({ success: true });
  mockDeleteAttribution.mockReset().mockResolvedValue({ success: true });
  caller = createCaller({});
});

describe('adminAIAttributionRouter.getDebugData', () => {
  it('forwards valid debug input to the service', async () => {
    const result = await caller.getDebugData(validDebugInput);

    expect(mockGetDebugData).toHaveBeenCalledWith(validDebugInput);
    expect(result).toEqual({ success: true });
  });

  it.each(['organization_id', 'project_id', 'file_path'] as const)(
    'rejects an empty %s before calling the service',
    async field => {
      await expect(caller.getDebugData({ ...validDebugInput, [field]: '' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mockGetDebugData).not.toHaveBeenCalled();
    }
  );

  it('rejects an empty branch before calling the service', async () => {
    await expect(caller.getDebugData({ ...validDebugInput, branch: '' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockGetDebugData).not.toHaveBeenCalled();
  });

  it.each(['5', true, 0, 201, 1.5])(
    'rejects invalid limit %p before calling the service',
    async limit => {
      await expect(caller.getDebugData({ ...validDebugInput, limit })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mockGetDebugData).not.toHaveBeenCalled();
    }
  );

  it.each([
    { created_at: '', id: 1 },
    { created_at: '2026-01-01T00:00:00.000Z', id: '1' },
    { created_at: '2026-01-01T00:00:00.000Z', id: 1.5 },
  ])('rejects invalid cursor %p before calling the service', async cursor => {
    await expect(caller.getDebugData({ ...validDebugInput, cursor })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockGetDebugData).not.toHaveBeenCalled();
  });
});

describe('adminAIAttributionRouter.deleteAttribution', () => {
  it('forwards valid delete input to the service', async () => {
    const result = await caller.deleteAttribution(validDeleteInput);

    expect(mockDeleteAttribution).toHaveBeenCalledWith(validDeleteInput);
    expect(result).toEqual({ success: true });
  });

  it.each(['organization_id', 'project_id', 'file_path'] as const)(
    'rejects an empty %s before calling the service',
    async field => {
      await expect(
        caller.deleteAttribution({ ...validDeleteInput, [field]: '' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDeleteAttribution).not.toHaveBeenCalled();
    }
  );

  it.each(['42', true, 0, -1, 1.5])(
    'rejects invalid attribution_id %p before calling the service',
    async attribution_id => {
      await expect(
        caller.deleteAttribution({ ...validDeleteInput, attribution_id })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mockDeleteAttribution).not.toHaveBeenCalled();
    }
  );
});
