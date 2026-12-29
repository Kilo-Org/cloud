jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: jest.fn(async () => ({})),
  UtsBrowserSessionRefusal: jest.requireActual<typeof Init>('@kilocode/web-shared/lib/trpc/init')
    .UtsBrowserSessionRefusal,
}));
jest.mock('@kilocode/web-shared/lib/trpc/error-utils', () => ({
  logTRPCError: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { clientName: 'primary' },
  readDb: { clientName: 'replica' },
}));

import { describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';
import { AuthContextError } from '@kilocode/web-shared/lib/trpc/transport';
import { UtsBrowserSessionRefusal } from '@kilocode/web-shared/lib/trpc/init';
import { logTRPCError } from '@kilocode/web-shared/lib/trpc/error-utils';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type * as Drizzle from '@kilocode/web-shared/lib/drizzle';
import type * as Init from '@kilocode/web-shared/lib/trpc/init';
import { createTRPCRouteHandler } from './route-handler';

function handlerThrowing(error: TRPCError) {
  return createTRPCRouteHandler(() => ({
    run: async () => {
      throw error;
    },
  }));
}

describe('createTRPCRouteHandler context options', () => {
  function echoContextOptions() {
    const { createTRPCContext } = jest.requireMock<{
      createTRPCContext: jest.Mock;
    }>('@kilocode/web-shared/lib/trpc/init');
    createTRPCContext.mockImplementation(async (opts?: { fromDb?: unknown }) => ({
      fromDb: opts?.fromDb,
    }));
    return createTRPCContext;
  }

  it('passes the configured read client into the request context', async () => {
    const createTRPCContext = echoContextOptions();
    const { readDb } = jest.requireMock<typeof Drizzle>('@kilocode/web-shared/lib/drizzle');
    const handle = createTRPCRouteHandler(
      (ctx: { fromDb?: unknown }) => ({
        run: async () => ({ readsReplica: ctx.fromDb === readDb }),
      }),
      { fromDb: readDb }
    );

    const response = await handle(
      new Request('http://localhost/api/v1/organizations/org-1/models') as never,
      caller => caller.run()
    );

    expect(createTRPCContext).toHaveBeenCalledWith({
      req: expect.anything(),
      fromDb: readDb,
    });
    await expect(response.json()).resolves.toEqual({ readsReplica: true });
  });

  it('leaves the client unset when the route handler configures none', async () => {
    const createTRPCContext = echoContextOptions();
    const handle = createTRPCRouteHandler((ctx: { fromDb?: unknown }) => ({
      run: async () => ({ readsReplica: ctx.fromDb !== undefined }),
    }));

    const response = await handle(new Request('http://localhost/api/test') as never, caller =>
      caller.run()
    );

    expect(createTRPCContext).toHaveBeenCalledWith({
      req: expect.anything(),
      fromDb: undefined,
    });
    await expect(response.json()).resolves.toEqual({ readsReplica: false });
  });
});

describe('createTRPCRouteHandler legacy credential refusal mapping', () => {
  function contextReturning(context: Record<string, unknown>) {
    const { createTRPCContext } = jest.requireMock<{
      createTRPCContext: jest.Mock;
    }>('@kilocode/web-shared/lib/trpc/init');
    createTRPCContext.mockResolvedValueOnce(context);
  }

  it.each([
    [
      'FORBIDDEN' as const,
      'This organization requires SSO sign-in',
      403,
      {
        success: false,
        error: 'access_denied',
        message: 'Sign in again using your organization’s SSO.',
      },
      null,
    ],
    [
      'SERVICE_UNAVAILABLE' as const,
      'Organization SSO policy is unavailable',
      503,
      { success: false, error: 'temporarily_unavailable' },
      '60',
    ],
  ])(
    'maps %s to the gateway refusal response for a legacy bearer',
    async (code, message, status, body, retryAfter) => {
      contextReturning({ authViaToken: true, userBearerFamily: undefined });
      const handle = handlerThrowing(new TRPCError({ code, message }));

      const response = await handle(
        new Request('https://example.test/api/v1/catalog') as never,
        caller => caller.run()
      );

      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBe(retryAfter);
      await expect(response.json()).resolves.toEqual(body);
    }
  );

  it('keeps the ordinary response for a UTS bearer', async () => {
    contextReturning({ authViaToken: true, userBearerFamily: 'uts' });
    const handle = handlerThrowing(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    const response = await handle(
      new Request('https://example.test/api/v1/catalog') as never,
      caller => caller.run()
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: 'This organization requires SSO sign-in',
      message: 'This organization requires SSO sign-in',
    });
  });
});

describe('createTRPCRouteHandler step-up mapping', () => {
  it.each(['BEARER_NOT_ALLOWED', 'MFA_REQUIRED', 'STEP_UP_UNAVAILABLE'] as const)(
    'maps %s to a 403 REST code',
    async code => {
      const handle = handlerThrowing(
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'MFA is required for this action',
          cause: new StepUpRequiredError({
            code,
            actionClass: 'platform_read',
            purpose: 'session',
            maxAgeSeconds: 900,
          }),
        })
      );

      const response = await handle(
        new Request('http://localhost/admin/api/test') as never,
        caller => caller.run()
      );

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: code,
        message: code,
        stepUp: {
          code,
          actionClass: 'platform_read',
          purpose: 'session',
          maxAgeSeconds: 900,
          binding: null,
        },
      });
    }
  );

  it('keeps ordinary TRPC errors on their normal status', async () => {
    const handle = handlerThrowing(
      new TRPCError({ code: 'FORBIDDEN', message: 'Admin access required' })
    );

    const response = await handle(new Request('http://localhost/admin/api/test') as never, caller =>
      caller.run()
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: 'Admin access required',
      message: 'Admin access required',
    });
  });
});

describe('createTRPCRouteHandler unchecked credential', () => {
  it('answers 503 with Retry-After and no-store, unlogged', async () => {
    jest.mocked(logTRPCError).mockClear();
    const handle = handlerThrowing(
      new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'The credential could not be checked; retry later',
        cause: new SessionCheckUnavailableError(60),
      })
    );

    const response = await handle(new Request('http://localhost/api/test') as never, caller =>
      caller.run()
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      error: 'The credential could not be checked; retry later',
      message: 'The credential could not be checked; retry later',
    });
    expect(logTRPCError).not.toHaveBeenCalled();
  });
});

describe('createTRPCRouteHandler selected UTS browser session refusal', () => {
  it.each([
    [401, 'Reauthentication required', null],
    [403, 'Access denied (fixture)', null],
    [503, 'Session check unavailable', '60'],
  ] as const)(
    'forwards the shared %i answer unchanged and unlogged',
    async (status, error, retry) => {
      const shared = NextResponse.json(
        { success: false, error },
        {
          status,
          headers: { 'cache-control': 'no-store', ...(retry !== null && { 'retry-after': retry }) },
        }
      );
      const { createTRPCContext } = jest.requireMock<{ createTRPCContext: jest.Mock }>(
        '@kilocode/web-shared/lib/trpc/init'
      );
      jest.mocked(logTRPCError).mockClear();
      createTRPCContext.mockRejectedValueOnce(
        new UtsBrowserSessionRefusal(
          { code: 'UNAUTHORIZED', message: 'fixture', cause: new AuthContextError() },
          shared
        )
      );
      const handle = createTRPCRouteHandler(() => ({ run: async () => 'unreached' }));

      const response = await handle(new Request('http://localhost/api/test') as never, caller =>
        caller.run()
      );

      expect(response).toBe(shared);
      expect(response.status).toBe(status);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBe(retry);
      expect(await response.json()).toEqual({ success: false, error });
      expect(logTRPCError).not.toHaveBeenCalled();
    }
  );
});
