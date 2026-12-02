import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../types';
import { api } from './api';

type RestartFailure = {
  success: false;
  error: string;
};

function createRestartHarness(result: RestartFailure, useSts = false) {
  const restartMachine = vi.fn().mockResolvedValue(result);
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('userId', 'user-1');
    await next();
  });
  app.route('/api', api);

  return {
    app,
    env: {
      GATEWAY_TOKEN_SECRET: 'legacy-gateway-fixture',
      ...(useSts ? { PROVIDER_SECRETS_SOURCE: 'sts' } : {}),
      KILOCLAW_INSTANCE: {
        idFromName: (id: string) => id,
        get: () => ({ restartMachine }),
      },
    } as never,
    restartMachine,
  };
}

async function postRestart(path: string, result: RestartFailure, useSts = false) {
  const { app, env, restartMachine } = createRestartHarness(result, useSts);
  const response = await app.request(
    path,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    },
    env
  );

  return { response, restartMachine };
}

describe('admin machine restart route failures', () => {
  it.each(['/api/admin/machine/restart', '/api/admin/gateway/restart'])(
    'refuses %s before scheduling when the selected signing key is unavailable',
    async path => {
      const { response, restartMachine } = await postRestart(
        path,
        { success: false, error: 'Unexpected restart' },
        true
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('5');
      await expect(response.json()).resolves.toEqual({ error: 'Configuration error' });
      expect(restartMachine).not.toHaveBeenCalled();
    }
  );

  it('returns 404 when no machine runtime exists', async () => {
    const { response, restartMachine } = await postRestart('/api/admin/machine/restart', {
      success: false,
      error: 'No machine exists',
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'No machine exists' });
    expect(restartMachine).toHaveBeenCalledWith(undefined);
  });

  it('keeps the backward-compatible restart alias on the same 404 contract', async () => {
    const { response, restartMachine } = await postRestart('/api/admin/gateway/restart', {
      success: false,
      error: 'No machine exists',
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: 'No machine exists' });
    expect(restartMachine).toHaveBeenCalledWith(undefined);
  });

  it('keeps unexpected restart failures on a 500 response', async () => {
    const { response } = await postRestart('/api/admin/machine/restart', {
      success: false,
      error: 'Fly control plane unavailable',
    });

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Fly control plane unavailable',
    });
  });
});
