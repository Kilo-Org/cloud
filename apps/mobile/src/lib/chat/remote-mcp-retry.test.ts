import { Effect } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';

import { RemoteMcpError } from '@kilocode/harness-sdk/plugins/remote-mcp';

import { place, server, tool } from './remote-mcp.test-helpers';
import {
  discovery,
  ensureRemoteMcp,
  flush,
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

describe('a scoped server action', () => {
  it('retries only the server it names', async () => {
    world.servers = [server({ id: 'alpha' }), server({ id: 'beta' })];
    discovery.answer = target =>
      Effect.fail(new RemoteMcpError({ serverId: target.id, kind: 'unreachable', cause: 'gone' }));
    await ensureRemoteMcp(place);
    const before = world.calls.length;

    discovery.answer = target => Effect.succeed([tool(`mcp_${target.id}_read`)]);
    await ensureRemoteMcp(place, { retry: true, serverId: 'beta' });

    expect(world.calls.slice(before).map(call => call.server.id)).toEqual(['beta']);
  });

  it('does not wait on an unrelated server still in flight', async () => {
    world.servers = [server({ id: 'alpha' }), server({ id: 'beta' })];
    const alphaGate = Promise.withResolvers<undefined>();
    let alphaCalls = 0;
    discovery.answer = target => {
      if (target.id === 'alpha') {
        alphaCalls += 1;
        return alphaCalls === 1
          ? whenReleased(alphaGate.promise, [tool('mcp_alpha_read')])
          : Effect.succeed([tool('mcp_alpha_read')]);
      }
      return Effect.fail(
        new RemoteMcpError({ serverId: 'beta', kind: 'unreachable', cause: 'gone' })
      );
    };

    const automatic = ensureRemoteMcp(place);
    await flush();
    const before = world.calls.length;

    discovery.answer = target => Effect.succeed([tool(`mcp_${target.id}_read`)]);
    const retried = ensureRemoteMcp(place, { retry: true, serverId: 'beta' });
    const outcome = await Promise.race([
      retried.then(() => 'settled' as const),
      flush().then(() => 'pending' as const),
    ]);

    expect(outcome).toBe('settled');
    expect(world.calls.slice(before).map(call => call.server.id)).toEqual(['beta']);

    alphaGate.resolve(undefined);
    await automatic;
  });
});
