import { beforeEach, describe, expect, it } from 'vitest';

import {
  armCooldown,
  attempts,
  beginAttempt,
  clearCooldown,
  configOf,
  DISCOVERY_COOLDOWN_MS,
  forgetCache,
  isCoolingDown,
  MAX_COOLDOWN_ENTRIES,
  observedConfigs,
  reconcile,
  revisionOf,
} from './remote-mcp-cache';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

function server(fields: Partial<StoredRemoteMcpServer> = {}): StoredRemoteMcpServer {
  return {
    id: 'alpha',
    name: 'Alpha',
    url: 'https://alpha.example/mcp',
    auth: { type: 'none' },
    enabled: true,
    ...fields,
  };
}

beforeEach(() => {
  forgetCache();
});

describe('the recorded server configs', () => {
  it('returns only the server whose config moved on and bumps its revision', () => {
    expect(reconcile([server()])).toEqual(['alpha']);
    expect(revisionOf('alpha')).toBe(1);
    expect(reconcile([server()])).toEqual([]);

    expect(reconcile([server({ enabled: false })])).toEqual(['alpha']);
    expect(revisionOf('alpha')).toBe(2);
  });

  it('drops every recorded config, attempt, revision and cooldown when the cache is forgotten', async () => {
    reconcile([server()]);
    const attempt = beginAttempt('alpha', { generation: 1, config: configOf(server()) });
    armCooldown('alpha', 1000);

    forgetCache();

    await attempt.settled;
    expect(observedConfigs.size).toBe(0);
    expect(attempts.size).toBe(0);
    expect(revisionOf('alpha')).toBe(0);
    expect(isCoolingDown('alpha', 1000)).toBe(false);
    expect(reconcile([server()])).toEqual(['alpha']);
  });

  it('settles a running attempt when its config moves on or the server is removed', async () => {
    reconcile([server()]);
    const changed = beginAttempt('alpha', { generation: 1, config: configOf(server()) });

    expect(reconcile([server({ enabled: false })])).toEqual(['alpha']);
    await changed.settled;
    expect(attempts.has('alpha')).toBe(false);

    const removed = beginAttempt('alpha', {
      generation: 1,
      config: configOf(server({ enabled: false })),
    });
    expect(reconcile([])).toEqual(['alpha']);
    await removed.settled;
    expect(attempts.has('alpha')).toBe(false);
  });
});

describe('the discovery cooldown', () => {
  it('reuses a server during its cooldown and lets it expire', () => {
    armCooldown('alpha', 1000);

    expect(isCoolingDown('alpha', 1000)).toBe(true);
    expect(isCoolingDown('alpha', 1000 + DISCOVERY_COOLDOWN_MS - 1)).toBe(true);
    expect(isCoolingDown('alpha', 1000 + DISCOVERY_COOLDOWN_MS)).toBe(false);
  });

  it('clears a server cooldown explicitly', () => {
    armCooldown('alpha', 1000);
    clearCooldown('alpha');

    expect(isCoolingDown('alpha', 1000)).toBe(false);
  });

  it('evicts the oldest cooldown when the map is full', () => {
    for (let index = 0; index < MAX_COOLDOWN_ENTRIES; index += 1) {
      armCooldown(`server-${index}`, 1000);
    }
    armCooldown('overflow', 1000);

    expect(isCoolingDown('server-0', 1000)).toBe(false);
    expect(isCoolingDown('server-1', 1000)).toBe(true);
    expect(isCoolingDown('overflow', 1000)).toBe(true);
  });

  it('sweeps expired cooldowns when a new one is armed', () => {
    armCooldown('old', 0);
    armCooldown('live', 1000);
    armCooldown('newer', DISCOVERY_COOLDOWN_MS);

    // A reading before the old expiry would still find it if arming paused it.
    expect(isCoolingDown('old', DISCOVERY_COOLDOWN_MS - 1)).toBe(false);
    expect(isCoolingDown('live', DISCOVERY_COOLDOWN_MS)).toBe(true);
  });

  it('clears only the changed server cooldown when reconciles find new configs', () => {
    reconcile([server({ id: 'alpha' }), server({ id: 'beta' })]);
    armCooldown('alpha', 1000);
    armCooldown('beta', 1000);

    expect(
      reconcile([server({ id: 'alpha' }), server({ id: 'beta', url: 'https://moved.example/mcp' })])
    ).toEqual(['beta']);
    expect(isCoolingDown('alpha', 1000)).toBe(true);
    expect(isCoolingDown('beta', 1000)).toBe(false);
  });

  it('clears a removed server cooldown when reconciles drop it', () => {
    reconcile([server({ id: 'alpha' }), server({ id: 'beta' })]);
    armCooldown('alpha', 1000);
    armCooldown('beta', 1000);

    expect(reconcile([server({ id: 'alpha' })])).toEqual(['beta']);
    expect(isCoolingDown('alpha', 1000)).toBe(true);
    expect(isCoolingDown('beta', 1000)).toBe(false);
  });
});
