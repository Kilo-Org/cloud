import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createErrorHandler } from './error-handler.js';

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
});
