import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { HonoContext } from '../hono-context.js';
import { registerEnvironmentBuildRoutes } from './routes.js';
import { mintRunnerCredential } from './runner-credential.js';

const secret = 'environment-build-route-test-secret';
const claims = {
  environmentId: '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11',
  buildId: 'b0b4a9cf-7d8e-4a49-9d5e-6ef2b9b0f2aa',
  allocationId: '1f0c3f5e-6f43-4c38-8e2f-1d1d6f8f3c11',
  credential: 'a'.repeat(64),
};
const url = `http://worker.test/environment-build/${claims.environmentId}/${claims.buildId}/events`;
const headers = { authorization: `Bearer ${mintRunnerCredential(claims, secret)}` };

function setup() {
  const runnerEvents = vi.fn().mockResolvedValue({ action: 'continue' });
  const app = new Hono<HonoContext>();
  registerEnvironmentBuildRoutes(app);
  const env = {
    NEXTAUTH_SECRET: secret,
    ENVIRONMENT_BUILD: { getByName: () => ({ runnerEvents }) },
  };
  return { runnerEvents, send: (init: RequestInit) => app.request(url, init, env) };
}

describe('runner control bodies', () => {
  it('stops reading a streamed body at the cap', async () => {
    const { runnerEvents, send } = setup();
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let sentBytes = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          // 8 MiB, thirty-two times the cap: a buffering reader would consume all of it.
          if (sentBytes >= 8 * 1024 * 1024) return controller.close();
          sentBytes += chunk.byteLength;
          controller.enqueue(chunk);
        },
      },
      { highWaterMark: 0 }
    );
    const response = await send({ method: 'POST', headers, body, duplex: 'half' } as RequestInit);
    expect(response.status).toBe(400);
    expect(sentBytes).toBeLessThanOrEqual(512 * 1024);
    expect(runnerEvents).not.toHaveBeenCalled();
  });

  it('delivers a body within the cap', async () => {
    const { runnerEvents, send } = setup();
    const response = await send({
      method: 'POST',
      headers,
      body: JSON.stringify({ sequence: 1, logs: ['ready'] }),
    });
    expect(response.status).toBe(200);
    expect(runnerEvents).toHaveBeenCalledWith(
      claims,
      expect.objectContaining({ sequence: 1, logs: ['ready'] })
    );
  });
});
