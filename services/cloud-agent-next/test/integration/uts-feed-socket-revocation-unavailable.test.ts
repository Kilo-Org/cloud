import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  checkUtsSocketRevocation,
  revalidateUtsSocket,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
} from '../../src/uts-socket-revocation.js';
import type { SentryDurableObjectProbe } from './helpers/sentry-durable-object.js';
import { UTS_FEED_PROBE_RECORD, type UtsFeedProbeEnv } from './helpers/sentry-durable-object.js';

type ProbeNamespace = DurableObjectNamespace<SentryDurableObjectProbe>;
const probes = env as typeof env & { SENTRY_SESSION_PROBE: ProbeNamespace };

const probesStub = () => probes.SENTRY_SESSION_PROBE.getByName('uts-feed-probe-down');

const downFeed = (env as typeof env & UtsFeedProbeEnv).UTS_FEED_DOWN;

const checkDown = (record: Parameters<typeof checkUtsSocketRevocation>[2]) =>
  checkUtsSocketRevocation(
    { ENVIRONMENT: 'development', UTS_FEED: downFeed },
    promise => void promise,
    record
  );

/** A stream socket holding one UTS grant that is due a revocation recheck now. */
function dueState(): UtsSocketLivenessState {
  const now = Date.now();
  return {
    utsSid: UTS_FEED_PROBE_RECORD.sid,
    utsSub: UTS_FEED_PROBE_RECORD.sub,
    utsIssuedAt: UTS_FEED_PROBE_RECORD.issuedAt,
    utsExpiresAt: UTS_FEED_PROBE_RECORD.issuedAt + 3_600,
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
  };
}

/** The socket surface `revalidateUtsSocket` reads and patches. */
function fakeSocket() {
  const state = dueState();
  return {
    socket: {
      readyState: WebSocket.OPEN,
      deserializeAttachment: () => state,
      serializeAttachment: () => undefined,
    } as unknown as WebSocket,
    state,
  };
}

describe('UTS socket recheck when the feed answers unavailable', () => {
  it('reports no live answer from a cold verifier bootstrap', async () => {
    await expect(probesStub().utsSocketRevocation('down')).resolves.toBe('unavailable');
  });

  it('closes the socket with the retryable code', async () => {
    const { socket, state } = fakeSocket();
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
