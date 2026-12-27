import { describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import type { Env } from '../../src/env';
import { LIMITS } from '../../src/protocol';
import { grant, personal, testEnv } from '../helpers';

async function postPresenceCommand(body: unknown, command: ReturnType<typeof vi.fn>) {
  const namespace = testEnv.SESSION_PRESENCE_DO;
  const env = {
    ...testEnv,
    SESSION_PRESENCE_DO: {
      idFromName: namespace.idFromName.bind(namespace),
      get: () => ({ command }),
    } as unknown as Env['SESSION_PRESENCE_DO'],
  };
  const owner = personal('00000000-0000-4000-8000-000000000001');
  return app.fetch(
    new Request('https://session-sync.test/v1/presence/instances/host/commands', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${await grant(owner)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    }),
    env
  );
}

describe('presence command body bounds', () => {
  it('rejects an over-depth body before forwarding to the Durable Object', async () => {
    let body: unknown = 0;
    for (let depth = 0; depth <= LIMITS.jsonDepth; depth++) body = [body];
    const command = vi.fn();

    const response = await postPresenceCommand(
      { type: 'create_session', commandID: 'over-depth', body },
      command
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'invalid_request', message: 'Invalid instance command' },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it('rejects an over-node body before forwarding to the Durable Object', async () => {
    const body = Array.from({ length: LIMITS.jsonValueNodes }, () => 0);
    const command = vi.fn();

    const response = await postPresenceCommand(
      { type: 'create_session', commandID: 'over-node', body },
      command
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: { code: 'invalid_request', message: 'Invalid instance command' },
    });
    expect(command).not.toHaveBeenCalled();
  });
});
