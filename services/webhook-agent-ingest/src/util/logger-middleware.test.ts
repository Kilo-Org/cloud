import { Hono, type MiddlewareHandler } from 'hono';
import { describe, expect, it } from 'vitest';
import { useWorkersLogger } from 'workers-tagged-logger';

describe('useWorkersLogger middleware', () => {
  it('registers directly as Hono middleware and runs the downstream handler', async () => {
    const app = new Hono();
    const middleware: MiddlewareHandler = useWorkersLogger('webhook-agent');

    app.use('*', middleware);
    app.get('/health', c => c.json({ ok: true }));

    const response = await app.request('/health', undefined, { ENVIRONMENT: 'development' });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true });
  });
});
