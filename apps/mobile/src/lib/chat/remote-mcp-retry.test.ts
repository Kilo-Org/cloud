/* eslint-disable max-lines -- retry admission, cooldown and per-server scoping share one fake discovery world. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteMcpError } from '@kilocode/harness-sdk/plugins/remote-mcp';

import { DISCOVERY_COOLDOWN_MS, isCoolingDown } from './remote-mcp-cache';
import { place, server, stateOf, tool } from './remote-mcp.test-helpers';
import {
  discovery,
  emitMutations,
  ensureRemoteMcp,
  flush,
  remoteMcpState,
  remoteServerToolNames,
  resetWorld,
  whenReleased,
  world,
} from './remote-mcp.world.test-helpers';

/**
 * A Retry tapped while a pass is running waits for that pass. Admission is what
 * decides the next discovery, so it is checked after that wait as well: two
 * retries waiting on one pass must still start one discovery between them.
 */

beforeEach(() => {
  resetWorld();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the discovery cooldown', () => {
  it('reuses a failed discovery on an automatic ask during the cooldown', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    discovery.answer = () =>
      Effect.fail(new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' }));

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(1);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(1);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    discovery.answer = () => Effect.succeed([tool('mcp_alpha_read')]);
    await ensureRemoteMcp(place, { retry: true });

    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
  });

  it('reuses a signIn failure during the cooldown and retries on Retry', async () => {
    const oauth = server({ id: 'gamma', auth: { type: 'oauth' } });
    world.servers = [oauth];
    discovery.answer = () =>
      Effect.fail(
        new RemoteMcpError({ serverId: 'gamma', kind: 'unauthorized', cause: 'sign in' })
      );

    await ensureRemoteMcp(place);
    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(1);
    expect(remoteMcpState()).toEqual([
      stateOf(oauth, { status: 'signIn', toolCount: 0, retryable: false }),
    ]);

    discovery.answer = () => Effect.succeed([tool('mcp_gamma_read')]);
    await ensureRemoteMcp(place, { retry: true });

    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(oauth, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
  });

  it('reuses an empty catalog during the cooldown and asks again once it elapses', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    discovery.answer = () => Effect.succeed([]);

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(1);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 0, retryable: true }),
    ]);

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(1);

    now += DISCOVERY_COOLDOWN_MS;
    discovery.answer = () => Effect.succeed([tool('mcp_alpha_read')]);
    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
  });

  it('never lets a superseded discovery arm a cooldown for the newer config', async () => {
    const gate = Promise.withResolvers<undefined>();
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    let call = 0;
    discovery.answer = () => {
      call += 1;
      if (call === 1) {
        return whenReleased(gate.promise, []);
      }
      return Effect.fail(
        new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
      );
    };

    world.servers = [server({ id: 'alpha', url: 'https://old.example/mcp' })];
    const superseded = ensureRemoteMcp(place);

    const current = server({ id: 'alpha', url: 'https://new.example/mcp' });
    world.servers = [current];
    await ensureRemoteMcp(place, { retry: true });
    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(current, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    now = 20_000;
    gate.resolve(undefined);
    await superseded;

    now = 1000 + DISCOVERY_COOLDOWN_MS;
    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(3);
  });

  it('never lets a superseded same-config call failure overwrite a successful Retry', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);

    await ensureRemoteMcp(place);
    const first = world.calls[0]?.deps;
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);

    /* One call from the first attempt fails and marks the row failed. */
    first?.onCallFailure?.(
      new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
    );
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    /* A Retry for the same config succeeds and clears the cooldown. */
    now = 20_000;
    await ensureRemoteMcp(place, { retry: true });
    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);

    /* Another call from the superseded attempt fails late: the fresh ready
       state and the cleared cooldown stand. */
    first?.onCallFailure?.(
      new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
    );

    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
    expect(isCoolingDown('alpha', now)).toBe(false);
    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(2);
  });

  it('reconnects automatically once connectivity returns after an offline ask', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    world.connectivity = 'offline';

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(0);

    world.connectivity = 'online';
    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(1);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });
});

describe('a per-server Retry', () => {
  it('discovers only the named server and leaves unrelated failures alone', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const gamma = server({ id: 'gamma', auth: { type: 'oauth' } });
    world.servers = [alpha, beta, gamma];
    discovery.answer = target => {
      if (target.id === 'gamma') {
        return Effect.fail(
          new RemoteMcpError({ serverId: 'gamma', kind: 'unauthorized', cause: 'sign in' })
        );
      }
      if (target.id === 'alpha') {
        return Effect.succeed([]);
      }
      return Effect.fail(
        new RemoteMcpError({ serverId: 'beta', kind: 'unreachable', cause: 'gone' })
      );
    };

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(3);

    discovery.answer = target => Effect.succeed([tool(`mcp_${target.id}_read`)]);
    await ensureRemoteMcp(place, { retry: true, serverId: 'beta' });

    expect(world.calls.filter(call => call.server.id === 'alpha')).toHaveLength(1);
    expect(world.calls.filter(call => call.server.id === 'beta')).toHaveLength(2);
    expect(world.calls.filter(call => call.server.id === 'gamma')).toHaveLength(1);
    const byId = new Map(remoteMcpState().map(state => [state.id, state]));
    expect(byId.get('alpha')).toEqual(
      stateOf(alpha, { status: 'ready', toolCount: 0, retryable: true })
    );
    expect(byId.get('beta')).toEqual(
      stateOf(beta, { status: 'ready', toolCount: 1, retryable: false })
    );
    expect(byId.get('gamma')).toEqual(
      stateOf(gamma, { status: 'signIn', toolCount: 0, retryable: false })
    );
  });

  it('waits only for its own server while an unscoped pass runs', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    const alphaGate = Promise.withResolvers<undefined>();
    const betaGate = Promise.withResolvers<undefined>();
    let alphaCalls = 0;
    discovery.answer = target => {
      if (target.id === 'alpha') {
        alphaCalls += 1;
        if (alphaCalls === 1) {
          return whenReleased(alphaGate.promise, []);
        }
        return Effect.succeed([tool('mcp_alpha_read')]);
      }
      return whenReleased(betaGate.promise, [tool('mcp_beta_read')]);
    };

    const automatic = ensureRemoteMcp(place);
    let retrySettled = false;
    const retry = (async () => {
      await ensureRemoteMcp(place, { retry: true, serverId: 'alpha' });
      retrySettled = true;
    })();

    alphaGate.resolve(undefined);
    await flush();
    const retrySettledWhileBetaHeld = retrySettled;

    let joinedSettled = false;
    const joined = (async () => {
      await ensureRemoteMcp(place);
      joinedSettled = true;
    })();
    await flush();
    const joinedSettledWhileBetaHeld = joinedSettled;

    betaGate.resolve(undefined);
    await Promise.all([automatic, retry, joined]);

    expect(retrySettledWhileBetaHeld).toBe(true);
    expect(joinedSettledWhileBetaHeld).toBe(false);
    expect(world.calls.filter(call => call.server.id === 'alpha')).toHaveLength(2);
    expect(world.calls.filter(call => call.server.id === 'beta')).toHaveLength(1);
  });

  it('runs concurrent per-server retries without touching other servers', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const gamma = server({ id: 'gamma' });
    world.servers = [alpha, beta, gamma];
    discovery.answer = target =>
      Effect.fail(new RemoteMcpError({ serverId: target.id, kind: 'unreachable', cause: 'gone' }));

    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(3);

    const alphaGate = Promise.withResolvers<undefined>();
    discovery.answer = target => {
      if (target.id === 'alpha') {
        return whenReleased(alphaGate.promise, [tool('mcp_alpha_read')]);
      }
      return Effect.succeed([tool(`mcp_${target.id}_read`)]);
    };
    const alphaRetry = ensureRemoteMcp(place, { retry: true, serverId: 'alpha' });
    const betaRetry = ensureRemoteMcp(place, { retry: true, serverId: 'beta' });
    alphaGate.resolve(undefined);
    await Promise.all([alphaRetry, betaRetry]);

    expect(world.calls.filter(call => call.server.id === 'alpha')).toHaveLength(2);
    expect(world.calls.filter(call => call.server.id === 'beta')).toHaveLength(2);
    expect(world.calls.filter(call => call.server.id === 'gamma')).toHaveLength(1);
    const byId = new Map(remoteMcpState().map(state => [state.id, state]));
    expect(byId.get('gamma')).toEqual(
      stateOf(gamma, { status: 'failed', toolCount: 0, retryable: true })
    );
  });

  it('does not wait on a superseded discovery after the server config changes', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    const oldGate = Promise.withResolvers<undefined>();
    let calls = 0;
    discovery.answer = () => {
      calls += 1;
      if (calls === 1) {
        return whenReleased(oldGate.promise, [tool('mcp_old_read')]);
      }
      return Effect.succeed([tool('mcp_new_read')]);
    };

    const first = ensureRemoteMcp(place, { retry: true, serverId: 'alpha' });
    world.servers = [server({ id: 'alpha', url: 'https://new.example/mcp' })];
    let secondSettled = false;
    const second = (async () => {
      await ensureRemoteMcp(place, { retry: true, serverId: 'alpha' });
      secondSettled = true;
    })();
    await flush();
    const settledBeforeOld = secondSettled;

    oldGate.resolve(undefined);
    await Promise.all([first, second]);

    expect(settledBeforeOld).toBe(true);
    expect(calls).toBe(2);
  });

  it('starts a fresh discovery when an automatic ask arrives after a config change is reverted', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    const oldGate = Promise.withResolvers<undefined>();
    let calls = 0;
    discovery.answer = () => {
      calls += 1;
      if (calls === 1) {
        return whenReleased(oldGate.promise, [tool('mcp_old_read')]);
      }
      return Effect.succeed([tool('mcp_alpha_read')]);
    };

    const first = ensureRemoteMcp(place);
    world.servers = [{ ...alpha, enabled: false }];
    emitMutations();
    world.servers = [alpha];
    emitMutations();

    let secondSettled = false;
    const second = (async () => {
      await ensureRemoteMcp(place);
      secondSettled = true;
    })();
    await flush();
    const settledBeforeOld = secondSettled;

    oldGate.resolve(undefined);
    await Promise.all([first, second]);

    expect(settledBeforeOld).toBe(true);
    expect(calls).toBe(2);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });
});

describe('admitting a Retry after it waited on a running pass', () => {
  it('starts one discovery for two Retries waiting on the same pass', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const gamma = server({ id: 'gamma' });
    world.servers = [alpha, beta, gamma];
    const gammaGate = Promise.withResolvers<undefined>();
    const retryGate = Promise.withResolvers<undefined>();
    discovery.answer = target => {
      if (target.id === 'gamma') {
        return whenReleased(gammaGate.promise, [tool('mcp_gamma_read')]);
      }
      /* The two rows the person sees failed, retried: those answers are held
         open, so a second pass started alongside the first shows up as two
         more calls before anything is released. */
      const failedRows = world.calls.filter(call => call.server.id !== 'gamma');
      if (failedRows.length <= 2) {
        return Effect.fail(
          new RemoteMcpError({ serverId: target.id, kind: 'unreachable', cause: 'gone' })
        );
      }
      return whenReleased(retryGate.promise, [tool(`mcp_${target.id}_read`)]);
    };

    /* Alpha and beta fail at once; gamma is why the automatic pass is still out. */
    const automatic = ensureRemoteMcp(place);
    const firstRetry = ensureRemoteMcp(place, { retry: true });
    const secondRetry = ensureRemoteMcp(place, { retry: true });
    gammaGate.resolve(undefined);
    await flush();

    expect(world.calls.filter(call => call.server.id !== 'gamma')).toHaveLength(4);

    retryGate.resolve(undefined);
    await Promise.all([automatic, firstRetry, secondRetry]);
  });

  it('answers a Retry whose key changed while it waited instead of opening a stale pass', async () => {
    world.servers = [server({ id: 'alpha' }), server({ id: 'beta' })];
    const firstPass = Promise.withResolvers<undefined>();
    const secondPass = Promise.withResolvers<undefined>();
    let call = 0;
    discovery.answer = () => {
      call += 1;
      if (call <= 2) {
        return whenReleased(firstPass.promise, [tool('mcp_alpha_read')]);
      }
      if (call <= 4) {
        return whenReleased(secondPass.promise, [tool('mcp_alpha_write')]);
      }
      return Effect.succeed([tool('mcp_stale_read')]);
    };

    const automatic = ensureRemoteMcp(place);
    const retry = ensureRemoteMcp(place, { retry: true });
    /* The account changes while the Retry waits, so the new key runs its own
       pass; the Retry's key no longer owns one. */
    world.epoch += 1;
    const next = ensureRemoteMcp(place);

    firstPass.resolve(undefined);
    await automatic;
    await flush();

    // The Retry is answered by the pass the new key runs: a pass started under
    // the old key would discover beside it and publish over its answer.
    expect(world.calls).toHaveLength(4);

    secondPass.resolve(undefined);
    await Promise.all([retry, next]);
    expect(world.calls).toHaveLength(4);
  });
});
