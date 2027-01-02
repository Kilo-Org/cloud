import { evictDurableObject, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { describe, expect, it } from 'vitest';

import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { events } from '../../src/control-plane/session/sqlite-schema.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import { sessionDoName } from '../../src/session-identity.js';

import { createFakeProvider } from './helpers/fake-provider.js';

import { awaitFrame, connectAndHello, installSandbox } from './helpers/sandbox-fixture.js';
import {
  WORKTREE_CHANGES_KEY,
  WORKTREE_FILE_PREFIX,
  worktreeChangesContext,
  WORKTREE_RECOVERY_KEY,
} from '../../src/sandbox-session/worktree-changes.js';
import { MAX_WORKTREE_CHANGES_BYTES } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import { waitFor } from './wait-for.js';
import { setTimers } from './helpers/sandbox-seams.js';
import {
  ORG_ID,
  SNAPSHOT_SUMMARY,
  USER_ID,
  drain,
  kiloSessionId,
  markRouteReady,
  messageId,
  metadata,
  newSessionId,
  promptPayload,
  replySnapshot,
  sandboxes,
  sessions,
  settleCaptures,
  snapshotReply,
  startSessionWithSandbox,
} from './helpers/control-plane-worktree-changes-test-helpers.js';

describe('control-plane worktree changes (B10) (part 2)', () => {
  it('coalesces concurrent sibling captures with a trailing capture and monotonic revisions', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sandbox = await installSandbox(sandboxId, provider);
    await sandbox.ensureAllocation({
      provider: 'cloudflare-containers',
      allocationName: sandboxId,
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_concurrent');
    const context = worktreeChangesContext(
      metadata({
        sessionId,
        sandboxId,
        kiloSessionId: kiloSessionId(),
        worktreeId: `worktree_${crypto.randomUUID()}`,
      }),
      '/workspace/shared'
    );
    if (!context) throw new Error('Missing worktree context');
    const first = sandbox.refreshWorktreeChanges({ context });
    const initial = await awaitFrame(wrapper, 'worktree.snapshot');
    const siblingId = newSessionId();
    const second = sandbox.refreshWorktreeChanges({
      context: { ...context, session: { ...context.session, sessionId: siblingId } },
    });
    await sandbox.getAllocationState();
    replySnapshot(wrapper, initial);
    const trailing = await awaitFrame(wrapper, 'worktree.snapshot');
    expect(trailing.session.sessionId).toBe(siblingId);
    expect(trailing.payload.revision).toBeGreaterThan(initial.payload.revision);
    replySnapshot(wrapper, trailing);
    const results = await Promise.all([first, second]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0]).toMatchObject({
      status: 'refreshed',
      snapshot: { revision: trailing.payload.revision },
    });

    const late = sandbox.refreshWorktreeChanges({ context });
    const lateFrame = await awaitFrame(wrapper, 'worktree.snapshot');
    await runInDurableObject(sandbox, (_instance, state) => {
      state.storage.kv.put(`worktree_deletion/${context.worktreeId}`, {
        completed: false,
      });
    });
    replySnapshot(wrapper, lateFrame);
    await expect(late).resolves.toMatchObject({
      status: 'offline',
      snapshot: { revision: trailing.payload.revision },
    });
    wrapper.close();
  });
  it('shares captures and saved file data between sibling chats without leaking to another worktree', async () => {
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sessionId = newSessionId();
    const siblingId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const first = await startSessionWithSandbox({ sessionId, sandboxId, provider, worktreeId });
    const second = await startSessionWithSandbox({
      sessionId: siblingId,
      sandboxId,
      provider,
      worktreeId,
    });
    const other = await startSessionWithSandbox({
      sessionId: newSessionId(),
      sandboxId,
      provider,
      worktreeId: `worktree_${crypto.randomUUID()}`,
    });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_siblings');
    await markRouteReady(first, wrapper, sessionId);
    await markRouteReady(second, wrapper, siblingId);
    await settleCaptures(wrapper);
    const response = await second.fetch(
      new Request('https://session.test/stream', { headers: { Upgrade: 'websocket' } })
    );
    const observer = response.webSocket;
    if (!observer) throw new Error('Missing sibling stream');
    observer.accept();
    const observed: Array<{ streamEventType: string; data: { revision?: number } }> = [];
    observer.addEventListener('message', event => {
      observed.push(JSON.parse(String(event.data)));
    });

    async function capture(
      stub: DurableObjectStub<SandboxSessionV2>,
      text: string,
      outcomeSessionId?: string
    ) {
      const refresh = outcomeSessionId === undefined ? stub.refreshWorktreeChanges() : undefined;
      if (outcomeSessionId) {
        await stub.onOutcome({
          sessionId: outcomeSessionId,
          status: 'completed',
          lastMessageId: messageId(),
        });
      }
      const frame = await awaitFrame(wrapper, 'worktree.snapshot');
      const revision = frame.payload.revision;
      const result = snapshotReply(
        revision,
        frame.payload.baseRef ?? SNAPSHOT_SUMMARY.comparison.baseRef
      );
      const file = {
        path: 'shared.txt',
        status: 'added',
        additions: 1,
        deletions: 0,
        tracked: false,
        binary: false,
        countsComplete: true,
      } as const;
      const record = {
        schemaVersion: 1,
        revision,
        path: file.path,
        diff: { status: 'available', patch: `+${text}\n` },
        content: { status: 'available', source: 'current', text },
      } as const;
      wrapper.send({
        type: 'worktree.result',
        requestId: frame.requestId,
        ok: true,
        result: { summary: { ...result.summary, files: [file] }, files: [record] },
      });
      if (refresh)
        await expect(refresh).resolves.toMatchObject({
          status: 'refreshed',
          snapshot: { revision },
        });
      await waitFor(async () =>
        expect((await stub.getWorktreeChanges()).snapshot?.revision).toBe(revision)
      );
      return revision;
    }

    const revision = await capture(first, 'from first');
    await waitFor(() =>
      expect(observed).toContainEqual(
        expect.objectContaining({
          streamEventType: 'cloud.worktree.changes.ready',
          data: { revision },
        })
      )
    );
    await expect(second.getWorktreeChanges()).resolves.toEqual(await first.getWorktreeChanges());
    await expect(
      second.getWorktreeFile({ path: 'shared.txt', expectedRevision: revision })
    ).resolves.toMatchObject({
      status: 'available',
      file: { content: { text: 'from first' } },
    });
    const nextRevision = await capture(second, 'from sibling', siblingId);
    expect(nextRevision).toBeGreaterThan(revision);
    await second.onWorktreeChangesReady({ worktreeId, revision: nextRevision });
    await other.onWorktreeChangesReady({ worktreeId, revision: nextRevision });
    for (const stub of [first, second]) {
      await waitFor(async () => {
        const readyEvents = await runInDurableObject(stub, (_instance, state) =>
          drizzle(state.storage).select().from(events).all()
        );
        expect(
          readyEvents.filter(
            event =>
              event.stream_event_type === 'cloud.worktree.changes.ready' &&
              event.payload === JSON.stringify({ revision: nextRevision })
          )
        ).toHaveLength(1);
      });
    }
    const otherEvents = await runInDurableObject(other, (_instance, state) =>
      drizzle(state.storage).select().from(events).all()
    );
    expect(
      otherEvents.filter(event => event.stream_event_type === 'cloud.worktree.changes.ready')
    ).toEqual([]);
    await expect(
      first.getWorktreeFile({ path: 'shared.txt', expectedRevision: revision })
    ).resolves.toEqual({
      status: 'stale',
      currentRevision: nextRevision,
    });
    await expect(other.getWorktreeChanges()).resolves.toEqual({ snapshot: null });
    observer.close();
    wrapper.close();
    await waitFor(async () =>
      expect(await sandboxes.getByName(sandboxId).getAllocationState()).toMatchObject({
        kind: 'disconnected',
      })
    );
    const saved = await second.getWorktreeChanges();
    await evictDurableObject(sandboxes.getByName(sandboxId));
    await expect(first.refreshWorktreeChanges()).resolves.toEqual({ status: 'offline', ...saved });
    await expect(first.getWorktreeChanges()).resolves.toEqual(saved);
    await expect(
      first.getWorktreeFile({ path: 'shared.txt', expectedRevision: nextRevision })
    ).resolves.toMatchObject({
      status: 'available',
      file: { content: { text: 'from sibling' } },
    });
  }, 15_000);

  it('promotes a saved session snapshot to the shared owner before the wrapper connects', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const patch = '+saved\n';
    const first = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
      savedPatch: patch,
    });
    const sibling = await startSessionWithSandbox({
      sessionId: newSessionId(),
      sandboxId,
      provider,
      worktreeId,
    });
    await expect(sibling.getWorktreeChanges()).resolves.toEqual(await first.getWorktreeChanges());
    await expect(
      sibling.getWorktreeFile({ path: 'lost.txt', expectedRevision: 1 })
    ).resolves.toMatchObject({ status: 'available', file: { diff: { patch } } });
  });
  it('seeds scoped file identities and net recovery to a fresh shared owner', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const revision = 4;
    const scopes = ['uncommitted', 'against-base-branch'] as const;
    const recovery = {
      files: [{ path: 'same.txt', status: 'modified' as const, patch: 'net patch' }],
    };
    const first = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
      seed: storage => {
        storage.kv.put(WORKTREE_CHANGES_KEY, {
          ...SNAPSHOT_SUMMARY,
          revision,
          schemaVersion: 2,
          capturedAt: '2026-01-01T00:00:00.000Z',
          files: scopes.map(scope => ({
            path: 'same.txt',
            scope,
            status: 'modified' as const,
            additions: 1,
            deletions: 1,
            tracked: true,
            binary: false,
            countsComplete: true,
            revision,
          })),
        });
        for (const scope of scopes) {
          storage.kv.put(`${WORKTREE_FILE_PREFIX}${scope}\0same.txt`, {
            schemaVersion: 1,
            revision,
            path: 'same.txt',
            scope,
            diff: { status: 'available', patch: `${scope} patch` },
            content: { status: 'available', source: 'current', text: `${scope} content` },
          });
        }
        storage.kv.put(WORKTREE_RECOVERY_KEY, { revision, recovery });
      },
    });

    await expect(first.getWorktreeChanges()).resolves.toMatchObject({
      snapshot: { revision, files: scopes.map(scope => ({ path: 'same.txt', scope, revision })) },
    });
    await runInDurableObject(sandboxes.getByName(sandboxId), (_instance, state) => {
      const keys = [...state.storage.kv.list({ prefix: `worktree_changes/${worktreeId}/` })].map(
        ([key]) => key
      );
      for (const scope of scopes) {
        expect(keys).toContain(
          `worktree_changes/${worktreeId}/${WORKTREE_FILE_PREFIX}${scope}\0same.txt`
        );
      }
      expect(keys).toContain(`worktree_changes/${worktreeId}/${WORKTREE_RECOVERY_KEY}`);
    });
    for (const scope of scopes) {
      await expect(
        first.getWorktreeFile({ path: 'same.txt', scope, expectedRevision: revision })
      ).resolves.toMatchObject({
        status: 'available',
        file: { scope, content: { text: `${scope} content` } },
      });
    }
    // The net recovery is promoted through the same seed and reaches the wrapper unchanged.
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_scoped_recovery');
    const prepare = await awaitFrame(wrapper, 'session.prepare');
    expect(prepare.spec.worktreeRecovery).toEqual(recovery);
    wrapper.close();
  });
  it('carries saved DO patches through credential projection to session.prepare without consuming them', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const patch =
      'diff --git a/lost.txt b/lost.txt\nnew file mode 100644\n--- /dev/null\n+++ b/lost.txt\n@@ -0,0 +1 @@\n+lost\n';
    const stub = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      savedPatch: patch,
    });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_recovery');
    const frame = await awaitFrame(wrapper, 'session.prepare');
    expect(frame.spec.worktreeRecovery).toEqual({
      files: [{ path: 'lost.txt', status: 'added', patch }],
    });
    expect((await stub.getWorktreeChanges()).snapshot?.files[0]?.path).toBe('lost.txt');
    wrapper.send({ type: 'session.failed', sessionId, reason: 'workspace_setup_failed' });
    await waitFor(async () => {
      const session = await stub.getSession();
      expect(session.type === 'found' && session.route.state === 'failed').toBe(true);
    });
    await stub.send(promptPayload(messageId()));
    const replacement = await awaitFrame(wrapper, 'session.prepare');
    expect(replacement.spec.attemptId).not.toBe(frame.spec.attemptId);
    expect(replacement.spec.worktreeRecovery).toEqual(frame.spec.worktreeRecovery);
    expect((await stub.getWorktreeChanges()).snapshot?.files[0]?.path).toBe('lost.txt');
    wrapper.close();
  });
  it('forwards a snapshot request to the wrapper and returns its result', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_b10');

    const pending = stub.worktreeCapture({
      operation: 'snapshot',
      session: {
        sessionId: 'workspace_x',
        kiloSessionId: kiloSessionId(),
        directory: '/workspace/x',
      },
      payload: { revision: 9 },
    });
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    const result = snapshotReply(frame.payload.revision, 'refs/remotes/origin/main');
    wrapper.send({ type: 'worktree.result', requestId: frame.requestId, ok: true, result });
    await expect(pending).resolves.toEqual({ ok: true, result });
    wrapper.close();
  });

  it('returns not_ready when no wrapper is connected', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));

    await expect(
      stub.worktreeCapture({
        operation: 'summary',
        session: {
          sessionId: 'workspace_x',
          kiloSessionId: kiloSessionId(),
          directory: '/workspace/x',
        },
        payload: { revision: 9 },
      })
    ).resolves.toMatchObject({ ok: false, error: { code: 'not_ready', retryable: true } });
  });

  it('does not hold the queue while awaiting the wrapper reply', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_queue');

    // A capture with no reply must not block another queued RPC.
    const pending = stub.worktreeCapture({
      operation: 'snapshot',
      session: {
        sessionId: 'workspace_x',
        kiloSessionId: kiloSessionId(),
        directory: '/workspace/x',
      },
      payload: { revision: 1 },
    });
    await awaitFrame(wrapper, 'worktree.snapshot');
    await expect(stub.getAllocationState()).resolves.toMatchObject({ kind: 'connected' });
    await expect(stub.status({ sessionId: 'workspace_x' })).resolves.toMatchObject({
      sessionId: 'workspace_x',
    });
    wrapper.close();
    await expect(pending).resolves.toMatchObject({ ok: false });
  });

  it('fails a pending request fast when its socket closes', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_close');

    const pending = stub.worktreeCapture({
      operation: 'snapshot',
      session: {
        sessionId: 'workspace_x',
        kiloSessionId: kiloSessionId(),
        directory: '/workspace/x',
      },
      payload: { revision: 1 },
    });
    await awaitFrame(wrapper, 'worktree.snapshot');
    // Close without a reply: the pending request resolves at once, not in 30 s.
    wrapper.close();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', message: 'Wrapper disconnected', retryable: true },
    });
  });

  it('times out a wrapper that never replies', async () => {
    const sandboxId = await generateSandboxId(newSessionId());
    const provider = createFakeProvider();
    const stub = await installSandbox(sandboxId, provider);
    await runInDurableObject(stub, instance => {
      setTimers(instance, { controlRequestMs: 25 });
    });
    await stub.ensureAllocation({ provider: 'cloudflare-containers', allocationName: sandboxId });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_timeout');

    const pending = stub.worktreeCapture({
      operation: 'snapshot',
      session: {
        sessionId: 'workspace_x',
        kiloSessionId: kiloSessionId(),
        directory: '/workspace/x',
      },
      payload: { revision: 1 },
    });
    await awaitFrame(wrapper, 'worktree.snapshot');
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_ready', message: 'Wrapper request timed out', retryable: true },
    });
    wrapper.close();
  });

  it('captures after attach and persists it through the V2 Session DO', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sessionStub = await startSessionWithSandbox({ sessionId, sandboxId, provider });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_session_b10');

    await markRouteReady(sessionStub, wrapper, sessionId);
    // The ready transition starts one capture; settle it, then drive a fresh
    // refresh and persist that.
    await settleCaptures(wrapper);
    const refresh = sessionStub.refreshWorktreeChanges();
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    const revision = frame.payload.revision;
    replySnapshot(wrapper, frame);

    await expect(refresh).resolves.toMatchObject({ status: 'refreshed', snapshot: { revision } });
    await expect(sessionStub.getWorktreeChanges()).resolves.toMatchObject({
      snapshot: { revision, files: [] },
    });
    await expect(
      sessionStub.getWorktreeFile({ path: 'src/changed.ts', expectedRevision: revision })
    ).resolves.toEqual({ status: 'no_longer_listed', currentRevision: revision });
    const readyEvents = await runInDurableObject(sessionStub, async (_instance, state) => {
      const db = drizzle(state.storage, { logger: false });
      return db.select().from(events);
    });
    expect(
      readyEvents.some(event => event.stream_event_type === 'cloud.worktree.changes.ready')
    ).toBe(true);
    wrapper.close();
  });

  it('bundled-worktree-refresh returns matching states with the Session refresh snapshot', async () => {
    const sessionId = newSessionId();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sessionStub = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
    });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_bundled_refresh');
    await markRouteReady(sessionStub, wrapper, sessionId);
    await settleCaptures(wrapper);

    const refresh = sessionStub.refreshWorktreeChanges({ includeChangeStates: true });
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    const revision = frame.payload.revision;
    const baseRef = frame.payload.baseRef ?? SNAPSHOT_SUMMARY.comparison.baseRef;
    const file = {
      path: 'shared.txt',
      status: 'added',
      additions: 1,
      deletions: 0,
      tracked: false,
      binary: false,
      countsComplete: true,
    } as const;
    const record = {
      schemaVersion: 1,
      revision,
      path: file.path,
      diff: { status: 'available', patch: '+hello\n' },
      content: { status: 'available', source: 'current', text: 'hello' },
    } as const;
    wrapper.send({
      type: 'worktree.result',
      requestId: frame.requestId,
      ok: true,
      result: {
        summary: { ...snapshotReply(revision, baseRef).summary, files: [file] },
        files: [record],
      },
    });

    const result = await refresh;
    expect(result).toMatchObject({
      status: 'refreshed',
      snapshot: {
        revision,
        files: [{ path: 'shared.txt', revision }],
      },
      states: [
        {
          path: 'shared.txt',
          revision,
          diff: { status: 'available' },
          content: { status: 'available', source: 'current' },
        },
      ],
    });
    wrapper.close();
  });

  it('persists and retrieves the same path in both scopes through the wrapper and Session DO', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sessionStub = await startSessionWithSandbox({ sessionId, sandboxId, provider });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_scoped');
    await markRouteReady(sessionStub, wrapper, sessionId);
    await settleCaptures(wrapper);
    const refresh = sessionStub.refreshWorktreeChanges();
    const frame = await awaitFrame(wrapper, 'worktree.snapshot');
    const result = snapshotReply(frame.payload.revision, 'refs/remotes/origin/main');
    const scopes = ['uncommitted', 'against-base-branch'] as const;
    const summaryFiles = scopes.map(scope => ({
      path: 'same.txt',
      scope,
      status: 'modified' as const,
      additions: 1,
      deletions: 1,
      tracked: true,
      binary: false,
      countsComplete: true,
    }));
    wrapper.send({
      type: 'worktree.result',
      requestId: frame.requestId,
      ok: true,
      result: {
        summary: { ...result.summary, files: summaryFiles },
        recovery: { files: [{ path: 'same.txt', status: 'modified', patch: 'net patch' }] },
        files: scopes.map(scope => ({
          schemaVersion: 1,
          revision: frame.payload.revision,
          path: 'same.txt',
          scope,
          diff: { status: 'available', patch: `${scope} patch` },
          content: { status: 'available', source: 'current', text: `${scope} content` },
        })),
      },
    });
    await expect(refresh).resolves.toMatchObject({ status: 'refreshed' });
    for (const scope of scopes) {
      await expect(
        sessionStub.getWorktreeFile({
          path: 'same.txt',
          scope,
          expectedRevision: frame.payload.revision,
        })
      ).resolves.toMatchObject({
        status: 'available',
        file: { scope, content: { text: `${scope} content` } },
      });
    }
    await expect(
      sessionStub.getWorktreeFile({
        path: 'same.txt',
        expectedRevision: frame.payload.revision,
      })
    ).resolves.toEqual({ status: 'no_longer_listed', currentRevision: frame.payload.revision });
    const keys = await runInDurableObject(sessionStub, (_instance, state) =>
      [...state.storage.kv.list({ prefix: WORKTREE_FILE_PREFIX })].map(([key]) => key)
    );
    expect(keys).toHaveLength(2);
    expect(keys).toContain(`${WORKTREE_FILE_PREFIX}uncommitted\0same.txt`);
    expect(keys).toContain(`${WORKTREE_FILE_PREFIX}against-base-branch\0same.txt`);
    expect(
      await runInDurableObject(sessionStub, (_instance, state) =>
        state.storage.kv.get(WORKTREE_RECOVERY_KEY)
      )
    ).toEqual({
      revision: frame.payload.revision,
      recovery: { files: [{ path: 'same.txt', status: 'modified', patch: 'net patch' }] },
    });
    wrapper.close();
  });

  it('suppresses a capture while preparing and runs it after ready', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sessionStub = await startSessionWithSandbox({ sessionId, sandboxId, provider });
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_preparing');
    // After session.prepare the sandbox route is preparing; the Session DO must
    // suppress captures until it attaches.
    await waitFor(async () => {
      const snapshot = await sessionStub.getSession();
      expect(snapshot.type === 'found' && snapshot.route.state === 'preparing').toBe(true);
    });
    await drain(wrapper);
    const baseline = wrapper.receivedFrames();

    await expect(sessionStub.refreshWorktreeChanges()).resolves.toMatchObject({
      status: 'offline',
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(wrapper.receivedFrames()).toBe(baseline);

    await markRouteReady(sessionStub, wrapper, sessionId);
    replySnapshot(wrapper, await awaitFrame(wrapper, 'worktree.snapshot'));
    wrapper.close();
  });

  it('reports offline when the Sandbox DO has no wrapper (not_ready)', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const sessionStub = await startSessionWithSandbox({ sessionId, sandboxId, provider });
    // No wrapper connects: the capture request cannot be delivered.
    await expect(sessionStub.refreshWorktreeChanges()).resolves.toEqual({
      status: 'offline',
      snapshot: null,
    });
  });

  it('trims an over-budget saved snapshot to the largest prefix that fits when read', async () => {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const files = Array.from({ length: 1_000 }, (_, index) => ({
      path: `${index}/${'漢"\\\n'.repeat(25)}`,
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      tracked: true,
      binary: false,
      countsComplete: true,
      revision: 1,
    }));
    const sessionStub = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      seed: storage =>
        storage.kv.put(WORKTREE_CHANGES_KEY, {
          ...SNAPSHOT_SUMMARY,
          revision: 1,
          schemaVersion: 2,
          capturedAt: '2026-08-26T12:00:00.000Z',
          files,
        }),
    });

    const { snapshot: saved } = await sessionStub.getWorktreeChanges();
    if (saved === null) throw new Error('Expected the seeded snapshot to be read back');
    const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;
    expect(saved.files).toEqual(files.slice(0, saved.files.length));
    expect(saved.files.length).toBeLessThan(files.length);
    expect(saved.truncated).toBe(true);
    expect(bytes(saved)).toBeLessThanOrEqual(MAX_WORKTREE_CHANGES_BYTES);
    expect(bytes({ ...saved, files: files.slice(0, saved.files.length + 1) })).toBeGreaterThan(
      MAX_WORKTREE_CHANGES_BYTES
    );
  });

  it('ignores a child-session worktree event and captures for its own', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    await installSandbox(sandboxId, provider);
    const sessionStub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    await sessionStub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloId, sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_child');
    await markRouteReady(sessionStub, wrapper, sessionId);
    await settleCaptures(wrapper);
    const baseline = wrapper.receivedFrames();

    await sessionStub.onEvents({
      events: [{ type: 'session.worktree.changed', properties: { sessionID: 'ses_other_child' } }],
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(wrapper.receivedFrames()).toBe(baseline);

    await sessionStub.onEvents({
      events: [{ type: 'session.worktree.changed', properties: { sessionID: kiloId } }],
    });
    const own = await awaitFrame(wrapper, 'worktree.snapshot');
    replySnapshot(wrapper, own);
    wrapper.close();
  });

  it('captures on an outcome, and on idle only after a user cancel', async () => {
    const sessionId = newSessionId();
    const kiloId = kiloSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    await installSandbox(sandboxId, provider);
    const sessionStub = sessions.getByName(sessionDoName(USER_ID, sessionId));
    await sessionStub.createSessionWithInitialAdmission({
      metadata: metadata({ sessionId, kiloSessionId: kiloId, sandboxId }),
      message: promptPayload(messageId()),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    await waitFor(() => expect(provider.launchEnvs).toHaveLength(1));
    const wrapper = await connectAndHello(provider, sandboxId, 'wr_hooks');
    await markRouteReady(sessionStub, wrapper, sessionId);
    await settleCaptures(wrapper);
    const baseline = wrapper.receivedFrames();

    // Idle alone does not capture.
    await sessionStub.onEvents({
      events: [{ type: 'session.idle', properties: { sessionID: kiloId } }],
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(wrapper.receivedFrames()).toBe(baseline);

    // An outcome is terminal and captures.
    await sessionStub.onOutcome({
      sessionId,
      status: 'completed',
      lastMessageId: messageId(),
    });
    replySnapshot(wrapper, await awaitFrame(wrapper, 'worktree.snapshot'));
    await settleCaptures(wrapper);
    const afterOutcome = wrapper.receivedFrames();

    // Still no capture on idle alone.
    await sessionStub.onEvents({
      events: [{ type: 'session.idle', properties: { sessionID: kiloId } }],
    });
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(wrapper.receivedFrames()).toBe(afterOutcome);

    // A user cancel marks the interruption; the next idle captures.
    await sessionStub.stop();
    await sessionStub.onEvents({
      events: [{ type: 'session.idle', properties: { sessionID: kiloId } }],
    });
    replySnapshot(wrapper, await awaitFrame(wrapper, 'worktree.snapshot'));
    wrapper.close();
  });
});

describe('SandboxSessionV2 preview service discovery', () => {
  async function readySession(wrapperId: string) {
    const sessionId = newSessionId();
    const sandboxId = await generateSandboxId(sessionId);
    const provider = createFakeProvider();
    const worktreeId = `worktree_${crypto.randomUUID()}`;
    const sessionStub = await startSessionWithSandbox({
      sessionId,
      sandboxId,
      provider,
      worktreeId,
    });
    const wrapper = await connectAndHello(provider, sandboxId, wrapperId);
    await markRouteReady(sessionStub, wrapper, sessionId);
    await settleCaptures(wrapper);
    return {
      sessionId,
      sandboxId,
      sessionStub,
      wrapper,
      scope: { ownerId: USER_ID, organizationId: ORG_ID, scopeId: worktreeId },
    };
  }

  it('relays a bound wrapper scan to the session caller', async () => {
    const { sessionStub, wrapper } = await readySession('wr_preview_ok');

    const pending = sessionStub.listPreviewServices();
    const frame = await awaitFrame(wrapper, 'preview.list');
    wrapper.send({
      type: 'preview.result',
      requestId: frame.requestId,
      ok: true,
      result: { services: [{ port: 5173, name: 'Next.js' }] },
    });

    await expect(pending).resolves.toEqual({
      services: [{ port: 5173, name: 'Next.js' }],
      status: 'running',
    });
    wrapper.close();
  });

  it('surfaces a post-send timeout as an error instead of not_ready', async () => {
    const { sandboxId, wrapper, scope } = await readySession('wr_preview_timeout');
    const sandboxStub = sandboxes.getByName(sandboxId);
    await runInDurableObject(sandboxStub, instance => {
      setTimers(instance, { controlRequestMs: 25 });
    });

    const assertion = expect(
      runInDurableObject(sandboxStub, instance => instance.previewServices(scope))
    ).rejects.toThrow('Preview service discovery timed out');
    await awaitFrame(wrapper, 'preview.list');

    await assertion;
    wrapper.close();
  });

  it('surfaces a wrapper scan error', async () => {
    const { sandboxId, wrapper, scope } = await readySession('wr_preview_error');
    const sandboxStub = sandboxes.getByName(sandboxId);

    const assertion = expect(
      runInDurableObject(sandboxStub, instance => instance.previewServices(scope))
    ).rejects.toThrow('Preview service scan failed (scan_failed)');
    const frame = await awaitFrame(wrapper, 'preview.list');
    wrapper.send({
      type: 'preview.result',
      requestId: frame.requestId,
      ok: false,
      error: { code: 'scan_failed', message: 'denied', retryable: true },
    });

    await assertion;
    wrapper.close();
  });
});
