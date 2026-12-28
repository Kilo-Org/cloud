import { evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { drizzle as drizzleProxy } from 'drizzle-orm/pg-proxy';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  acceptMessages,
  QUEUED_MESSAGE_LIMIT,
  queueMessage,
  settleAcceptedUpTo,
  settleMessages,
} from '../../src/control-plane/session/messages.js';
import { controlPlaneMessages, events } from '../../src/control-plane/session/sqlite-schema.js';
import { logger } from '../../src/logger.js';
import {
  parseSessionMetadata,
  CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
  VERCEL_RUNTIME_RETIRED_MESSAGE,
  DEVCONTAINER_RETIRED_MESSAGE,
} from '../../src/persistence/session-metadata.js';
import { sessionDoName } from '../../src/session-identity.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { waitFor } from './wait-for.js';
import {
  ACCEPTED_BACKSTOP_MS,
  installPeer,
  isolatedSandboxId,
  messageStatus,
  NATIVE_KILO_TOKEN,
  newSessionId,
  promptPayload,
  QUEUED_BACKSTOP_MS,
  readAlarm,
  readMessageReason,
  registration,
  runSessionAlarm,
  seedMetadata,
  SESSION_OWNER_ID,
  sessions,
  setMessageTimes,
  setup,
} from './control-plane-session-v2.test-helpers.js';

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe('retired control-plane runtime recovery', () => {
  it.each(['unknown', 'ready'] as const)(
    'fails stored devcontainer work from a %s route before prepare or delivery and keeps Stop accessible',
    async routeState => {
      const sessionId = newSessionId();
      const sandboxId = `istd-${'a'.repeat(48)}`;
      const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const peer = new FakeSandboxPeer();
      await seedRegistration(stub, registration(sandboxId, sessionId));
      await installPeer(stub, peer);
      await runInDurableObject(stub, async (instance, state) => {
        const metadata = parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { userId: SESSION_OWNER_ID, sessionId },
          auth: { kilocodeToken: NATIVE_KILO_TOKEN },
          workspace: { sandboxId, devcontainerRequested: true },
          lifecycle: { version: 1, timestamp: 1 },
        });
        Object.assign(instance, { metadata });
        await state.storage.put('session_metadata', metadata);
        if (routeState === 'ready') {
          Object.assign(instance, { route: peer.view('ready') });
          await state.storage.put('control_plane_route', peer.view('ready'));
        }
      });
      const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      expect(await messageStatus(stub, messageId)).toBe('failed');
      expect(await readMessageReason(stub, messageId)).toBe(DEVCONTAINER_RETIRED_MESSAGE);
      expect(peer.prepareCalls).toEqual([]);
      expect(peer.deliverCalls).toEqual([]);
      await stub.stop();
      expect(peer.abortCalls).toEqual([sessionId]);
      expect((await stub.getMetadata())?.workspace?.devcontainerRequested).toBe(true);
    }
  );

  it.each([
    ['Cloudflare', { sandboxProvider: 'cloudflare' }, CLOUDFLARE_RUNTIME_RETIRED_MESSAGE],
    [
      'Vercel',
      {
        sandboxProvider: 'vercel',
        sandboxAllocation: 'vercel-small',
        sandboxProviderBinding: {
          kind: 'vercel',
          source: { kind: 'byoc', userId: SESSION_OWNER_ID, credentialId: 'credential-1' },
        },
      },
      VERCEL_RUNTIME_RETIRED_MESSAGE,
    ],
  ] as const)(
    'fails stored %s runtime work before prepare or delivery and keeps Stop accessible',
    async (_provider, storedWorkspace, retiredMessage) => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const peer = new FakeSandboxPeer();
      await seedRegistration(stub, registration(sandboxId, sessionId));
      await installPeer(stub, peer);
      await runInDurableObject(stub, async (instance, state) => {
        const metadata = parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { userId: SESSION_OWNER_ID, sessionId },
          auth: { kilocodeToken: NATIVE_KILO_TOKEN },
          workspace: { sandboxId, ...storedWorkspace },
          lifecycle: { version: 1, timestamp: 1 },
        });
        Object.assign(instance, { metadata });
        await state.storage.put('session_metadata', metadata);
      });
      const messageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
      await expect(stub.send(promptPayload(messageId))).resolves.toEqual({ type: 'ok' });
      expect(await messageStatus(stub, messageId)).toBe('failed');
      expect(await readMessageReason(stub, messageId)).toBe(retiredMessage);
      expect(peer.prepareCalls).toEqual([]);
      expect(peer.deliverCalls).toEqual([]);
      await stub.stop();
      expect(peer.abortCalls).toEqual([sessionId]);
    }
  );

  it.each(['prepare', 'deliver', 'recover', 'accepted-only'] as const)(
    'settles persisted accepted Cloudflare runtime work through %s without changing terminal messages',
    async path => {
      const sessionId = newSessionId();
      const sandboxId = isolatedSandboxId();
      const stub = sessions.getByName(sessionDoName(SESSION_OWNER_ID, sessionId));
      const peer = new FakeSandboxPeer();
      await seedRegistration(stub, registration(sandboxId, sessionId));
      const now = Date.now();
      const rows = (['accepted', 'completed', 'failed', 'cancelled'] as const).map(state => ({
        message_id: state,
        intent: JSON.stringify(promptPayload(state)),
        state,
        created_at: now,
        accepted_at: now,
        settled_at: state === 'accepted' ? null : now,
        reason:
          state === 'failed' ? 'original failure' : state === 'cancelled' ? 'interrupted' : null,
      }));
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.put(
          'session_metadata',
          parseSessionMetadata({
            metadataSchemaVersion: 2,
            identity: { userId: SESSION_OWNER_ID, sessionId },
            auth: { kilocodeToken: NATIVE_KILO_TOKEN },
            workspace: { sandboxId, sandboxProvider: 'cloudflare' },
            lifecycle: { version: 1, timestamp: 1 },
          })
        );
        await state.storage.put(
          'control_plane_route',
          path === 'prepare' ? { state: 'unknown' } : peer.view('ready')
        );
        const db = drizzle(state.storage);
        db.insert(controlPlaneMessages).values(rows).run();
        if (path !== 'accepted-only') {
          db.insert(controlPlaneMessages)
            .values({
              message_id: 'queued',
              intent: JSON.stringify(promptPayload('queued')),
              state: 'queued',
              created_at: now,
            })
            .run();
        }
        if (path === 'recover' || path === 'accepted-only') {
          await state.storage.put('control_plane_transport_recovery_at', now - 1);
        }
      });
      await evictAllDurableObjects();
      await installPeer(stub, peer);
      expect(await messageStatus(stub, 'accepted')).toBe('running');
      if (path === 'recover' || path === 'accepted-only') {
        await runSessionAlarm(stub);
      } else {
        await stub.send(promptPayload('queued'));
      }

      expect(await messageStatus(stub, 'accepted')).toBe('failed');
      expect(await readMessageReason(stub, 'accepted')).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);
      const settled = await runInDurableObject(stub, (_instance, state) =>
        drizzle(state.storage).select().from(controlPlaneMessages).all()
      );
      expect(settled.find(row => row.message_id === 'accepted')).toMatchObject({
        state: 'failed',
        accepted_at: now,
        settled_at: expect.any(Number),
        reason: CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
      });
      for (const row of rows.filter(row => row.state !== 'accepted')) {
        expect(settled.find(stored => stored.message_id === row.message_id)).toMatchObject(row);
      }
      if (path !== 'accepted-only') {
        expect(await messageStatus(stub, 'queued')).toBe('failed');
        expect(await readMessageReason(stub, 'queued')).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);
      }
      expect(await readAlarm(stub)).toBeNull();
      expect(peer.prepareCalls).toEqual([]);
      expect(peer.deliverCalls).toEqual([]);
      expect(peer.statusCalls).toEqual([]);
      await expect(stub.stop()).resolves.toEqual({ interrupted: false });
      expect(peer.abortCalls).toEqual([sessionId]);
      await runSessionAlarm(stub);
      await expect(
        runInDurableObject(stub, (_instance, state) =>
          drizzle(state.storage).select().from(controlPlaneMessages).all()
        )
      ).resolves.toEqual(settled);
    }
  );
});

describe('SandboxSessionV2 message reducer', () => {
  it('keeps queued admission idempotent and terminal ids final', () => {
    const intent = promptPayload('m1');
    const first = queueMessage([], intent, 1);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]?.state).toBe('queued');
    const replay = queueMessage(first.messages, intent, 2);
    expect(replay.changed).toHaveLength(0);
    expect(replay.messages).toHaveLength(1);
    const settled = settleMessages(replay.messages, ['m1'], 'completed', undefined, 3);
    const late = queueMessage(settled.messages, intent, 4);
    expect(late.changed).toHaveLength(0);
    expect(late.messages[0]?.state).toBe('completed');
  });

  it('settles only accepted messages up to lastMessageId', () => {
    let state = queueMessage([], promptPayload('m1'), 1).messages;
    state = queueMessage(state, promptPayload('m2'), 2).messages;
    state = acceptMessages(state, ['m1', 'm2'], 3).messages;
    const settled = settleAcceptedUpTo(state, 'm1', 'completed', undefined, 4);
    expect(settled.messages.map(message => message.state)).toEqual(['completed', 'accepted']);
  });

  it('ignores an outcome naming a message that is not accepted', () => {
    let state = queueMessage([], promptPayload('m1'), 1).messages;
    state = queueMessage(state, promptPayload('m2'), 2).messages;
    state = acceptMessages(state, ['m2'], 3).messages;
    state = settleMessages(state, ['m1'], 'cancelled', 'interrupted', 4).messages;
    const late = settleAcceptedUpTo(state, 'm1', 'cancelled', 'interrupted', 5);
    expect(late.changed).toHaveLength(0);
    expect(late.messages.map(message => message.state)).toEqual(['cancelled', 'accepted']);
  });
});

describe('SandboxSessionV2 message flow (fake sandbox peer)', () => {
  it('queues on send and accepts when ready delivers', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await messageStatus(stub, 'm1')).toBe('queued');
    expect(await readAlarm(stub)).not.toBeNull();

    peer.prepareView = peer.view('ready');
    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(1);
    expect(peer.deliverCalls[0]?.messages).toHaveLength(1);
  });

  it('records the alarm write with the object and the chosen instant', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    const scheduled = vi.spyOn(logger, 'withFields');

    await stub.send(promptPayload('m1'));

    const armed = await readAlarm(stub);
    expect(armed).not.toBeNull();
    const lines = scheduled.mock.calls
      .map(([fields]) => fields)
      .filter(fields => fields.diagnosticEvent === 'alarm_schedule');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.at(-1)).toMatchObject({
      entrypoint: 'SandboxSession',
      objectName: sessionId,
      source: 'arm',
      alarmAt: armed,
    });
  });

  it('accepts a control send within the queued bound', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');

    await expect(stub.send(promptPayload('m1'))).resolves.toEqual({ type: 'ok' });
    expect(await messageStatus(stub, 'm1')).toBe('queued');
  });

  it('refuses a control send over the queued bound and keeps the queued messages', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');

    for (let index = 0; index < QUEUED_MESSAGE_LIMIT; index += 1) {
      await expect(stub.send(promptPayload(`m${index}`))).resolves.toEqual({ type: 'ok' });
    }
    await expect(stub.send(promptPayload('overflow'))).resolves.toEqual({ type: 'queue-full' });

    for (let index = 0; index < QUEUED_MESSAGE_LIMIT; index += 1) {
      expect(await messageStatus(stub, `m${index}`)).toBe('queued');
    }
    expect(await messageStatus(stub, 'overflow')).toBeNull();
  });

  it('retries delivery on the next route notification after a not_ready write', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    peer.deliverResults = ['not_ready', 'sent'];
    await stub.send(promptPayload('m1'));
    // The ready view after `not_ready` is stored, not re-delivered from `send`.
    expect(peer.deliverCalls).toHaveLength(1);
    expect(await messageStatus(stub, 'm1')).toBe('queued');

    await stub.onRoute({ state: 'ready', attemptId: peer.attemptId });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    expect(peer.deliverCalls).toHaveLength(2);
    expect(peer.prepareCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('delivers a new message after a lost ready notification without waiting for the backstop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    // Delivered straight from the prepare view; the remaining alarm is the
    // accepted no-outcome backstop, not a wait for route readiness.
    expect(await messageStatus(stub, 'm1')).toBe('running');
    expect(peer.deliverCalls).toHaveLength(1);
  });

  it('joins a follow-up message to the outcome boundary', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm2' });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('completed'));
    expect(await messageStatus(stub, 'm2')).toBe('completed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('keeps a completed turn observation as the workspace branch', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId);

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/switched', branchRepoFullName: 'acme/widgets' }
    );

    const metadata = await stub.getMetadata();
    expect(metadata?.workspace?.observedBranchName).toBe('feature/switched');
    // The admission branch stays the only input to the main/master guard.
    expect(metadata?.repository?.upstreamBranch).toBeUndefined();
  });

  it('clears the observation when the agent switches back to the configured branch', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId);

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/switched', branchRepoFullName: 'acme/widgets' }
    );
    expect((await stub.getMetadata())?.workspace?.observedBranchName).toBe('feature/switched');
    expect(
      await runInDurableObject(
        stub,
        instance =>
          (
            instance as unknown as {
              registration: { spec: { branch?: string; branchMode?: string } };
            }
          ).registration.spec
      )
    ).toMatchObject({ branch: 'feature/switched', branchMode: 'observed' });

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'kilo/generated', branchRepoFullName: 'acme/widgets' }
    );

    expect((await stub.getMetadata())?.workspace?.observedBranchName).toBeUndefined();
    const spec = await runInDurableObject(
      stub,
      instance =>
        (
          instance as unknown as {
            registration: { spec: { branch?: string; branchMode?: string } };
          }
        ).registration.spec
    );
    expect(spec.branch).toBe('kilo/generated');
    // The single-repository session keeps its generated branch in branchName,
    // so the restored checkout must use working mode or a cold resume would
    // require a pushed branch.
    expect(spec.branchMode).toBe('working');
  });

  it('keeps a switched-back branch observed when no configured branch exists', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId, {}, {});

    // A first-turn switch to X is the first observation, not a known default.
    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/first', branchRepoFullName: 'acme/widgets' }
    );
    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/second', branchRepoFullName: 'acme/widgets' }
    );
    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/first', branchRepoFullName: 'acme/widgets' }
    );

    const metadata = await stub.getMetadata();
    expect(metadata?.workspace?.observedBranchName).toBe('feature/first');
    expect(metadata?.workspace).not.toHaveProperty('defaultBranchName');
    const spec = await runInDurableObject(
      stub,
      instance =>
        (
          instance as unknown as {
            registration: { spec: { branch?: string; branchMode?: string } };
          }
        ).registration.spec
    );
    expect(spec.branch).toBe('feature/first');
    expect(spec.branchMode).toBe('observed');
  });

  it('keeps the newer branch in the rows when two adoptions race', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId);
    const writes: string[] = [];
    const firstStarted = Promise.withResolvers<void>();
    const firstGate = Promise.withResolvers<void>();
    getPgDb.mockReturnValue(
      drizzleProxy(async (sql, params) => {
        if (/update\s+"?cli_sessions_v2"?/i.test(sql)) {
          const branch = params[0] as string;
          if (branch === 'feature/first') {
            firstStarted.resolve();
            await firstGate.promise;
          }
          writes.push(branch);
        }
        return { rows: [] };
      })
    );

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/first', branchRepoFullName: 'acme/widgets' }
    );
    await firstStarted.promise;
    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/second', branchRepoFullName: 'acme/widgets' }
    );
    await new Promise(resolve => setTimeout(resolve, 100));
    // The second adoption is queued behind the first mirror, so the older
    // branch cannot land after the newer one.
    expect(writes).toEqual([]);
    firstGate.resolve();
    await waitFor(async () => expect(writes).toEqual(['feature/first', 'feature/second']));
  });

  it('publishes the observed branch to the browser after the turn settles', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId);
    const publish = vi.fn(async () => undefined);
    await runInDurableObject(stub, instance => {
      instance.env.SESSION_INGEST = { publishCloudAgentSessionStatus: publish } as never;
    });

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'feature/switched', branchRepoFullName: 'acme/widgets' }
    );

    await waitFor(async () => expect(publish).toHaveBeenCalled());
    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'idle', gitBranch: 'feature/switched' })
    );
  });

  it('leaves a stacked workspace working branch unchanged by an observation', async () => {
    const { sessionId, stub } = await setup();
    await seedMetadata(stub, sessionId, { baseBranch: 'release/1' });

    await stub.onOutcome(
      { sessionId, status: 'completed', lastMessageId: 'm1' },
      { branch: 'release/1', branchRepoFullName: 'acme/widgets' }
    );

    expect((await stub.getMetadata())?.workspace?.observedBranchName).toBeUndefined();
  });

  it('leaves a later accepted message untouched by an earlier outcome boundary', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await stub.send(promptPayload('m2'));
    await waitFor(async () => expect(await messageStatus(stub, 'm2')).toBe('running'));

    await stub.onOutcome({ sessionId, status: 'completed', lastMessageId: 'm1' });
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('completed'));
    expect(await messageStatus(stub, 'm2')).toBe('running');
  });

  it('fails queued and accepted messages on a failed route', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

    peer.prepareView = peer.view('preparing');
    await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
    await stub.send(promptPayload('m2'));
    expect(await messageStatus(stub, 'm2')).toBe('queued');

    peer.prepareView = {
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    };
    await stub.onRoute({
      state: 'failed',
      attemptId: peer.attemptId,
      reason: 'workspace_setup_failed',
    });
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await messageStatus(stub, 'm2')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it.each(['connection_lost', 'billing_blocked'] as const)(
    'fails accepted and re-prepares queued messages on a %s lost route',
    async reason => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view('ready');
      await stub.send(promptPayload('m1'));
      await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));

      peer.prepareView = peer.view('preparing');
      await stub.onRoute({ state: 'preparing', attemptId: peer.attemptId });
      await stub.send(promptPayload('m2'));
      const preparesBefore = peer.prepareCalls.length;

      const oldAttempt = peer.attemptId;
      peer.status = async input => ({
        sessionId: input.sessionId,
        view: { state: 'unknown' },
        workspacePreparing: false,
        workspaceStopEpoch: 0,
        workspaceStopAt: 0,
      });
      peer.attemptId = crypto.randomUUID();
      peer.prepareView = peer.view('preparing');
      const billingFailure =
        reason === 'billing_blocked'
          ? {
              code: 'INSUFFICIENT_CREDITS' as const,
              payer: { type: 'user' as const, id: SESSION_OWNER_ID },
              retryable: true,
              remainingMicrodollars: 4_000_000,
              minimumRequiredMicrodollars: 5_000_000,
            }
          : undefined;
      await stub.onRoute({ state: 'lost', attemptId: oldAttempt, reason, billingFailure });
      expect(await messageStatus(stub, 'm1')).toBe('failed');
      expect(await messageStatus(stub, 'm2')).toBe('queued');
      expect(peer.prepareCalls.length).toBeGreaterThan(preparesBefore);
      const saved = await runInDurableObject(stub, async (_instance, state) => {
        const db = drizzle(state.storage, { logger: false });
        const [message] = await db
          .select()
          .from(controlPlaneMessages)
          .where(eq(controlPlaneMessages.message_id, 'm1'));
        return message;
      });
      expect(saved.reason).toBe(reason);
      expect(
        saved.billing_failure === null ? undefined : JSON.parse(saved.billing_failure)
      ).toEqual(billingFailure);
    }
  );

  it.each(['failed', 'lost'] as const)(
    'persists and replays billing details from a %s route, then recovers',
    async state => {
      const { stub, peer } = await setup();
      peer.prepareView = peer.view(state === 'lost' ? 'ready' : 'preparing');
      await stub.send(promptPayload('billing-message'));
      if (state === 'lost')
        await waitFor(async () =>
          expect(await messageStatus(stub, 'billing-message')).toBe('running')
        );
      const billingFailure = {
        code: 'INSUFFICIENT_CREDITS' as const,
        payer: { type: 'user' as const, id: SESSION_OWNER_ID },
        retryable: true,
        remainingMicrodollars: 4_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      };
      if (state === 'failed')
        peer.prepareView = {
          state,
          attemptId: peer.attemptId,
          reason: 'billing_blocked',
          billingFailure,
        };
      await stub.onRoute({
        state,
        attemptId: peer.attemptId,
        reason: 'billing_blocked',
        billingFailure,
      });
      expect(await messageStatus(stub, 'billing-message')).toBe('failed');
      expect(await readMessageReason(stub, 'billing-message')).toBe('billing_blocked');
      await evictAllDurableObjects();
      await installPeer(stub, peer);
      const saved = await runInDurableObject(stub, async (_instance, durableState) => {
        const db = drizzle(durableState.storage, { logger: false });
        const [message] = await db
          .select()
          .from(controlPlaneMessages)
          .where(eq(controlPlaneMessages.message_id, 'billing-message'));
        const terminal = await db
          .select()
          .from(events)
          .where(eq(events.stream_event_type, 'cloud.message.failed'));
        return { message, terminal };
      });
      expect(JSON.parse(saved.message.billing_failure ?? 'null')).toEqual(billingFailure);
      expect(saved.terminal.map(event => JSON.parse(event.payload))).toContainEqual(
        expect.objectContaining({
          messageId: 'billing-message',
          reason: 'billing_blocked',
          billingFailure,
        })
      );

      peer.attemptId = crypto.randomUUID();
      peer.prepareView = peer.view('ready');
      await stub.send(promptPayload('recovered-message'));
      await waitFor(async () =>
        expect(await messageStatus(stub, 'recovered-message')).toBe('running')
      );
      expect(await messageStatus(stub, 'billing-message')).toBe('failed');
    }
  );

  it('fails a queued message on the backstop and clears the alarm', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await readAlarm(stub)).not.toBeNull();
    await setMessageTimes(stub, 'm1', { created_at: Date.now() - QUEUED_BACKSTOP_MS - 1 });

    await runSessionAlarm(stub);
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('fails an accepted message on the backstop', async () => {
    const { stub, peer } = await setup();
    peer.prepareView = peer.view('ready');
    await stub.send(promptPayload('m1'));
    await waitFor(async () => expect(await messageStatus(stub, 'm1')).toBe('running'));
    await setMessageTimes(stub, 'm1', { accepted_at: Date.now() - ACCEPTED_BACKSTOP_MS - 1 });

    await runSessionAlarm(stub);
    expect(await messageStatus(stub, 'm1')).toBe('failed');
    expect(await readAlarm(stub)).toBeNull();
  });

  it('stops the whole workspace when its preparation is cancelled', async () => {
    const { sessionId, stub, peer } = await setup();
    peer.prepareView = peer.view('preparing');
    await stub.send(promptPayload('m1'));
    expect(await readAlarm(stub)).not.toBeNull();

    await stub.stop();
    expect(await messageStatus(stub, 'm1')).toBe('interrupted');
    expect(await readAlarm(stub)).toBeNull();
    expect(peer.cancelWorkspaceCalls).toEqual([{ sessionId, requestedAt: expect.any(Number) }]);
    expect(peer.abortCalls).toEqual([]);
    await expect(stub.getSession()).resolves.toMatchObject({
      type: 'found',
      route: { state: 'unknown' },
    });
  });
});
