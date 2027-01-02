import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';

import { deleteRoute, readRoute } from '../../src/control-plane/sandbox/routes.js';

import { events } from '../../src/control-plane/session/sqlite-schema.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';

import { createFakeProvider } from './helpers/fake-provider.js';

import { awaitFrame, connectAndHello, installSandbox } from './helpers/sandbox-fixture.js';
import { worktreeChangesContext } from '../../src/sandbox-session/worktree-changes.js';

import { waitFor } from './wait-for.js';

import {
  USER_ID,
  kiloSessionId,
  markRouteReady,
  metadata,
  newSessionId,
  replySnapshot,
  sandboxes,
  sessions,
  settleCaptures,
  startSessionWithSandbox,
} from './helpers/control-plane-worktree-changes-test-helpers.js';
describe('control-plane worktree changes (B10)', () => {
  it.each([false, true])('gates git operations on wrapper support: %s', async supportsGit => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_git_support', {
      worktreeGit: supportsGit,
    });
    const operation = stub.worktreeGit({
      session: {
        sessionId: newSessionId(),
        kiloSessionId: kiloSessionId(),
        directory: '/workspace/x',
      },
      payload: { operation: 'sync' },
    });
    if (supportsGit) {
      const frame = await awaitFrame(wrapper, 'worktree.git');
      const result = {
        status: 'refused',
        operation: 'sync',
        branch: 'feat/test',
        reason: 'turn_running',
        message: 'A turn is running.',
      };
      wrapper.send({ type: 'worktree.result', requestId: frame.requestId, ok: true, result });
      await expect(operation).resolves.toEqual({ ok: true, result });
    } else {
      await expect(operation).resolves.toMatchObject({
        ok: false,
        error: { code: 'wrapper_upgrade_required', retryable: false },
      });
      expect(await wrapper.next(25)).toBeNull();
    }
    wrapper.close();
  });

  it.each(['changes', 'file', 'recovery', 'refresh'] as const)(
    'deduplicates %s readers and removes their subscription on worktree deletion',
    async operation => {
      const sessionId = newSessionId();
      const worktreeId = `worktree_${crypto.randomUUID()}`;
      const sandboxId = await generateSandboxId(sessionId);
      const sandbox = await installSandbox(sandboxId, createFakeProvider());
      const context = worktreeChangesContext(
        metadata({ sessionId, sandboxId, worktreeId, kiloSessionId: kiloSessionId() }),
        '/workspace/shared'
      );
      if (!context) throw new Error('Missing worktree context');
      const read = () => {
        switch (operation) {
          case 'changes':
            return sandbox.getWorktreeChanges({ context });
          case 'file':
            return sandbox.getWorktreeFile({ context }, { path: 'saved.txt', expectedRevision: 1 });
          case 'recovery':
            return sandbox.getWorktreeRecovery({ context });
          case 'refresh':
            return sandbox.refreshWorktreeChanges({ context });
        }
      };
      await read();
      await read();
      await runInDurableObject(sandbox, (_instance, state) => {
        expect(
          Array.from(
            state.storage.kv.list({ prefix: `worktree_changes/${worktreeId}/subscribers/` })
          )
        ).toEqual([[`worktree_changes/${worktreeId}/subscribers/${sessionId}`, sessionId]]);
      });
      await sandbox.deleteWorktreeResources({
        worktreeId,
        kiloUserId: USER_ID,
        location: { sandboxId, provider: 'cloudflare-containers' },
        sessionIds: [context.session.kiloSessionId],
      });
      await read();
      await runInDurableObject(sandbox, (_instance, state) => {
        expect(
          Array.from(state.storage.kv.list({ prefix: `worktree_changes/${worktreeId}/` }))
        ).toEqual([]);
      });
    }
  );

  it('notifies a historical sibling reader after route loss and sandbox DO eviction', async () => {
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({ sessionId, sandboxId, provider, worktreeId });
    const second = await startSessionWithSandbox({
      sessionId: siblingId,
      sandboxId,
      provider,
      worktreeId,
    });
    const sandbox = sandboxes.getByName(sandboxId);
    const initialWrapper = await connectAndHello(provider, sandboxId, 'wr_before_eviction');
    await markRouteReady(first, initialWrapper, sessionId);
    await markRouteReady(second, initialWrapper, siblingId);
    await settleCaptures(initialWrapper);
    initialWrapper.close();
    await waitFor(async () =>
      expect((await sandbox.getAllocationState()).kind).toBe('disconnected')
    );
    await runInDurableObject(sandbox, async (_instance, state) => {
      await deleteRoute(drizzle(state.storage), state.storage.kv, sessionId);
    });
    const saved = await first.getWorktreeChanges();
    expect(saved.snapshot).not.toBeNull();
    await evictDurableObject(sandbox);
    await installSandbox(sandboxId, provider);
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_after_eviction');
    await settleCaptures(wrapper);
    const response = await first.fetch(
      new Request('https://session.test/stream', { headers: { Upgrade: 'websocket' } })
    );
    const observer = response.webSocket;
    if (!observer) throw new Error('Missing historical reader stream');
    observer.accept();
    const observed: Array<{ streamEventType: string; data: { revision?: number } }> = [];
    observer.addEventListener('message', event => {
      observed.push(JSON.parse(String(event.data)));
    });

    const refresh = second.refreshWorktreeChanges();
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    replySnapshot(wrapper, frame);
    await expect(refresh).resolves.toMatchObject({
      status: 'refreshed',
      snapshot: { revision: frame.payload.revision },
    });
    await waitFor(() =>
      expect(observed).toContainEqual(
        expect.objectContaining({
          streamEventType: 'cloud.worktree.changes.ready',
          data: { revision: frame.payload.revision },
        })
      )
    );
    await runInDurableObject(sandbox, async (_instance, state) => {
      expect(await readRoute(drizzle(state.storage), sessionId)).toBeNull();
    });
    observer.close();
    wrapper.close();
  }, 15_000);

  it('stops notifying a reader after its session is deleted', async () => {
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({ sessionId, sandboxId, provider, worktreeId });
    const second = await startSessionWithSandbox({
      sessionId: siblingId,
      sandboxId,
      provider,
      worktreeId,
    });
    const sandbox = sandboxes.getByName(sandboxId);
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_deleted_reader');
    await markRouteReady(first, wrapper, sessionId);
    await markRouteReady(second, wrapper, siblingId);
    await settleCaptures(wrapper);
    await first.getWorktreeChanges();
    const subscriberKey = `worktree_changes/${worktreeId}/subscribers/${sessionId}`;
    const subscribed = () =>
      runInDurableObject(
        sandbox,
        (_instance, state) => state.storage.kv.get(subscriberKey) !== undefined
      );
    expect(await subscribed()).toBe(true);

    await first.deleteSession();
    const refresh = second.refreshWorktreeChanges();
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    replySnapshot(wrapper, frame);
    await expect(refresh).resolves.toMatchObject({ status: 'refreshed' });

    await waitFor(async () => expect(await subscribed()).toBe(false));
    wrapper.close();
  }, 15_000);

  it('promotes newer historical sibling captures with lower revisions and rejects older seeds after eviction', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+older\n',
      savedRevision: 9,
      savedCapturedAt: '2026-01-01T00:00:00.000Z',
    });
    await expect(first.getWorktreeChanges()).resolves.toMatchObject({ snapshot: { revision: 9 } });
    await evictDurableObject(sandboxes.getByName(sandboxId));
    const second = await startSessionWithSandbox({
      sessionId: newSessionId(),
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+newer\n',
      savedRevision: 2,
      savedCapturedAt: '2026-01-02T00:00:00.000Z',
    });
    const promoted = await second.getWorktreeChanges();
    expect(promoted).toMatchObject({
      snapshot: { revision: 10, files: [{ path: 'lost.txt', revision: 10 }] },
    });
    for (const stub of [first, second]) {
      await expect(
        stub.getWorktreeFile({ path: 'lost.txt', expectedRevision: 10 })
      ).resolves.toMatchObject({
        status: 'available',
        file: { revision: 10, diff: { patch: '+newer\n' } },
      });
    }
    await expect(first.getWorktreeFile({ path: 'lost.txt', expectedRevision: 9 })).resolves.toEqual(
      {
        status: 'stale',
        currentRevision: 10,
      }
    );
    await evictDurableObject(sandboxes.getByName(sandboxId));
    const rebased = { snapshot: { ...promoted.snapshot, revision: 101 } };
    for (const savedCapturedAt of ['2026-01-01T12:00:00.000Z', '2026-01-02T00:00:00.000Z']) {
      const stale = await startSessionWithSandbox({
        sessionId: newSessionId(),
        sandboxId,
        provider,
        worktreeId,
        savedPatch: '+stale\n',
        savedRevision: 100,
        savedCapturedAt,
      });
      await expect(stale.getWorktreeChanges()).resolves.toEqual(rebased);
    }
    await expect(first.getWorktreeChanges()).resolves.toEqual(rebased);
  });

  it('fences captures superseded by migration and never overwrites a live snapshot with historical data', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+older\n',
      savedRevision: 9,
      savedCapturedAt: '2026-01-01T00:00:00.000Z',
    });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_migration');
    await markRouteReady(first, wrapper, sessionId);
    const pending = await awaitFrame(wrapper, 'worktree.snapshot');
    expect(pending.payload.revision).toBe(10);
    const second = await startSessionWithSandbox({
      sessionId: newSessionId(),
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+newer\n',
      savedRevision: 2,
      savedCapturedAt: '2026-01-02T00:00:00.000Z',
    });
    replySnapshot(wrapper, pending);
    await settleCaptures(wrapper);
    await expect(
      second.getWorktreeFile({ path: 'lost.txt', expectedRevision: 10 })
    ).resolves.toMatchObject({
      status: 'available',
      file: { diff: { patch: '+newer\n' } },
    });
    const refresh = first.refreshWorktreeChanges();
    const liveFrame = await awaitFrame(wrapper, 'worktree.snapshot');
    expect(liveFrame.payload.revision).toBe(11);
    replySnapshot(wrapper, liveFrame);
    const live = await refresh;
    expect(live).toMatchObject({ status: 'refreshed', snapshot: { revision: 11, files: [] } });
    wrapper.close();
    await waitFor(async () =>
      expect((await sandboxes.getByName(sandboxId).getAllocationState()).kind).toBe('disconnected')
    );
    await evictDurableObject(sandboxes.getByName(sandboxId));
    const stale = await startSessionWithSandbox({
      sessionId: newSessionId(),
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+historical\n',
      savedRevision: 999,
      savedCapturedAt: '2099-01-01T00:00:00.000Z',
    });
    await expect(stale.getWorktreeChanges()).resolves.toEqual({
      snapshot: { ...live.snapshot, revision: 1000 },
    });
    await expect(
      stale.getWorktreeFile({ path: 'lost.txt', expectedRevision: 999 })
    ).resolves.toEqual({
      status: 'no_longer_listed',
      currentRevision: 1000,
    });
  });

  it('advances shared revisions past rejected historical ready events without replacing saved files', async () => {
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+newer\n',
      savedRevision: 9,
      savedCapturedAt: '2026-01-02T00:00:00.000Z',
    });
    const historical = sessions.getByName(sessionDoName(USER_ID, siblingId));
    await historical.getSession();
    await runInDurableObject(historical, (_instance, state) => {
      const db = drizzle(state.storage);
      for (let revision = 1; revision <= 100; revision++) {
        db.insert(events)
          .values({
            execution_id: '',
            session_id: siblingId,
            stream_event_type: 'cloud.worktree.changes.ready',
            payload: JSON.stringify({ revision }),
            timestamp: revision,
            entity_id: `worktree-changes/${revision}`,
          })
          .run();
      }
    });
    await startSessionWithSandbox({
      sessionId: siblingId,
      sandboxId,
      provider,
      worktreeId,
      savedPatch: '+older\n',
      savedRevision: 100,
      savedCapturedAt: '2026-01-01T00:00:00.000Z',
    });
    await expect(historical.getWorktreeChanges()).resolves.toMatchObject({
      snapshot: { revision: 101, files: [{ path: 'lost.txt', revision: 9 }] },
    });
    await expect(
      historical.getWorktreeFile({ path: 'lost.txt', expectedRevision: 9 })
    ).resolves.toMatchObject({ file: { diff: { patch: '+newer\n' } } });
    await waitFor(async () => {
      const readyEvents = await runInDurableObject(historical, (_instance, state) =>
        drizzle(state.storage).select().from(events).all()
      );
      expect(readyEvents.filter(event => event.entity_id === 'worktree-changes/101')).toHaveLength(
        1
      );
    });

    const sandbox = sandboxes.getByName(sandboxId);
    await evictDurableObject(sandbox);
    await installSandbox(sandboxId, provider);
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_revision_floor');
    await markRouteReady(historical, wrapper, siblingId);
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    expect(frame.payload.revision).toBe(102);
    replySnapshot(wrapper, frame);
    await waitFor(async () =>
      expect((await first.getWorktreeChanges()).snapshot?.revision).toBe(102)
    );
    await waitFor(async () => {
      const readyEvents = await runInDurableObject(historical, (_instance, state) =>
        drizzle(state.storage).select().from(events).all()
      );
      expect(readyEvents.filter(event => event.entity_id === 'worktree-changes/102')).toHaveLength(
        1
      );
    });
    wrapper.close();
  });
});
