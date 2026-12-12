import { env, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import { sessionDoName } from '../../src/session-identity.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';

// The adapter runs for real: its token mint reads NEXTAUTH_SECRET and its request uses fetch.
// The fixture supplies both, so the test exercises the adapter and hydration together.
const testEnv = env as unknown as Record<string, unknown>;
testEnv.NEXTAUTH_SECRET = 'test-nextauth-secret';
testEnv.KILO_SESSION_INGEST_URL = 'https://ingest.test';

const USER_ID = 'hydration-user';
const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const nativeId = () => `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;

async function fixture() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = nativeId();
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
  const peer = new FakeSandboxPeer();
  await seedRegistration(stub, {
    sandboxId,
    spec: {
      sessionId,
      kiloSessionId,
      directory: `/workspace/${sessionId}`,
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: USER_ID,
      kiloSessionId,
      kiloToken: 'test-kilo-token',
      scopeId: sessionId,
    },
  });
  const metadata = parseSessionMetadata({
    metadataSchemaVersion: 2,
    identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
    auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
    agent: { mode: 'code', model: 'test/model' },
    workspace: { sandboxId, branchName: 'kilo/hydration', sandboxProvider: 'cloudflare' },
    lifecycle: { version: 1, timestamp: 1 },
  });
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
    Object.assign(instance, { metadata });
  });
  return { stub, sessionId, kiloSessionId };
}

type FetchMode = 'empty' | 'valid' | 'other' | 'messages' | 'denied' | 'outage';

function stubFetch(mode: FetchMode, kiloSessionId?: string) {
  const mock = vi.fn(async () => {
    switch (mode) {
      case 'empty':
        return Response.json({ info: {}, messages: [], sessionDiff: [] });
      case 'valid':
        return Response.json({
          info: { id: kiloSessionId, time: { created: 1, updated: 2 } },
          messages: [
            {
              info: {
                id: 'msg_new',
                sessionID: kiloSessionId,
                role: 'user',
                time: { created: 2 },
              },
              parts: [
                {
                  id: 'part_new',
                  sessionID: kiloSessionId,
                  messageID: 'msg_new',
                  type: 'text',
                  text: 'imported',
                },
              ],
            },
          ],
          sessionDiff: [],
        });
      case 'other':
        return Response.json({ info: { id: 'ses_other' }, messages: [], sessionDiff: [] });
      case 'messages':
        return Response.json({
          info: {},
          messages: [
            {
              info: { id: 'msg_1', sessionID: 'ses_other', role: 'user', time: { created: 1 } },
              parts: [],
            },
          ],
        });
      case 'denied':
        return new Response(null, { status: 403 });
      case 'outage':
        return new Response(null, { status: 503 });
    }
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

afterEach(async () => {
  await reset();
  vi.unstubAllGlobals();
});

describe('legacy history hydration', () => {
  it('accepts the authorized empty export as a session with no stored transcript', async () => {
    const { stub } = await fixture();
    const fetchMock = stubFetch('empty');

    await expect(stub.getSessionMessagesPage()).resolves.toMatchObject({
      kind: 'success',
      messages: [],
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const marker = await runInDurableObject(stub, (instance, state) =>
      state.storage.kv.get('client_history_hydration')
    );
    expect(marker).toMatchObject({ phase: 'complete' });
  });

  it('rejects an export whose non-empty identity names another session', async () => {
    const { stub } = await fixture();
    stubFetch('other');
    await runInDurableObject(stub, async instance => {
      await expect(instance.getSessionMessagesPage()).rejects.toThrow(
        'Session history export identity mismatch'
      );
    });
  });

  it('resumes a partial hydration instead of trusting the stored rows', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage)
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({
            type: 'message.updated',
            event: 'message.updated',
            properties: {
              info: { id: 'msg_old', sessionID: kiloSessionId, role: 'user', time: { created: 1 } },
            },
          }),
          timestamp: 1,
          entity_id: 'message/msg_old',
        })
        .run();
      await state.storage.kv.put('client_history_hydration', { phase: 'applying' });
    });
    const fetchMock = stubFetch('valid', kiloSessionId);

    const page = await stub.getSessionMessagesPage();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.stringify(page?.messages)).toContain('msg_old');
    expect(JSON.stringify(page?.messages)).toContain('msg_new');
    const marker = await runInDurableObject(stub, (instance, state) =>
      state.storage.kv.get('client_history_hydration')
    );
    expect(marker).toMatchObject({ phase: 'complete' });
  });

  it('imports the root transcript when the DO already holds another Kilo session', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({
            type: 'message.updated',
            event: 'message.updated',
            properties: {
              info: {
                id: 'msg_sibling',
                sessionID: 'sibling-session-not-a-kilo-id',
                role: 'user',
                time: { created: 1 },
              },
            },
          }),
          timestamp: 1,
          entity_id: 'message/msg_sibling',
        })
        .run();
    });
    const fetchMock = stubFetch('valid', kiloSessionId);

    const page = await stub.getSessionMessagesPage();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.stringify(page?.messages)).toContain('msg_new');
  });

  it('imports the root transcript when the DO already holds a sibling part', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({
            type: 'message.part.updated',
            event: 'message.part.updated',
            properties: {
              part: {
                id: 'part_sibling',
                sessionID: 'sibling-session-not-a-kilo-id',
                messageID: 'msg_sibling',
                type: 'text',
                text: 'sibling part',
              },
            },
          }),
          timestamp: 1,
          entity_id: 'part/msg_sibling/part_sibling',
        })
        .run();
    });
    const fetchMock = stubFetch('valid', kiloSessionId);

    const page = await stub.getSessionMessagesPage();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.stringify(page?.messages)).toContain('msg_new');
  });

  it('treats a stored root part as the transcript without a hydration marker', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async (_instance, state) => {
      drizzle(state.storage)
        .insert(events)
        .values({
          execution_id: '',
          session_id: sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({
            type: 'message.part.updated',
            event: 'message.part.updated',
            properties: {
              part: {
                id: 'part_root',
                sessionID: kiloSessionId,
                messageID: 'msg_root',
                type: 'text',
                text: 'root part',
              },
            },
          }),
          timestamp: 1,
          entity_id: 'part/msg_root/part_root',
        })
        .run();
    });
    const fetchMock = stubFetch('valid', kiloSessionId);

    await stub.getSessionMessagesPage();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports the stored hydration omission count on the first page', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.kv.put('client_history_hydration', {
        phase: 'complete',
        omittedItemCount: 3,
      });
    });

    await expect(stub.getSessionMessagesPage()).resolves.toMatchObject({
      kind: 'success',
      omittedItemCount: 3,
    });
  });

  it('rejects an empty info object when the export carries messages', async () => {
    const { stub } = await fixture();
    stubFetch('messages');
    await runInDurableObject(stub, async instance => {
      await expect(instance.getSessionMessagesPage()).rejects.toThrow(
        'Session history export identity mismatch'
      );
    });
  });

  it('rejects a denied read and does not render empty history', async () => {
    const { stub } = await fixture();
    stubFetch('denied');
    await runInDurableObject(stub, async instance => {
      await expect(instance.getSessionMessagesPage()).rejects.toThrow(
        'Session history export was denied'
      );
    });
  });

  it('rejects an outage and does not render empty history', async () => {
    const { stub } = await fixture();
    stubFetch('outage');
    await runInDurableObject(stub, async instance => {
      await expect(instance.getSessionMessagesPage()).rejects.toThrow(
        'Session history export is unavailable'
      );
    });
  });
});
