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
