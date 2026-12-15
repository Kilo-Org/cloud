import { env, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { events, historyImport } from '../../src/control-plane/session/sqlite-schema.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { sessionDoName } from '../../src/session-identity.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';

const USER_ID = 'clone-user';
const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const nativeId = () => `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;

async function sourceFixture() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = nativeId();
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
  const peer = new FakeSandboxPeer();
  await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
      auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
      agent: { mode: 'code', model: 'test/model' },
      workspace: { sandboxId, branchName: 'kilo/clone' },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare' },
  });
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
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  await stub.onEvents({
    events: [
      {
        type: 'conversation.source',
        properties: { sessionID: kiloSessionId, source: nativeSource(kiloSessionId) },
      },
    ],
  });
  return { stub, sessionId, kiloSessionId };
}

function nativeSource(sessionID: string) {
  return {
    version: 'v2' as const,
    session: {
      id: sessionID,
      location: { directory: '/workspace/app' },
      time: { created: 1, updated: 2 },
    },
  };
}

async function publishMessage(
  stub: DurableObjectStub<SandboxSessionV2>,
  sessionID: string,
  id: string,
  created: number,
  text?: string
) {
  await stub.onEvents({
    events: [
      {
        type: 'conversation.message.updated',
        properties: {
          sessionID,
          source: nativeSource(sessionID),
          message: { id, type: 'user', time: { created }, ...(text ? { text } : {}), content: [] },
        },
      },
    ],
  });
}

async function registerDestination(sessionId: string, kiloSessionId: string) {
  const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
  await seedRegistration(stub, {
    sandboxId: `ses-${crypto.randomUUID().replaceAll('-', '')}`,
    spec: {
      sessionId,
      kiloSessionId,
      directory: '/workspace/app',
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: USER_ID,
      kiloSessionId,
      kiloToken: 'test-kilo-token',
      scopeId: sessionId,
    },
  });
  return stub;
}

function destinationId() {
  return { sessionId: `workspace_${crypto.randomUUID()}`, kiloSessionId: nativeId() };
}

function storedRows(stub: DurableObjectStub<SandboxSessionV2>) {
  return runInDurableObject(stub, (instance, state) =>
    drizzle(state.storage).select().from(events).all()
  );
}

afterEach(async () => {
  await reset();
  vi.unstubAllGlobals();
});

describe('session clone seeding', () => {
  it('copies a native transcript into the destination native format with an inclusive cut', async () => {
    const source = await sourceFixture();
    await publishMessage(source.stub, source.kiloSessionId, 'msg_a', 10, 'first prompt');
    await publishMessage(source.stub, source.kiloSessionId, 'msg_b', 20, 'second prompt');
    await publishMessage(source.stub, source.kiloSessionId, 'msg_c', 30, 'third prompt');

    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));

    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        upToMessageId: 'msg_b',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });

    const rows = await storedRows(stub);
    const copied = rows.filter(row => row.stream_event_type === 'kilocode');
    expect(JSON.stringify(copied)).toContain('msg_a');
    expect(JSON.stringify(copied)).toContain('msg_b');
    expect(JSON.stringify(copied)).not.toContain('msg_c');
    expect(JSON.stringify(copied)).toContain(destination.kiloSessionId);
    expect(JSON.stringify(copied)).not.toContain(source.kiloSessionId);
    const staging = await runInDurableObject(stub, (instance, state) =>
      drizzle(state.storage).select().from(historyImport).all()
    );
    expect(staging).toEqual([]);

    // The runtime restores from a native page, so the destination must serve one before its
    // first turn.
    await registerDestination(destination.sessionId, destination.kiloSessionId);
    const page = await stub.getSessionMessagesPage({});
    expect(page?.source).toEqual({
      version: 'v2',
      session: expect.objectContaining({ id: destination.kiloSessionId }),
    });
    expect(page?.messages.map(item => item.message.id)).toEqual(['msg_a', 'msg_b']);
    expect(page?.messages.map(item => item.message.text)).toEqual([
      'first prompt',
      'second prompt',
    ]);

    // A same-key retry does not duplicate the copied transcript and does not read a source that
    // is no longer available: the completed seed is its own proof.
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: 'workspace_source_removed',
        upToMessageId: 'msg_b',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });
    const retried = await storedRows(stub);
    expect(retried.length).toBe(rows.length);
  });

  it('reports a missing cut instead of copying a partial source', async () => {
    const source = await sourceFixture();
    await publishMessage(source.stub, source.kiloSessionId, 'msg_a', 10);
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        upToMessageId: 'msg_missing',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: false, error: 'clone_cut_not_found' });
  });

  it('reads a local-CLI source through the authorized adapter and serves it natively', async () => {
    const snapshot = {
      info: { id: 'ses_source', time: { created: 1, updated: 2 }, title: 'Local session' },
      messages: [
        {
          info: {
            id: 'msg_legacy',
            sessionID: 'ses_source',
            role: 'user',
            time: { created: 5 },
          },
          parts: [
            {
              id: 'part_legacy',
              sessionID: 'ses_source',
              messageID: 'msg_legacy',
              type: 'text',
              text: 'from the local CLI',
            },
          ],
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(snapshot))
    );
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));

    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_source',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });

    const serialized = JSON.stringify(await storedRows(stub));
    expect(serialized).toContain('from the local CLI');
    expect(serialized).toContain(destination.kiloSessionId);
    expect(serialized).not.toContain('ses_source');

    await registerDestination(destination.sessionId, destination.kiloSessionId);
    const page = await stub.getSessionMessagesPage({});
    expect(page?.source).toEqual({
      version: 'v2',
      session: expect.objectContaining({
        id: destination.kiloSessionId,
        title: 'Local session',
      }),
    });
    expect(page?.messages).toHaveLength(1);
    expect(page?.messages[0]?.message).toMatchObject({
      id: 'msg_legacy',
      type: 'user',
      text: 'from the local CLI',
    });
  });

  it('reads every native page when no cut is requested', async () => {
    const source = await sourceFixture();
    for (let index = 1; index <= 105; index += 1) {
      await publishMessage(source.stub, source.kiloSessionId, `msg_${index}`, index);
    }
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });
    const serialized = JSON.stringify(await storedRows(stub));
    // The oldest message is on the second page; the first page alone would miss it.
    expect(serialized).toContain('msg_1');
    expect(serialized).toContain('msg_105');
  });

  it('copies the older page behind a cut on the newest page', async () => {
    const source = await sourceFixture();
    for (let index = 1; index <= 105; index += 1) {
      await publishMessage(source.stub, source.kiloSessionId, `msg_${index}`, index);
    }
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        upToMessageId: 'msg_105',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });
    const serialized = JSON.stringify(await storedRows(stub));
    expect(serialized).toContain('msg_105');
    expect(serialized).toContain('msg_1');
  });

  it('applies the inclusive cut after reading the older native page that holds it', async () => {
    const source = await sourceFixture();
    for (let index = 1; index <= 105; index += 1) {
      await publishMessage(source.stub, source.kiloSessionId, `msg_${index}`, index);
    }
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        upToMessageId: 'msg_3',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });
    const serialized = JSON.stringify(await storedRows(stub));
    expect(serialized).toContain('msg_1');
    expect(serialized).toContain('msg_3');
    expect(serialized).not.toContain('msg_4');
    expect(serialized).not.toContain('msg_105');
  });

  it('rejects a source page that omitted rows instead of copying a partial transcript', async () => {
    const source = await sourceFixture();
    await publishMessage(source.stub, source.kiloSessionId, 'msg_a', 10);
    await runInDurableObject(source.stub, async (instance, state) => {
      const db = drizzle(state.storage);
      // A stored native message the page reader cannot parse is reported as an omission.
      db.insert(events)
        .values({
          execution_id: '',
          session_id: source.sessionId,
          stream_event_type: 'kilocode',
          payload: JSON.stringify({
            type: 'conversation.message.updated',
            event: 'conversation.message.updated',
            properties: {
              sessionID: source.kiloSessionId,
              source: nativeSource(source.kiloSessionId),
              message: { id: 'msg_broken', type: 'user' },
            },
          }),
          timestamp: 1,
          entity_id: 'message/msg_broken',
        })
        .run();
    });
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: source.kiloSessionId,
        sourceCloudAgentSessionId: source.sessionId,
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: false, error: 'session_clone_incomplete_source' });
  });

  it('translates a legacy message id and its parent reference instead of dropping the row', async () => {
    const snapshot = {
      info: { id: 'ses_source', time: { created: 1, updated: 30 }, title: 'Legacy ids' },
      messages: [
        {
          info: {
            id: 'msg_ok',
            sessionID: 'ses_source',
            role: 'user',
            time: { created: 10 },
          },
          parts: [
            {
              id: 'part_ok',
              sessionID: 'ses_source',
              messageID: 'msg_ok',
              type: 'text',
              text: 'first prompt',
            },
          ],
        },
        {
          info: {
            id: 'msg-1',
            sessionID: 'ses_source',
            role: 'user',
            time: { created: 20 },
          },
          parts: [
            {
              id: 'part_legacy',
              sessionID: 'ses_source',
              messageID: 'msg-1',
              type: 'text',
              text: 'legacy prompt',
            },
          ],
        },
        {
          info: {
            id: 'msg_reply',
            sessionID: 'ses_source',
            role: 'assistant',
            time: { created: 30, completed: 30 },
            parentID: 'msg-1',
            modelID: 'test/model',
            providerID: 'kilo',
          },
          parts: [
            {
              id: 'part_reply',
              sessionID: 'ses_source',
              messageID: 'msg_reply',
              type: 'text',
              text: 'answer',
            },
          ],
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(snapshot))
    );
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));

    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_source',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });

    await registerDestination(destination.sessionId, destination.kiloSessionId);
    const page = await stub.getSessionMessagesPage({});
    expect(page?.messages.map(item => item.message.id)).toEqual(['msg_ok', 'msg__1', 'msg_reply']);
    expect(
      page?.messages.map(item => item.message.text ?? item.message.content?.[0]?.text)
    ).toEqual(['first prompt', 'legacy prompt', 'answer']);
    expect(page?.messages[2]?.parentID).toBe('msg__1');
  });

  it('does not mark a copy complete when a source row cannot be read', async () => {
    const snapshot = {
      info: { id: 'ses_source', time: { created: 1, updated: 5 } },
      messages: [
        {
          info: {
            id: 'msg_valid',
            sessionID: 'ses_source',
            role: 'user',
            time: { created: 5 },
          },
          parts: [
            {
              id: 'part_valid',
              sessionID: 'ses_source',
              messageID: 'msg_valid',
              type: 'text',
              text: 'recovered',
            },
          ],
        },
      ],
    };
    const fetchMock = vi.fn(async () =>
      Response.json(
        fetchMock.mock.calls.length === 1 ? { info: {}, messages: [{}], sessionDiff: [] } : snapshot
      )
    );
    vi.stubGlobal('fetch', fetchMock);
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));

    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_source',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: false, error: 'session_clone_invalid_source' });

    // The failed attempt wrote no completion marker, so the retry copies the source.
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_source',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: true });
    await registerDestination(destination.sessionId, destination.kiloSessionId);
    const page = await stub.getSessionMessagesPage({});
    expect(page?.messages.map(item => item.message.id)).toEqual(['msg_valid']);
    expect(page?.messages[0]?.message.text).toBe('recovered');
  });

  it('fails an empty legacy clone source instead of reporting a successful copy', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ info: {}, messages: [], sessionDiff: [] }))
    );
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_empty',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: false, error: 'session_clone_source_empty' });
  });

  it('reports a denied source instead of seeding an empty destination', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 403 }))
    );
    const destination = destinationId();
    const stub = sessions.getByName(sessionDoName(USER_ID, destination.sessionId));
    await expect(
      stub.seedClonedHistory({
        destinationKiloSessionId: destination.kiloSessionId,
        sourceKiloSessionId: 'ses_denied',
        directory: '/workspace/app',
        userId: USER_ID,
        organizationId: null,
      })
    ).resolves.toEqual({ success: false, error: 'session_clone_denied' });
  });
});
