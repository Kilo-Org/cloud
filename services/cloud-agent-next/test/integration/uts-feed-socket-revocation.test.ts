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

/** The probe feed's admitted reads, which the probe binding answers beside its feed methods. */
async function liveReads(): Promise<Record<string, number>> {
  const probe = liveFeed as unknown as { calls(): Promise<Record<string, number>> };
  return await probe.calls();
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
    // The probe `FeedReader` refuses any auth argument, as the feed Worker does for a value it
    // cannot verify. An instrumented `env` that adds a trailing argument (Sentry RPC trace
    // metadata) turns every bootstrap into a malformed-auth refusal.
    await expect(probesStub().feedBootstrap()).resolves.toMatchObject({ status: 'ok' });
  });

  it('reports a live grant from a cold verifier bootstrap', async () => {
    await expect(probesStub().utsSocketRevocation('live')).resolves.toBe('live');
  });

  it('answers a warm session check and refreshes the feed over the binding', async () => {
    await expect(probesStub().utsSessionCheck('live', false)).resolves.toMatchObject({ ok: true });
    const before = await liveReads();
    await expect(probesStub().utsSessionCheck('live', true)).resolves.toMatchObject({ ok: true });
    const after = await liveReads();
    // The refresh reads a new head from the binding; a held copy alone would leave this flat.
    expect(after.head).toBeGreaterThan(before.head ?? 0);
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
