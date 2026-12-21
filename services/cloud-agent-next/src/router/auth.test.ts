import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import { z } from 'zod';

import {
  cloudAgentAllocationOffersReadProcedure,
  cloudAgentAuthorityProcedure,
  cloudAgentManagedProcedure,
  cloudAgentSessionReadProcedure,
  internalApiProtectedProcedure,
  protectedProcedure,
  publicProcedure,
  t,
} from './auth.js';

const { assertCloudAgentManagementRequestMock } = vi.hoisted(() => ({
  assertCloudAgentManagementRequestMock: vi.fn(),
}));

vi.mock('../cloud-agent-child-management.js', () => ({
  assertCloudAgentManagementRequest: assertCloudAgentManagementRequestMock,
}));

import type { TRPCContext } from '../types.js';
const testRouter = t.router({
  invalid: t.procedure.query(() => {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid request' });
  }),
  unavailable: t.procedure.query(() => {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Sandbox unavailable',
      cause: { error: 'SANDBOX_CONNECT_FAILED', retryable: true },
    });
  }),
  internal: t.procedure.query(() => {
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Internal failure' });
  }),
});

async function requestProcedure(procedure: 'invalid' | 'unavailable' | 'internal') {
  return fetchRequestHandler({
    endpoint: '/trpc',
    req: new Request(`http://localhost/trpc/${procedure}`),
    router: testRouter,
    createContext: () => ({}) as TRPCContext,
  });
}

describe('tRPC client error formatter', () => {
  it('adds a non-retryable client error to known request failures', async () => {
    const response = await requestProcedure('invalid');

    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: 'Invalid request',
        data: {
          code: 'BAD_REQUEST',
          httpStatus: 400,
          path: 'invalid',
          clientError: {
            code: 'BAD_REQUEST',
            message: 'Invalid request',
            retryable: false,
          },
        },
      },
    });
  });

  it('preserves explicit legacy retry fields beside the client error', async () => {
    const response = await requestProcedure('unavailable');

    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: 'Sandbox unavailable',
        data: {
          code: 'SERVICE_UNAVAILABLE',
          httpStatus: 503,
          path: 'unavailable',
          error: 'SANDBOX_CONNECT_FAILED',
          retryable: true,
          clientError: {
            code: 'SANDBOX_CONNECT_FAILED',
            message: 'Sandbox unavailable',
            retryable: true,
          },
        },
      },
    });
  });

  it('defaults generic internal failures to retryable', async () => {
    const response = await requestProcedure('internal');

    await expect(response.json()).resolves.toMatchObject({
      error: {
        message: 'Internal failure',
        data: {
          code: 'INTERNAL_SERVER_ERROR',
          httpStatus: 500,
          path: 'internal',
          clientError: {
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Internal failure',
            retryable: true,
          },
        },
      },
    });
  });
});

describe('scoped Cloud Agent Worker authorization', () => {
  const authority = {
    version: 1 as const,
    ownerId: 'owner',
    parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
  };
  const input = {
    prompt: 'child',
    mode: 'code',
    githubRepo: 'acme/widgets',
    model: 'kilo/test-model',
    autoInitiate: true,
    operationKey: '33333333-3333-4333-8333-333333333333',
  };
  const scopedRouter = t.router({
    prepareSession: internalApiProtectedProcedure
      .input(z.unknown())
      .mutation(({ ctx }) => ({ owner: ctx.userId })),
    updateSession: internalApiProtectedProcedure
      .input(z.unknown())
      .mutation(() => ({ forbidden: true })),
    send: protectedProcedure.input(z.unknown()).mutation(() => ({ forbidden: true })),
    health: publicProcedure.query(() => ({ forbidden: true })),
  });
  const context = (internalApiKey?: string): TRPCContext => ({
    env: { INTERNAL_API_SECRET: 'internal-fixture' } as TRPCContext['env'],
    request: new Request('https://worker.test/trpc/prepareSession', {
      headers: internalApiKey ? { 'x-internal-api-key': internalApiKey } : {},
    }),
    userId: authority.ownerId,
    authToken: 'verified-scoped-fixture',
    cloudAgentAuthority: authority,
  });

  it('requires the trusted internal API boundary even for a valid scoped bearer', async () => {
    for (const key of [undefined, 'wrong-key']) {
      await expect(
        scopedRouter.createCaller(context(key)).prepareSession(input)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    }
    await expect(
      scopedRouter.createCaller(context('internal-fixture')).prepareSession(input)
    ).resolves.toEqual({ owner: 'owner' });
  });

  it('does not turn raw props into caller admission inside the router', async () => {
    const executionCtx = { props: { caller: 'kilo-code-review-worker' }, waitUntil: vi.fn() };
    const scoped = scopedRouter.createCaller({
      ...context(),
      executionCtx,
    });
    await expect(scoped.prepareSession(input)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses every other procedure, including public and internal endpoints', async () => {
    const caller = scopedRouter.createCaller(context('internal-fixture'));
    await expect(caller.updateSession(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.send(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.health()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses caller lineage and unsafe config before an input schema can erase them', async () => {
    const caller = scopedRouter.createCaller(context('internal-fixture'));
    for (const change of [
      { parentCloudAgentSessionId: 'workspace_other' },
      { cloudAgentSpawn: {} },
      { remainingDepth: 2 },
      { mcpServers: {} },
      { profileId: 'profile' },
    ]) {
      await expect(caller.prepareSession({ ...input, ...change })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    }
  });
  it('accepts other repositories and models at the internal boundary', async () => {
    await expect(
      scopedRouter.createCaller(context('internal-fixture')).prepareSession({
        ...input,
        model: 'kilo/other',
        githubRepo: 'acme/other',
      })
    ).resolves.toEqual({ owner: 'owner' });
  });

  it('accepts a web-resolved GitHub integration id only across the trusted internal boundary', async () => {
    const githubIntegrationId = '123e4567-e89b-12d3-a456-426614174022';
    const launch = { ...input, githubIntegrationId };

    await expect(
      scopedRouter.createCaller(context('internal-fixture')).prepareSession(launch)
    ).resolves.toEqual({ owner: 'owner' });
    await expect(scopedRouter.createCaller(context()).prepareSession(launch)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' }
    );
    await expect(
      scopedRouter.createCaller(context('internal-fixture')).prepareSession({
        ...input,
        githubIntegrationId: 'not-a-uuid',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('Cloud Agent management procedures', () => {
  const authority = {
    version: 1 as const,
    ownerId: 'owner',
    parentSessionId: 'workspace_12345678-1234-4234-8234-123456789abc',
    organizationId: null,
    authorizationId: '12345678-1234-4234-8234-123456789abc',
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
  const managementRouter = t.router({
    getSession: cloudAgentSessionReadProcedure.input(z.unknown()).query(({ input }) => input),
    getMessageResult: cloudAgentManagedProcedure.query(() => 'unreachable'),
    start: protectedProcedure.mutation(() => 'unreachable'),
    updateSession: internalApiProtectedProcedure.mutation(() => 'unreachable'),
    listChildSessions: cloudAgentAuthorityProcedure.input(z.unknown()).query(({ input }) => input),
    probe: cloudAgentManagedProcedure.query(({ ctx }) => ctx.validatedSessionAccess ?? null),
    authorityProbe: cloudAgentAuthorityProcedure.query(
      ({ ctx }) => ctx.validatedSessionAccess ?? null
    ),
  });
  const context = (withAuthority = true): TRPCContext => ({
    env: {} as TRPCContext['env'],
    request: new Request('https://worker.test/trpc/getSession'),
    userId: 'owner',
    authToken: 'verified-management-fixture',
    ...(withAuthority ? { cloudAgentAuthority: authority } : {}),
  });
  beforeEach(() => {
    assertCloudAgentManagementRequestMock.mockReset();
    assertCloudAgentManagementRequestMock.mockResolvedValue(undefined);
  });

  it('validates the raw input and Worker path before the handler runs', async () => {
    await expect(
      managementRouter.createCaller(context()).getSession({
        cloudAgentSessionId: 'workspace_child',
      })
    ).resolves.toEqual({ cloudAgentSessionId: 'workspace_child' });
    expect(assertCloudAgentManagementRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        authority,
        userId: 'owner',
        authToken: 'verified-management-fixture',
        path: 'getSession',
        rawInput: { cloudAgentSessionId: 'workspace_child' },
      })
    );
  });

  it('still requires normal authentication without an authority', async () => {
    const anonymous = { ...context(false), userId: '', authToken: '' };
    await expect(
      managementRouter
        .createCaller(anonymous)
        .getSession({ cloudAgentSessionId: 'workspace_child' })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(assertCloudAgentManagementRequestMock).not.toHaveBeenCalled();
  });

  it('keeps the verified read identity out of ordinary, managed, and internal procedures', async () => {
    const caller = managementRouter.createCaller({
      ...context(false),
      env: { INTERNAL_API_SECRET: 'internal-fixture' } as TRPCContext['env'],
      request: new Request('https://worker.test/trpc/updateSession', {
        headers: { 'x-internal-api-key': 'internal-fixture' },
      }),
      userId: '',
      authToken: '',
      utsSessionReaderUserId: 'owner',
    });
    await expect(caller.getSession('only this read')).resolves.toBe('only this read');
    await expect(caller.getMessageResult()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(caller.start()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(caller.updateSession()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('rejects management-list callers without an authority', async () => {
    await expect(
      managementRouter.createCaller(context(false)).listChildSessions({})
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('maps a rejected scoped request to FORBIDDEN', async () => {
    assertCloudAgentManagementRequestMock.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'denied' })
    );
    await expect(
      managementRouter
        .createCaller(context())
        .getSession({ cloudAgentSessionId: 'workspace_child' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each(['probe', 'authorityProbe'] as const)(
    'attaches validated session access to the context for %s',
    async procedure => {
      const validatedSessionAccess = {
        kiloSessionId: 'kilo_child',
        organizationId: null,
        kiloUserId: 'owner',
        cloudAgentSessionId: 'workspace_child',
      };
      assertCloudAgentManagementRequestMock.mockResolvedValue(validatedSessionAccess);
      const caller = managementRouter.createCaller(context());
      const result = procedure === 'probe' ? await caller.probe() : await caller.authorityProbe();
      expect(result).toEqual(validatedSessionAccess);
    }
  );
});

describe('scoped customer-procedure admission', () => {
  const router = t.router({
    getSandboxSelectionOptions: cloudAgentAllocationOffersReadProcedure.query(() => 'ok'),
    other: protectedProcedure.query(() => 'ok'),
  });
  const anonymous = {
    env: {} as TRPCContext['env'],
    request: new Request('https://worker.test/trpc/getSandboxSelectionOptions'),
    userId: '',
    authToken: '',
  } as TRPCContext;

  it('admits the offers read only with the offers identity', async () => {
    await expect(
      router
        .createCaller({ ...anonymous, utsAllocationOffersUserId: 'owner' })
        .getSandboxSelectionOptions()
    ).resolves.toBe('ok');
    await expect(
      router
        .createCaller({ ...anonymous, utsSessionReaderUserId: 'owner' })
        .getSandboxSelectionOptions()
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('admits a dispatched kilo-api write identity only on the write procedures', async () => {
    const writes = t.router({
      sendMessageV2: protectedProcedure.query(() => 'ok'),
      answerPermission: protectedProcedure.query(() => 'ok'),
      getMessageResult: cloudAgentManagedProcedure.query(() => 'ok'),
      updateSession: protectedProcedure.query(() => 'ok'),
    });
    const caller = writes.createCaller({ ...anonymous, utsSessionReaderUserId: 'owner' });
    await expect(caller.sendMessageV2()).resolves.toBe('ok');
    await expect(caller.answerPermission()).resolves.toBe('ok');
    await expect(caller.getMessageResult()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(caller.updateSession()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('keeps the offers identity out of every other procedure', async () => {
    await expect(
      router.createCaller({ ...anonymous, utsAllocationOffersUserId: 'owner' }).other()
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('organization-bound legacy token tenant guard', () => {
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const otherOrganizationId = '22222222-2222-4222-8222-222222222222';
  const tenantRouter = t.router({
    protected: protectedProcedure.input(z.unknown()).query(({ input }) => input),
    managed: cloudAgentManagedProcedure.input(z.unknown()).query(({ input }) => input),
    internal: internalApiProtectedProcedure.input(z.unknown()).mutation(({ input }) => input),
  });
  const baseContext = (legacyTokenOrganizationId?: string): TRPCContext => ({
    env: { INTERNAL_API_SECRET: 'internal-fixture' } as TRPCContext['env'],
    request: new Request('https://worker.test/trpc/internal', {
      headers: { 'x-internal-api-key': 'internal-fixture' },
    }),
    userId: 'owner',
    authToken: 'verified-fixture',
    ...(legacyTokenOrganizationId === undefined ? {} : { legacyTokenOrganizationId }),
  });

  it('rejects a cross-organization or personal input on every protected procedure', async () => {
    const caller = tenantRouter.createCaller(baseContext(organizationId));
    for (const input of [
      { organizationId: otherOrganizationId },
      { kilocodeOrganizationId: otherOrganizationId },
      { options: { kilocodeOrganizationId: otherOrganizationId } },
      { organizationId: null },
    ]) {
      await expect(caller.protected(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller.managed(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller.internal(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('admits same-organization inputs case-insensitively and unbound legacy tokens', async () => {
    const bound = tenantRouter.createCaller(baseContext(organizationId));
    await expect(
      bound.protected({ organizationId: organizationId.toUpperCase() })
    ).resolves.toEqual({ organizationId: organizationId.toUpperCase() });
    await expect(
      bound.managed({ options: { kilocodeOrganizationId: organizationId.toUpperCase() } })
    ).resolves.toEqual({ options: { kilocodeOrganizationId: organizationId.toUpperCase() } });
    await expect(bound.internal({ kilocodeOrganizationId: organizationId })).resolves.toEqual({
      kilocodeOrganizationId: organizationId,
    });
    const unbound = tenantRouter.createCaller(baseContext());
    await expect(unbound.protected({ organizationId: otherOrganizationId })).resolves.toEqual({
      organizationId: otherOrganizationId,
    });
  });
});
