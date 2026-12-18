import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import {
  invalidateUtsSocketLiveness,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
} from '../../src/uts-socket-revocation.js';
import { UTS_FEED_PROBE_RECORD } from './helpers/sentry-durable-object.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { waitFor } from './wait-for.js';

// This file holds the one stream case so its verifier starts cold: the assertion below is that the
// Session Durable Object's own feed binding is read during the alarm, which a verifier warmed by an
// earlier test would hide.
type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const probes = env as typeof env & { SENTRY_SESSION_STREAM_PROBE: SessionNamespace };

const UTS_SOCKET_HEADERS: Record<string, string> = {
  'x-kilo-uts-sid': UTS_FEED_PROBE_RECORD.sid,
  'x-kilo-uts-sub': UTS_FEED_PROBE_RECORD.sub,
  'x-kilo-uts-issued-at': String(UTS_FEED_PROBE_RECORD.issuedAt),
};

/** The feed Worker's own reads, which a cold verifier's bootstrap reaches. */
async function readerReads(): Promise<{ head: number; bootstrap: number }> {
  const reader = (
    env as typeof env & { UTS_FEED: { reads(): Promise<{ head: number; bootstrap: number }> } }
  ).UTS_FEED;
  return await reader.reads();
}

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

describe('UTS socket recheck over a cold stream verifier', () => {
  it('keeps an open stream through a due revocation recheck', async () => {
    const { stub, socket, closed } = await openStream();
    try {
      await makeRecheckDue(stub);
      const before = await lastCheckedAt(stub);
      const readsBefore = await readerReads();
      await runInDurableObject(stub, instance => instance.alarm());
      // The alarm's recheck read the feed through the Session Durable Object's own binding: a
      // wrapped binding would refuse it as malformed auth and count no admitted read.
      const readsAfter = await readerReads();
      expect(readsAfter.bootstrap + readsAfter.head).toBeGreaterThan(
        readsBefore.bootstrap + readsBefore.head
      );
      await waitFor(async () => expect(await lastCheckedAt(stub)).toBeGreaterThan(before));
      expect(closed).toEqual([]);
      expect(socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      socket.close();
    }
  });
});
