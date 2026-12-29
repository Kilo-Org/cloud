import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { getRoutingModeHandler } from './admin-routing-mode';
import type { HonoEnv } from './hono-env';

function readMode(getMode: () => Promise<string | null>) {
  const app = new Hono<HonoEnv>();
  app.get('/mode', getRoutingModeHandler);
  const env = {
    AUTO_ROUTING_MODE_CONFIG: {
      idFromName: (name: string) => name,
      get: () => ({ getMode }),
    },
  } as unknown as Env;
  return app.request('/mode?ownerType=user&ownerId=fixture-owner', {}, env);
}

function parseLogCalls(spy: { mock: { calls: unknown[][] } }) {
  return spy.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>);
}

describe('platform mode settings reads', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it('returns the saved selection after a transient read failure', async () => {
    const getMode = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValueOnce(new Error('temporary storage failure'))
      .mockResolvedValue('best_accuracy');
    const response = await readMode(getMode);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ configuredMode: 'best_accuracy' });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
    const [event] = parseLogCalls(warnSpy);
    expect(event).toMatchObject({
      event: 'auto_routing_admin_mode_read_failed',
      ownerType: 'user',
      attempt: 1,
      error: 'temporary storage failure',
    });
    expect(event).not.toHaveProperty('status');
    expect(JSON.stringify(event)).not.toContain('fixture-owner');
  });

  it('reports unavailable storage instead of pretending the saved selection was cleared', async () => {
    const getMode = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValue(new Error('storage unavailable'));
    const response = await readMode(getMode);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: 'Could not load the saved platform mode. Please retry.',
    });
    expect(getMode).toHaveBeenCalledTimes(2);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [warnEvent] = parseLogCalls(warnSpy);
    const [errorEvent] = parseLogCalls(errorSpy);
    expect(warnEvent).toMatchObject({
      event: 'auto_routing_admin_mode_read_failed',
      ownerType: 'user',
      attempt: 1,
    });
    expect(warnEvent).not.toHaveProperty('status');
    expect(errorEvent).toMatchObject({
      event: 'auto_routing_admin_mode_read_failed',
      ownerType: 'user',
      attempt: 2,
      status: 503,
    });
    const boundedKeys = new Set(['event', 'ownerType', 'attempt', 'status', 'error', 'stack']);
    for (const event of [warnEvent, errorEvent]) {
      expect(Object.keys(event).every(key => boundedKeys.has(key))).toBe(true);
      expect(JSON.stringify(event)).not.toContain('fixture-owner');
    }
  });

  it('redacts credentials in failure logs', async () => {
    const credentialValue = 'fixture-auth-value';
    const getMode = vi
      .fn<() => Promise<string | null>>()
      .mockRejectedValue(
        new Error(`storage read failed with Authorization: Bearer ${credentialValue}`)
      );
    const response = await readMode(getMode);
    expect(response.status).toBe(503);

    const logged = JSON.stringify(
      [...warnSpy.mock.calls, ...errorSpy.mock.calls].map(call => String(call[0]))
    );
    expect(logged).not.toContain(credentialValue);
    for (const event of [...parseLogCalls(warnSpy), ...parseLogCalls(errorSpy)]) {
      expect(String(event.error)).toContain('[redacted');
    }
  });

  it('distinguishes an unconfigured owner from a storage failure', async () => {
    const response = await readMode(async () => null);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toHaveProperty('configuredMode', null);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
