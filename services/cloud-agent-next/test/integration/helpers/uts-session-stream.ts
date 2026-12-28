import { env, runInDurableObject } from 'cloudflare:test';
import { expect } from 'vitest';
import type { SandboxSessionV2 } from '../../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../../src/sandbox-id.js';
import {
  invalidateUtsSocketLiveness,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type UtsSocketLivenessState,
} from '../../../src/uts-socket-revocation.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './fake-credentials.js';
import { UTS_FEED_PROBE_RECORD } from './sentry-durable-object.js';

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;

const UTS_SOCKET_HEADERS: Record<string, string> = {
  'x-kilo-uts-sid': UTS_FEED_PROBE_RECORD.sid,
  'x-kilo-uts-sub': UTS_FEED_PROBE_RECORD.sub,
  'x-kilo-uts-issued-at': String(UTS_FEED_PROBE_RECORD.issuedAt),
};

/** The feed Worker's own reads, which a verifier's bootstrap or refresh reaches. */
export async function readerReads(): Promise<{ head: number; bootstrap: number }> {
  const reader = (
    env as typeof env & { UTS_FEED: { reads(): Promise<{ head: number; bootstrap: number }> } }
  ).UTS_FEED;
  return await reader.reads();
}

/** An open chat stream on an instrumented Session Durable Object, holding one UTS grant. */
export async function openUtsStream(namespace: SessionNamespace) {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = namespace.getByName(sessionId);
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
export async function makeUtsRecheckDue(stub: DurableObjectStub<SandboxSessionV2>): Promise<void> {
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
export async function lastUtsCheckedAt(stub: DurableObjectStub<SandboxSessionV2>): Promise<number> {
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
export function fakeUtsSocket(): {
  socket: WebSocket;
  state: UtsSocketLivenessState;
  held: () => UtsSocketLivenessState;
} {
  const now = Date.now();
  const state: UtsSocketLivenessState = {
    utsSid: UTS_FEED_PROBE_RECORD.sid,
    utsSub: UTS_FEED_PROBE_RECORD.sub,
    utsIssuedAt: UTS_FEED_PROBE_RECORD.issuedAt,
    utsExpiresAt: UTS_FEED_PROBE_RECORD.issuedAt + 3_600,
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
  };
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
