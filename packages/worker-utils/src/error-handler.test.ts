import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from './aws-client.js';
import { createErrorHandler } from './error-handler.js';

type LogFields = {
  error: string;
  stack?: string;
  route: string;
  method: string;
  status: number;
  errorClass: string;
  errorCode: string;
};

function createLogger() {
  const error = vi.fn();
  return { logger: { error }, error };
}

function loggedFields(error: ReturnType<typeof vi.fn>): LogFields {
  const call = error.mock.calls.at(-1);
  expect(call?.[0]).toBe('Unhandled error');
  return call?.[1] as LogFields;
}

describe('createErrorHandler', () => {
  it('keeps the error text out of the response and credentials out of the log', async () => {
    const credential = ['SYN', 'opaque', 'value', '42'].join('');
    const error = vi.fn();
    const app = new Hono();
    app.get('/', () => {
      throw new Error(`upstream refused password=${credential}`);
    });
    app.onError(createErrorHandler({ error }));

    const response = await app.request('/');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('upstream refused');
    expect(logged).not.toContain(credential);
  });

  it('logs the route template, method, status and error class without request data', async () => {
    const credential = ['SYN', 'opaque', 'value', '42'].join('');
    const { logger, error } = createLogger();
    const app = new Hono();
    app.get('/widgets/:widgetId', () => {
      throw new Error(`upstream refused password=${credential}`);
    });
    app.onError(createErrorHandler(logger));

    const response = await app.request('/widgets/secret-widget-42?token=query-secret', {
      headers: { authorization: `Bearer ${credential}` },
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(loggedFields(error)).toMatchObject({
      route: '/widgets/:widgetId',
      method: 'GET',
      status: 500,
      errorClass: 'Error',
    });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).toContain('upstream refused');
    expect(logged).not.toContain(credential);
    expect(logged).not.toContain('secret-widget-42');
    expect(logged).not.toContain('query-secret');
  });

  it('uses the registered endpoint route when middleware throws before the endpoint', async () => {
    const { logger, error } = createLogger();
    const app = new Hono();
    app.use('/orgs/:orgId/*', async () => {
      throw new TypeError('middleware failed');
    });
    app.post('/orgs/:orgId/items/:itemId', c => c.text('unreachable'));
    app.onError(createErrorHandler(logger));

    const response = await app.request('/orgs/acme/items/item-7', { method: 'POST' });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(loggedFields(error)).toMatchObject({
      route: '/orgs/:orgId/items/:itemId',
      method: 'POST',
      status: 500,
      errorClass: 'TypeError',
    });
    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain('acme');
    expect(logged).not.toContain('item-7');
  });

  it.each([
    [new TypeError('type failure'), 'TypeError'],
    [new RangeError('range failure'), 'RangeError'],
    [new SyntaxError('syntax failure'), 'SyntaxError'],
    [new ReferenceError('reference failure'), 'ReferenceError'],
    [Object.assign(new Error('custom failure'), { name: 'SensitiveCustomError' }), 'UnknownError'],
  ])('bounds the logged error class for %s', async (thrown, expectedClass) => {
    const { logger, error } = createLogger();
    const app = new Hono();
    app.get('/classify', () => {
      throw thrown;
    });
    app.onError(createErrorHandler(logger));

    const response = await app.request('/classify');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    const fields = loggedFields(error);
    expect(fields).toMatchObject({
      route: '/classify',
      method: 'GET',
      status: 500,
      errorClass: expectedClass,
    });
    expect(fields.errorClass).not.toBe('SensitiveCustomError');
  });

  it.each(['TransportError', 'ResponseReadError'])(
    'logs the recognized error code %s',
    async code => {
      const { logger, error } = createLogger();
      const app = new Hono();
      app.get('/coded', () => {
        throw new AwsRequestError(0, code);
      });
      app.onError(createErrorHandler(logger));

      const response = await app.request('/coded');

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'Internal server error' });
      expect(loggedFields(error)).toMatchObject({
        route: '/coded',
        method: 'GET',
        status: 500,
        errorClass: 'UnknownError',
        errorCode: code,
      });
    }
  );

  it.each([
    Object.assign(new Error('unrecognized'), { code: 'SensitiveCustomErrorCode' }),
    Object.assign(new Error('numeric'), { code: 503 }),
    new Error('absent'),
  ])('uses the fixed error code fallback (%#)', async thrown => {
    const { logger, error } = createLogger();
    const app = new Hono();
    app.get('/unknown-code', () => {
      throw thrown;
    });
    app.onError(createErrorHandler(logger));

    const response = await app.request('/unknown-code');

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    const fields = loggedFields(error);
    expect(fields).toMatchObject({
      route: '/unknown-code',
      method: 'GET',
      status: 500,
      errorCode: 'UnknownErrorCode',
    });
    expect(fields.errorCode).not.toBe('SensitiveCustomErrorCode');
  });

  it('uses the fixed error code fallback for a non-Error value with a code', async () => {
    const { logger, error } = createLogger();
    const handler = createErrorHandler(logger);
    const context = {
      req: { method: 'GET' },
      json: (body: unknown, status: number) => Response.json(body, { status }),
    };

    const response = await handler({ code: 'TransportError' } as never, context as never);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(loggedFields(error)).toMatchObject({
      route: 'unknown',
      method: 'GET',
      status: 500,
      errorClass: 'UnknownError',
      errorCode: 'UnknownErrorCode',
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('TransportError');
  });

  it('classifies a thrown non-Error value without logging its properties', async () => {
    const { logger, error } = createLogger();
    const handler = createErrorHandler(logger);
    const context = {
      req: { method: 'GET' },
      json: (body: unknown, status: number) => Response.json(body, { status }),
    };

    const response = await handler({ name: 'SensitiveThrownObject' } as never, context as never);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(loggedFields(error)).toMatchObject({
      route: 'unknown',
      method: 'GET',
      status: 500,
      errorClass: 'UnknownError',
      errorCode: 'UnknownErrorCode',
    });
    expect(JSON.stringify(error.mock.calls)).not.toContain('SensitiveThrownObject');
  });

  it('uses fixed fallbacks when route and method are not available or recognized', async () => {
    const { logger, error } = createLogger();
    const handler = createErrorHandler(logger);
    const context = {
      req: { method: 'BREW', matchedRoutes: [] },
      json: (body: unknown, status: number) => Response.json(body, { status }),
    };

    const response = await handler(
      Object.assign(new Error('custom failure'), { name: 'SensitiveCustomError' }),
      context as never
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    const fields = loggedFields(error);
    expect(fields).toMatchObject({
      route: 'unknown',
      method: 'OTHER',
      status: 500,
      errorClass: 'UnknownError',
      errorCode: 'UnknownErrorCode',
    });
    expect(fields.errorClass).not.toBe('SensitiveCustomError');
  });
});
