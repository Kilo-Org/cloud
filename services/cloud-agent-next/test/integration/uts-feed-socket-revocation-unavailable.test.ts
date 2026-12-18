import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import {
  checkUtsSocketRevocation,
  invalidateUtsSocketLiveness,
  revalidateUtsSocket,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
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

const UTS_SOCKET_HEADERS: Record<string, string> = {
  'x-kilo-uts-sid': UTS_FEED_PROBE_RECORD.sid,
  'x-kilo-uts-sub': UTS_FEED_PROBE_RECORD.sub,
  'x-kilo-uts-issued-at': String(UTS_FEED_PROBE_RECORD.issuedAt),
};

/** An open chat stream on the instrumented Session Durable Object over the outage feed. */
async function openStream() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = probes.SENTRY_SESSION_STREAM_DOWN_PROBE.getByName(sessionId);
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    instance.env.CALLBACK_QUEUE = { send: async () => {} } as never;
  });
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId, userId: 'user-1', createdOnPlatform: 'cloud-agent-web' },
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
      invalidateUtsSocketLiveness(socket);
    }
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
  it('reaches the outage read rather than a malformed-auth refusal', async () => {
    await expect(probesStub().feedBootstrap()).resolves.toMatchObject({ status: 'unavailable' });
  });

  it('reports no live answer from a cold verifier bootstrap', async () => {
    await expect(probesStub().utsSocketRevocation()).resolves.toBe('unavailable');
  });

  it('closes an open stream with the retryable code on a due recheck', async () => {
    const { stub, socket, closed } = await openStream();
    try {
      await makeRecheckDue(stub);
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
