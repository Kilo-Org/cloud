import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  checkUtsSocketRevocation,
  revalidateUtsSocket,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketLivenessState,
} from '../../src/uts-socket-revocation.js';
import type { SentryDurableObjectProbe } from './helpers/sentry-durable-object.js';
import { UTS_FEED_PROBE_RECORD, type UtsFeedProbeEnv } from './helpers/sentry-durable-object.js';

type ProbeNamespace = DurableObjectNamespace<SentryDurableObjectProbe>;
const probes = env as typeof env & { SENTRY_SESSION_PROBE: ProbeNamespace };

const probesStub = () => probes.SENTRY_SESSION_PROBE.getByName('uts-feed-probe');

const liveFeed = (env as typeof env & UtsFeedProbeEnv).UTS_FEED;

/** The feed Worker's own head reads, which a verifier's warm refresh reaches. */
async function readerReads(): Promise<{ head: number }> {
  const reader = (env as typeof env & { UTS_FEED: { reads(): Promise<{ head: number }> } })
    .UTS_FEED;
  return await reader.reads();
}

const checkLive = (record: Parameters<typeof checkUtsSocketRevocation>[2]) =>
  checkUtsSocketRevocation(
    { ENVIRONMENT: 'development', UTS_FEED: liveFeed },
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
  let held: unknown = state;
  const socket = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => held,
    serializeAttachment: (value: unknown) => {
      held = value;
    },
  } as unknown as WebSocket;
  return { socket, state, held: () => held as UtsSocketLivenessState };
}

describe('UTS socket recheck over a real feed binding', () => {
  it('passes the feed binding only the arguments its RPC methods declare', async () => {
    // The feed Worker refuses any auth argument it cannot verify. An instrumented `env` that
    // adds a trailing argument (Sentry RPC trace metadata) turns every bootstrap into a
    // malformed-auth refusal.
    await expect(probesStub().feedBootstrap()).resolves.toMatchObject({ status: 'ok' });
  });

  it('reports a live grant from a cold verifier bootstrap', async () => {
    await expect(probesStub().utsSocketRevocation()).resolves.toBe('live');
  });

  it('answers a warm session check and refreshes the feed over the binding', async () => {
    await expect(probesStub().utsSessionCheck(false)).resolves.toMatchObject({ ok: true });
    const before = await readerReads();
    await expect(probesStub().utsSessionCheck(true)).resolves.toMatchObject({ ok: true });
    const after = await readerReads();
    // The refresh reads a head from the feed Worker; a held copy alone would leave this flat.
    expect(after.head).toBeGreaterThan(before.head);
  });

  it('forwards the widget-grant read to the feed Worker', async () => {
    // The forwarder must keep the call on the binding, because an RPC method runs only on its
    // stub. The feed Worker answers unavailable here, its answer when no widget-grant read is
    // bound, which a lost receiver would never reach.
    await expect(
      probesStub().feedWidgetRevocations(['11111111-1111-4111-8111-111111111112'])
    ).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('keeps a socket whose due recheck answers live', async () => {
    const { socket, state, held } = fakeSocket();
    const closed: Array<{ code: number; reason: string }> = [];
    const open = await revalidateUtsSocket(socket, state, checkLive, (code, reason) =>
      closed.push({ code, reason })
    );
    expect(open).toBe(true);
    expect(closed).toEqual([]);
    expect(held().utsRevocationCheckedAt).toBeGreaterThan(state.utsRevocationCheckedAt ?? 0);
  });
});
