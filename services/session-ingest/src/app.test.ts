import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAccessInvalidateAuth from './session-access-invalidate-auth';
import type * as KiloJwtAuth from './middleware/kilo-jwt-auth';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }));

vi.mock('./session-access-invalidate-auth', async importOriginal => ({
  ...(await importOriginal<typeof SessionAccessInvalidateAuth>()),
  protectedResourceMetadata: () => new Response('{'),
}));

vi.mock('./middleware/kilo-jwt-auth', async importOriginal => ({
  ...(await importOriginal<typeof KiloJwtAuth>()),
  userBearerMetadata: async () => new Response('{}'),
}));

const { app, logUnhandledRequestFailure } = await import('./app');
const { RESOURCE_METADATA_PATH } = await import('./session-access-invalidate-auth');
const { reportDbFailureOnce } = await import('./util/db-failure');
const { API_PATHS, API_PREFIX, API_ROUTES, RELAY_TICKET_MINT_PATHS, routePatternToRegex } =
  await import('./routes/paths');

describe('uncaught request failure reporting', () => {
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('answers an uncaught failure with the default body and a redacted line', async () => {
    const response = await app.fetch(
      new Request(`https://ingest.example.test${RESOURCE_METADATA_PATH}`),
      { STS_ENVIRONMENT: 'production' } as never
    );

    expect(response.status).toBe(500);
    expect(await response.text()).toBe('Internal Server Error');
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toEqual({
      event: 'unhandled_request_error',
      method: 'GET',
      route: RESOURCE_METADATA_PATH,
      errorClass: 'SyntaxError',
      sqlState: null,
      reason: 'unknown',
    });
  });

  it('reports the SQLSTATE of a database failure without the query or its parameters', () => {
    const failure = Object.assign(
      new Error(
        'Failed query: select "session_id" from "cli_session_retirements"\nparams: user-1,ses_abc,1'
      ),
      { name: 'DrizzleQueryError', cause: { code: '08006' } }
    );

    logUnhandledRequestFailure(failure, {
      method: 'POST',
      routePath: '/api/session/:sessionId/ingest',
    });

    expect(error).toHaveBeenCalledWith({
      event: 'unhandled_request_error',
      method: 'POST',
      route: '/api/session/:sessionId/ingest',
      errorClass: 'DrizzleQueryError',
      sqlState: '08006',
      reason: 'connection_lost',
    });
    const serialized = JSON.stringify(error.mock.calls[0]?.[0]);
    expect(serialized).not.toContain('Failed query');
    expect(serialized).not.toContain('params');
    expect(serialized).not.toContain('user-1');
    expect(serialized).not.toContain('ses_abc');
  });

  it('uses a placeholder when the matched route pattern is empty', () => {
    logUnhandledRequestFailure(new Error('boom'), { method: 'GET', routePath: '' });

    expect(error).toHaveBeenCalledWith({
      event: 'unhandled_request_error',
      method: 'GET',
      route: 'unknown',
      errorClass: 'Error',
      sqlState: null,
      reason: 'unknown',
    });
  });

  it('does not repeat a failure that an operation already labeled', () => {
    const failure = Object.assign(new Error('Failed query: select 1\nparams: user-1'), {
      name: 'DrizzleQueryError',
      cause: { code: 'ECONNRESET' },
    });
    reportDbFailureOnce('session_access_read', failure);
    error.mockClear();

    logUnhandledRequestFailure(failure, {
      method: 'POST',
      routePath: '/api/session/:sessionId/ingest',
    });

    expect(error).not.toHaveBeenCalled();
  });
});

describe('shared API route paths', () => {
  it('keeps the canonical wire paths and relay ticket mints stable', () => {
    expect(API_PREFIX).toBe('/api');
    expect(API_PATHS).toEqual({
      session: '/api/session',
      sessionLeaf: '/api/session/:sessionId',
      sessionManagedPersonal: '/api/session/:sessionId/managed-personal',
      sessionRenameNotify: '/api/session/:sessionId/rename-notify',
      sessionIngest: '/api/session/:sessionId/ingest',
      sessionExport: '/api/session/:sessionId/export',
      sessionDiff: '/api/session/:sessionId/diff',
      sessionMessages: '/api/session/:sessionId/messages',
      sessionShare: '/api/session/:sessionId/share',
      sessionUnshare: '/api/session/:sessionId/unshare',
      sessionTitle: '/api/session/:sessionId/title',
      workspacesNotify: '/api/workspaces/notify',
      sessionsActive: '/api/sessions/active',
      sessionsActiveScoped: '/api/sessions/active/scoped',
      sessionsActiveScopedInterruptTicket: '/api/sessions/active/scoped/interrupt-ticket',
      sessionsActiveScopedInterrupt: '/api/sessions/active/scoped/interrupt',
      instancesActive: '/api/instances/active',
      userCli: '/api/user/cli',
      userWeb: '/api/user/web',
      userWebTicket: '/api/user/web-ticket',
      userWebSubscriptionTicket: '/api/user/web-subscription-ticket',
    });
    for (const [name, route] of Object.entries(API_ROUTES)) {
      expect(route.startsWith(API_PREFIX)).toBe(false);
      expect(`${API_PREFIX}${route}`).toBe(API_PATHS[name as keyof typeof API_PATHS]);
    }
    expect(RELAY_TICKET_MINT_PATHS).toEqual([
      '/api/user/web-ticket',
      '/api/user/web-subscription-ticket',
    ]);
  });

  it('compiles route patterns to anchored pathname regexes', () => {
    const leafDelete = routePatternToRegex(API_PATHS.sessionLeaf);
    expect(leafDelete.test('/api/session/ses_123')).toBe(true);
    expect(leafDelete.test('/api/session/ses_123/ingest')).toBe(false);
    expect(leafDelete.test('/api/session/')).toBe(false);
    expect(leafDelete.test('/api/session/ses_123/')).toBe(false);

    const managed = routePatternToRegex(API_PATHS.sessionManagedPersonal);
    expect(managed.test('/api/session/ses_123/managed-personal')).toBe(true);
    expect(managed.test('/api/session/ses_123/managed-personal/extra')).toBe(false);

    const rename = routePatternToRegex(API_PATHS.sessionRenameNotify);
    expect(rename.test('/api/session/ses_123/rename-notify')).toBe(true);
    expect(rename.test('/api/session/ses_123/rename-notify-extra')).toBe(false);
  });
});
