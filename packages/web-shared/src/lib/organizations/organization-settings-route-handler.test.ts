jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));
jest.mock('@kilocode/web-shared/lib/ai-gateway/handlers/gateway-bearer', () => ({
  refuseVerifiedLegacyGatewayOrganization: (organizationId: string | undefined) =>
    mockRefuseVerifiedLegacyGatewayOrganization(organizationId),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: async () => mockContext,
  createTRPCRouter: <T>(router: T) => router,
  createCallerFactory:
    (router: {
      organizations: {
        settings: {
          listAvailableModels: {
            run: (ctx: unknown, organizationId: string) => Promise<unknown>;
          };
        };
      };
    }) =>
    (ctx: unknown) => ({
      organizations: {
        settings: {
          listAvailableModels: (input: { organizationId: string }) =>
            router.organizations.settings.listAvailableModels.run(ctx, input.organizationId),
        },
      },
    }),
  UtsBrowserSessionRefusal: class extends Error {
    constructor(
      _refusal: unknown,
      readonly response: unknown
    ) {
      super('refused');
    }
  },
}));
jest.mock(
  '@kilocode/web-shared/routers/organizations/organization-available-models-procedure',
  () => ({
    createListAvailableModelsProcedure: (
      beforeLoad?: (ctx: TRPCContext, organizationId: string) => Promise<void>
    ) => ({
      run: async (ctx: TRPCContext, organizationId: string) => {
        await beforeLoad?.(ctx, organizationId);
        return { data: [] };
      },
    }),
  })
);

import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextRequest, NextResponse } from 'next/server';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import type { handleOrganizationCatalogRequest as HandleOrganizationCatalogRequest } from './organization-settings-route-handler';

const ORG_ID = '11111111-1111-4111-8111-111111111111';

let handleOrganizationCatalogRequest!: typeof HandleOrganizationCatalogRequest;
let mockContext: Pick<TRPCContext, 'authViaToken' | 'userBearerFamily' | 'headersList'> = {};
const mockRefuseVerifiedLegacyGatewayOrganization =
  jest.fn<(organizationId: string | undefined) => Promise<unknown>>();

function catalogRequest(headers = new Headers()) {
  return handleOrganizationCatalogRequest(
    new NextRequest(`https://example.test/api/v1/organizations/${ORG_ID}/models`, { headers }),
    async caller => caller.organizations.settings.listAvailableModels({ organizationId: ORG_ID })
  );
}

function refusal(
  status: number,
  body: { success: false; error: string; message?: string },
  headers: Record<string, string> = {}
) {
  return NextResponse.json(body, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });
}

describe('organization catalog legacy gateway organization gate', () => {
  beforeAll(async () => {
    ({ handleOrganizationCatalogRequest } = await import('./organization-settings-route-handler'));
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockContext = {};
  });

  test.each([
    ['omitted', undefined],
    ['blank', '   '],
    ['present', ORG_ID],
  ])('refuses a legacy bearer with %s organization header', async (_label, organizationHeader) => {
    const headers = new Headers();
    if (organizationHeader !== undefined) {
      headers.set(ORGANIZATION_ID_HEADER, organizationHeader);
    }
    mockContext = { authViaToken: true, headersList: headers };
    const refused = refusal(403, {
      success: false,
      error: 'access_denied',
      message: 'Sign in again to use this organization.',
    });
    mockRefuseVerifiedLegacyGatewayOrganization.mockResolvedValue({
      authFailedResponse: refused,
    });

    const response = await catalogRequest(headers);

    expect(mockRefuseVerifiedLegacyGatewayOrganization).toHaveBeenCalledWith(ORG_ID);
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'access_denied',
      message: 'Sign in again to use this organization.',
    });
  });

  test.each([
    ['UTS bearer', { authViaToken: true, userBearerFamily: 'uts' as const }],
    ['non-token caller', { authViaToken: false }],
  ])('leaves %s untouched', async (_label, context) => {
    mockContext = { ...context, headersList: new Headers() };

    const response = await catalogRequest();

    expect(mockRefuseVerifiedLegacyGatewayOrganization).not.toHaveBeenCalled();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [] });
  });

  test('admits a legacy bearer the policy allows without an organization header', async () => {
    mockContext = { authViaToken: true, headersList: new Headers() };
    mockRefuseVerifiedLegacyGatewayOrganization.mockResolvedValue(undefined);

    const response = await catalogRequest();

    expect(mockRefuseVerifiedLegacyGatewayOrganization).toHaveBeenCalledWith(ORG_ID);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ data: [] });
  });

  test('maps an unavailable SSO policy check to a retryable 503', async () => {
    mockContext = { authViaToken: true, headersList: new Headers() };
    mockRefuseVerifiedLegacyGatewayOrganization.mockResolvedValue({
      authFailedResponse: refusal(
        503,
        { success: false, error: 'temporarily_unavailable', message: 'temporarily_unavailable' },
        { 'retry-after': '60' }
      ),
    });

    const response = await catalogRequest();

    expect(mockRefuseVerifiedLegacyGatewayOrganization).toHaveBeenCalledWith(ORG_ID);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('keeps the gateway refusal shape when organization access denies SSO first', async () => {
    mockContext = { authViaToken: true, headersList: new Headers() };
    mockRefuseVerifiedLegacyGatewayOrganization.mockRejectedValue(
      new TRPCError({
        code: 'FORBIDDEN',
        message: 'This organization requires SSO sign-in',
      })
    );

    const response = await catalogRequest();

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'access_denied',
      message: 'Sign in again using your organization’s SSO.',
    });
  });

  test('keeps the retryable gateway response when the organization SSO policy read fails first', async () => {
    mockContext = { authViaToken: true, headersList: new Headers() };
    mockRefuseVerifiedLegacyGatewayOrganization.mockRejectedValue(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Organization SSO policy is unavailable',
      })
    );

    const response = await catalogRequest();

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'temporarily_unavailable',
    });
  });
});
