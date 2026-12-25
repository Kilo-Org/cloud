import { SELF } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import type { Env } from '../../src/env';
import { client, grant, personal, testEnv } from '../helpers';

afterEach(() => vi.restoreAllMocks());

describe('instance command HTTP boundary', () => {
  it('requires a sync grant before instance command submission', async () => {
    const response = await SELF.fetch(
      'https://session-sync.test/v1/presence/instances/host/commands',
      {
        method: 'POST',
        body: JSON.stringify({ type: 'create_session', commandID: 'unauthenticated' }),
      }
    );
    expect(response.status).toBe(401);
  });

  it('returns a typed offline rejection without creating a native session', async () => {
    const api = client(personal(`instance-http-${crypto.randomUUID()}`));
    const response = await api.send('POST', '/v1/presence/instances/offline-host/commands', {
      body: JSON.stringify({ type: 'create_session', commandID: crypto.randomUUID() }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'instance_offline' } });
    const sessions = await api.send('GET', '/v1/sessions');
    expect(await sessions.json()).toMatchObject({ items: [], cursor: null });
  });

  it('rejects an instance frame whose target differs from the authenticated HTTP path', async () => {
    const api = client(personal(`instance-path-${crypto.randomUUID()}`));
    const response = await api.send('POST', '/v1/presence/instances/host-one/commands', {
      body: JSON.stringify({
        type: 'list_directories',
        commandID: crypto.randomUUID(),
        instanceID: 'host-two',
      }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('attributes ambiguous instance RPC failures with bounded telemetry and structured logs', async () => {
    const writeDataPoint = vi.fn();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const owner = personal('00000000-0000-4000-8000-000000000001');
    const namespace = testEnv.SESSION_PRESENCE_DO;
    const rawMessage =
      'Synthetic response loss for 00000000-0000-4000-8000-000000000001 secret-token';
    const error = Object.assign(new Error(rawMessage), {
      name: 'TimeoutError',
      overloaded: true,
      retryable: true,
    });
    const env = {
      ...testEnv,
      SESSION_SYNC_METRICS: { writeDataPoint },
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          command: async () => {
            throw error;
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const response = await app.fetch(
      new Request('https://session-sync.test/v1/presence/instances/host/commands', {
        method: 'POST',
        headers: { authorization: `Bearer ${await grant(owner)}` },
        body: JSON.stringify({ type: 'create_session', commandID: 'ambiguous' }),
      }),
      env
    );
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      commandID: 'ambiguous',
      instanceID: 'host',
      status: 'unknown',
      outcome: 'unknown',
    });
    expect(warn).toHaveBeenCalledWith({
      event: 'session_sync_presence_command_failed',
      operation: 'presenceCommand',
      stage: 'rpc',
      tenant: 'user',
      cause: 'platform_unknown',
      errorClass: 'TimeoutError',
      retryable: true,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(rawMessage);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(owner.userID);
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    const point = writeDataPoint.mock.calls[0]![0] as { blobs: string[]; doubles: number[] };
    expect(point.blobs).toEqual([
      'diagnostic_v1',
      'presenceCommand',
      'rpc',
      'error',
      'platform_unknown',
      'user',
    ]);
    expect(point.doubles.slice(4)).toEqual([1, 1, 1]);
    expect(JSON.stringify(point)).not.toContain(rawMessage);
    expect(JSON.stringify(point)).not.toContain(owner.userID);
  });

  it('keeps the 202 response and warning when the metrics sink throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const writeDataPoint = vi.fn(() => {
      throw new Error('Synthetic metrics outage');
    });
    const owner = personal(`instance-sink-${crypto.randomUUID()}`);
    const namespace = testEnv.SESSION_PRESENCE_DO;
    const env = {
      ...testEnv,
      SESSION_SYNC_METRICS: { writeDataPoint },
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          command: async () => {
            throw new Error('Synthetic response loss');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const response = await app.fetch(
      new Request('https://session-sync.test/v1/presence/instances/host/commands', {
        method: 'POST',
        headers: { authorization: `Bearer ${await grant(owner)}` },
        body: JSON.stringify({ type: 'create_session', commandID: 'ambiguous' }),
      }),
      env
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      commandID: 'ambiguous',
      instanceID: 'host',
      status: 'unknown',
      outcome: 'unknown',
    });
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith({
      event: 'session_sync_presence_command_failed',
      operation: 'presenceCommand',
      stage: 'rpc',
      tenant: 'user',
      cause: 'unknown',
      errorClass: 'Error',
      retryable: false,
    });
  });

  it('returns an unknown outcome when instance RPC transport fails ambiguously', async () => {
    const owner = personal(`instance-outcome-${crypto.randomUUID()}`);
    const namespace = testEnv.SESSION_PRESENCE_DO;
    const env = {
      ...testEnv,
      SESSION_PRESENCE_DO: {
        idFromName: namespace.idFromName.bind(namespace),
        get: () => ({
          command: async () => {
            throw new Error('Synthetic response loss');
          },
        }),
      } as unknown as Env['SESSION_PRESENCE_DO'],
    };
    const response = await app.fetch(
      new Request('https://session-sync.test/v1/presence/instances/host/commands', {
        method: 'POST',
        headers: { authorization: `Bearer ${await grant(owner)}` },
        body: JSON.stringify({ type: 'create_session', commandID: 'ambiguous' }),
      }),
      env
    );
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({
      commandID: 'ambiguous',
      instanceID: 'host',
      status: 'unknown',
      outcome: 'unknown',
    });
  });
});
