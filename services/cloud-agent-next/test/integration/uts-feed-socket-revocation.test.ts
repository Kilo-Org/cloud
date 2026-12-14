import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import {
  checkUtsSocketRevocation,
  revalidateUtsSocket,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketLivenessState,
} from '../../src/uts-socket-revocation.js';
import type { SentryDurableObjectProbe } from './helpers/sentry-durable-object.js';
import { UTS_FEED_PROBE_RECORD, type UtsFeedProbeEnv } from './helpers/sentry-durable-object.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { waitFor } from './wait-for.js';

type ProbeNamespace = DurableObjectNamespace<SentryDurableObjectProbe>;
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const probes = env as typeof env & {
  SENTRY_SESSION_PROBE: ProbeNamespace;
  SENTRY_SESSION_STREAM_PROBE: SessionNamespace;
};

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

const UTS_SOCKET_HEADERS: Record<string, string> = {
  'x-kilo-uts-sid': UTS_FEED_PROBE_RECORD.sid,
  'x-kilo-uts-sub': UTS_FEED_PROBE_RECORD.sub,
  'x-kilo-uts-issued-at': String(UTS_FEED_PROBE_RECORD.issuedAt),
};

/** An open chat stream on the instrumented Session Durable Object, holding one UTS grant. */
async function openStream() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = probes.SENTRY_SESSION_STREAM_PROBE.getByName(sessionId);
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    instance.env.CALLBACK_QUEUE = { send: async () => {} } as never;
  });
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId,
        userId: 'user-1',
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: {
        kiloSessionId: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
        kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN,
      },
      agent: { mode: 'code', model: 'test/model' },
      repository: { type: 'github', repo: 'o/r', upstreamBranch: 'main' },
      callback: { target: { url: 'https://callback.example.com/hook' } },
      workspace: {
        sandboxId: await generateSandboxId(sessionId),
        sandboxProvider: 'cloudflare-containers',
        branchName: 'kilo/test',
      },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  const response = await stub.fetch('https://example.com/stream?replay=false', {
    headers: { Upgrade: 'websocket', ...UTS_SOCKET_HEADERS },
  });
  const socket = response.webSocket;
  if (socket === null) throw new Error(`stream upgrade failed: ${response.status}`);
  socket.accept();
  const closed: Array<{ code: number; reason: string }> = [];
  socket.addEventListener('close', event =>
    closed.push({ code: event.code, reason: event.reason })
  );
  return { stub, socket, closed };
}

/** Moves the socket's last revocation check a full interval back, so the next check is due. */
async function makeRecheckDue(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
  await runInDurableObject(stub, (_instance, ctx) => {
    for (const socket of ctx.getWebSockets('stream')) {
      const attachment = (socket.deserializeAttachment() ?? {}) as Record<string, unknown>;
      socket.serializeAttachment({
        ...attachment,
        utsRevocationCheckedAt: Date.now() - UTS_SOCKET_RECHECK_INTERVAL_MS - 1_000,
      });
    }
  });
}

/** The stored check time of the one open stream. */
async function lastCheckedAt(stub: DurableObjectStub<SandboxSessionV2>): Promise<number> {
  return await runInDurableObject(stub, (_instance, ctx) => {
    const [socket] = ctx.getWebSockets('stream');
    if (socket === undefined) return 0;
    const attachment = (socket.deserializeAttachment() ?? {}) as {
      utsRevocationCheckedAt?: number;
    };
    return attachment.utsRevocationCheckedAt ?? 0;
  });
}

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
    await expect(probesStub().utsSocketRevocation('live')).resolves.toBe('live');
  });

  it('answers a warm session check and refreshes the feed over the binding', async () => {
    await expect(probesStub().utsSessionCheck('live', false)).resolves.toMatchObject({ ok: true });
    const before = await readerReads();
    await expect(probesStub().utsSessionCheck('live', true)).resolves.toMatchObject({ ok: true });
    const after = await readerReads();
    // The refresh reads a head from the feed Worker; a held copy alone would leave this flat.
    expect(after.head).toBeGreaterThan(before.head);
  });

  it('keeps an open stream through a due revocation recheck', async () => {
    const { stub, socket, closed } = await openStream();
    try {
      await makeRecheckDue(stub);
      const before = await lastCheckedAt(stub);
      await runInDurableObject(stub, instance => instance.alarm());
      // The recheck ran against the feed over the instrumented env and allowed the frame.
      await waitFor(async () => expect(await lastCheckedAt(stub)).toBeGreaterThan(before));
      expect(closed).toEqual([]);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      socket.close();
    }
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
