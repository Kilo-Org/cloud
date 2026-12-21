import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import {
  checkUtsSocketRevocation,
  revalidateUtsSocket,
  UTS_SOCKET_RETRY_CLOSE_CODE,
} from '../../src/uts-socket-revocation.js';
import type { SentryDurableObjectProbe } from './helpers/sentry-durable-object.js';
import { type UtsFeedProbeEnv } from './helpers/sentry-durable-object.js';
import { fakeUtsSocket, makeUtsRecheckDue, openUtsStream } from './helpers/uts-session-stream.js';
import { waitFor } from './wait-for.js';

type ProbeNamespace = DurableObjectNamespace<SentryDurableObjectProbe>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const probes = env as typeof env & {
  SENTRY_SESSION_PROBE: ProbeNamespace;
  SENTRY_SESSION_STREAM_DOWN_PROBE: SessionNamespace;
  SENTRY_DOWN_FEED_PROBE: ProbeNamespace;
};

// The down probe swaps the outage reader into the plain-forwarded `UTS_FEED` slot before
// instrumentation, so its answers are the reader's outage answers, not malformed-auth refusals.
const probesStub = () => probes.SENTRY_DOWN_FEED_PROBE.getByName('uts-feed-probe-down');

const downFeed = (env as typeof env & UtsFeedProbeEnv).UTS_FEED_DOWN;

const checkDown = (record: Parameters<typeof checkUtsSocketRevocation>[2]) =>
  checkUtsSocketRevocation(
    { ENVIRONMENT: 'development', UTS_FEED: downFeed },
    promise => void promise,
    record
  );

describe('UTS socket recheck when the feed answers unavailable', () => {
  it('reaches the outage read rather than a malformed-auth refusal', async () => {
    await expect(probesStub().feedBootstrap()).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('reports no live answer from a cold verifier bootstrap', async () => {
    await expect(probesStub().utsSocketRevocation()).resolves.toBe('unavailable');
  });

  it('closes an open stream with the retryable code on a due recheck', async () => {
    const { stub, socket, closed } = await openUtsStream(probes.SENTRY_SESSION_STREAM_DOWN_PROBE);
    try {
      await makeUtsRecheckDue(stub);
      await runInDurableObject(stub, instance => instance.alarm());
      await waitFor(() => expect(closed).toHaveLength(1));
      expect(closed).toEqual([
        { code: UTS_SOCKET_RETRY_CLOSE_CODE, reason: 'Session check unavailable' },
      ]);
    } finally {
      socket.close();
    }
  });

  it('closes the socket with the retryable code', async () => {
    const { socket, state } = fakeUtsSocket();
    const closed: Array<{ code: number; reason: string }> = [];
    const open = await revalidateUtsSocket(socket, state, checkDown, (code, reason) =>
      closed.push({ code, reason })
    );
    expect(open).toBe(false);
    expect(closed).toEqual([
      { code: UTS_SOCKET_RETRY_CLOSE_CODE, reason: 'Session check unavailable' },
    ]);
  });
});
