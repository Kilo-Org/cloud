import { describe, expect, it } from '@jest/globals';
import * as z from 'zod';
import { AdminApiError, adminRetryDelay, parseAdminResponse } from './admin-fetch';

const schema = z.object({ ok: z.literal(true) });

describe('parseAdminResponse', () => {
  it('parses a successful body with the response schema', async () => {
    await expect(parseAdminResponse(Response.json({ ok: true }), schema)).resolves.toEqual({
      ok: true,
    });
  });

  it('shows the worker message alongside its error', async () => {
    const response = Response.json(
      { error: 'Internal server error', message: 'D1 DB is overloaded' },
      { status: 500 }
    );

    await expect(parseAdminResponse(response, schema)).rejects.toThrow(
      new Error('Internal server error: D1 DB is overloaded')
    );
  });

  it('shows an error without a message as is', async () => {
    const response = Response.json({ error: 'Invalid router' }, { status: 400 });

    await expect(parseAdminResponse(response, schema)).rejects.toThrow(new Error('Invalid router'));
  });

  it('reports a non-JSON error body by its status instead of a parse error', async () => {
    const response = new Response('<html>Gateway Timeout</html>', { status: 504 });

    await expect(parseAdminResponse(response, schema)).rejects.toThrow(
      new Error('Request failed: 504')
    );
  });
});

describe('admin read backoff', () => {
  it('carries the validated Retry-After of a refused read', async () => {
    const response = Response.json(
      { error: 'Service temporarily overloaded' },
      { status: 503, headers: { 'retry-after': '5' } }
    );

    await expect(parseAdminResponse(response, schema)).rejects.toMatchObject({
      name: 'AdminApiError',
      status: 503,
      retryAfterSeconds: 5,
    });
  });

  it('ignores an invalid Retry-After', async () => {
    for (const raw of ['0', '3601', 'soon', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      const response = Response.json(
        { error: 'busy' },
        { status: 503, headers: { 'retry-after': raw } }
      );
      await expect(parseAdminResponse(response, schema)).rejects.toMatchObject({
        status: 503,
        retryAfterSeconds: undefined,
      });
    }
  });

  it('waits at least the worker Retry-After before retrying', () => {
    expect(adminRetryDelay(0, new AdminApiError('busy', 503, 5))).toBe(5_000);
    expect(adminRetryDelay(3, new AdminApiError('busy', 503, 5))).toBe(8_000);
    expect(adminRetryDelay(0, new Error('boom'))).toBe(1_000);
  });
});
