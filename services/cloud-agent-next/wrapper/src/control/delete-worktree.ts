import fs from 'node:fs/promises';
import path from 'node:path';
import { createKiloClient } from '@kilocode/sdk/v2';
import { z } from 'zod';
import { kiloClientConfig, type KiloServer } from '../kilo-server-auth.js';
import { forgetSessionObligations } from '../kilo-api.js';
import {
  worktreeDeletePayloadSchema,
  type WorktreeDeletePayload,
  type WorktreeDeleteResult,
} from '../../../src/shared/sandbox-control-protocol';
import {
  emitControlDiagnostic,
  type ControlDiagnosticRecord,
  type ControlDiagnosticReporter,
} from '../../../src/shared/control-diagnostics.js';
import { fenceDirectoryOperations } from './worktree-operations';
import { directoryForSession, forgetAttachedRoot } from './session-directories';
import { sessionChildSchema, type SessionChild } from './session-child-schema';
import { invalidateChangesRemoteRefreshCache } from './worktree-git-operations';

type CleanupSession = SessionChild;

export type WorktreeKiloCleanupClient = {
  listSessionIds(directory: string): Promise<string[]>;
  getSession(directory: string, sessionId: string): Promise<CleanupSession | null>;
  children(directory: string, sessionId: string): Promise<CleanupSession[]>;
  abortSession(directory: string, sessionId: string): Promise<void>;
  stopSessionProcesses(directory: string, sessionId: string): Promise<void>;
  deleteSession(directory: string, sessionId: string): Promise<void>;
  closeTerminals(directory: string): Promise<void>;
  disposeDirectory(directory: string): Promise<void>;
};

function requireData<T>(result: { data?: T; error?: unknown; response?: Response }): T {
  if (
    result.response === undefined ||
    !result.response.ok ||
    result.error !== undefined ||
    result.data === undefined
  ) {
    throw new Error('Kilo worktree cleanup was not confirmed');
  }
  return result.data;
}

function requireTrue(result: { data?: boolean; error?: unknown; response?: Response }): void {
  if (requireData(result) !== true) throw new Error('Kilo worktree cleanup was not confirmed');
}

export function createWorktreeKiloCleanupClient(server: KiloServer): WorktreeKiloCleanupClient {
  const client = createKiloClient(kiloClientConfig(server));
  const options = () => ({ signal: AbortSignal.timeout(60_000) });
  return {
    async listSessionIds(directory) {
      const ids = new Set<string>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = requireData(
          await client.v2.session.list({ directory, limit: 100, cursor }, options())
        );
        for (const session of page.data) ids.add(session.id);
        cursor = page.cursor.next;
        if (cursor && cursors.has(cursor))
          throw new Error('Kilo session pagination did not advance');
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return [...ids];
    },
    async getSession(directory, sessionId) {
      const result = await client.session.get({ sessionID: sessionId, directory }, options());
      if (result.response?.status === 404) return null;
      return sessionChildSchema.parse(requireData(result));
    },
    async children(directory, sessionId) {
      return z
        .array(sessionChildSchema)
        .parse(
          requireData(await client.session.children({ sessionID: sessionId, directory }, options()))
        );
    },
    async abortSession(directory, sessionId) {
      const result = await client.session.abort({ sessionID: sessionId, directory }, options());
      if (result.response?.status !== 404) requireTrue(result);
    },
    async stopSessionProcesses(directory, sessionId) {
      requireTrue(
        await client.backgroundProcess.stopSession({ sessionID: sessionId, directory }, options())
      );
    },
    async deleteSession(directory, sessionId) {
      const result = await client.session.delete({ sessionID: sessionId, directory }, options());
      if (result.response?.status !== 404) requireTrue(result);
      // The outstanding-obligation marker ends with the record it names: nothing
      // can ever apply a ruleset or metadata to a deleted session, so the marker
      // would only outlive it. A 404 delete removes the marker too, because the
      // record is gone either way. Removal is best effort: a marker that cannot
      // be removed must not fail a worktree deletion, since the create path
      // consumes or repairs it.
      await forgetSessionObligations(sessionId).catch(() => undefined);
    },
    async closeTerminals(directory) {
      const ptys = requireData(await client.pty.list({ directory }, options()));
      for (const pty of ptys) {
        requireTrue(await client.pty.remove({ ptyID: pty.id, directory }, options()));
      }
      if (requireData(await client.pty.list({ directory }, options())).length > 0) {
        throw new Error('Kilo terminal cleanup was not confirmed');
      }
    },
    async disposeDirectory(directory) {
      requireTrue(await client.instance.dispose({ directory }, options()));
    },
  };
}

export function validateWorktreeDirectory(input: WorktreeDeletePayload): void {
  const segments = input.directory.split('/');
  if (
    path.resolve(input.directory) !== input.directory ||
    segments[0] !== '' ||
    segments[1] !== 'workspace' ||
    (segments.length !== 5 && segments.length !== 6) ||
    segments.at(-2) !== 'worktrees' ||
    segments.at(-1) !== input.worktreeId ||
    segments
      .slice(2, -2)
      .some(segment => !/^[a-zA-Z0-9_.-]+$/.test(segment) || segment === '.' || segment === '..') ||
    (segments.length === 6 && !z.uuid().safeParse(segments[2]).success)
  ) {
    throw new Error('Invalid worktree directory');
  }
}

async function assertNoSymlinks(directory: string): Promise<void> {
  let current = '/';
  for (const segment of directory.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error('Invalid worktree directory');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw error;
    }
  }
}

export type WorktreeCleanupDeps = {
  onDiagnostic?: ControlDiagnosticReporter;
  clients: readonly WorktreeKiloCleanupClient[];
  assertDirectory?: (directory: string) => Promise<void>;
  retireDirectory?: (directory: string) => Promise<void>;
  removeDirectory?: (directory: string) => Promise<void>;
  detachRoot?: (sessionId: string) => void;
  detachTerminals?: (directory: string) => Promise<void>;
};

function uniqueClients(clients: readonly WorktreeKiloCleanupClient[]): WorktreeKiloCleanupClient[] {
  return [...new Set(clients)];
}

async function awaitCleanup<T>(operations: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(operations);
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

async function cleanupInBatches<T>(
  items: readonly T[],
  cleanup: (item: T) => Promise<void>
): Promise<void> {
  for (let offset = 0; offset < items.length; offset += 8) {
    await awaitCleanup(items.slice(offset, offset + 8).map(async item => cleanup(item)));
  }
}

async function ownersForSession(
  clients: readonly WorktreeKiloCleanupClient[],
  directory: string,
  sessionId: string
): Promise<Array<{ client: WorktreeKiloCleanupClient; session: CleanupSession }>> {
  const sessions = await awaitCleanup(
    clients.map(async client => ({
      client,
      session: await client.getSession(directory, sessionId),
    }))
  );
  return sessions.flatMap(({ client, session }) => (session ? [{ client, session }] : []));
}

type CleanupStage = Exclude<
  ControlDiagnosticRecord,
  { event: 'control.terminal' }
>['fields']['stage'];

function cleanupTiming(initialStage: CleanupStage) {
  let stage = initialStage;
  let startedAt = Date.now();
  const durations: Record<string, number> = {};
  return {
    setStage(next: CleanupStage) {
      const now = Date.now();
      if (stage) {
        const field = `${stage.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())}Ms`;
        durations[field] = (durations[field] ?? 0) + Math.max(0, now - startedAt);
      }
      stage = next;
      startedAt = now;
    },
    get stage() {
      return stage;
    },
    durations,
  };
}

export async function prepareWorktreeDeletion(
  raw: unknown,
  deps: WorktreeCleanupDeps
): Promise<string[]> {
  const startedAt = Date.now();
  const input = worktreeDeletePayloadSchema.parse(raw);
  const timing = cleanupTiming('directory_validation');
  let sessionCount = input.sessionIds.length;
  const diagnostic = (phase: 'completed' | 'failed'): void => {
    timing.setStage(timing.stage);
    emitControlDiagnostic(deps.onDiagnostic, 'control.request', {
      operation: 'worktree.prepareDeletion',
      phase,
      stage: timing.stage,
      worktreeId: input.worktreeId,
      sessionCount,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ok: phase === 'completed',
      ...timing.durations,
    });
  };
  try {
    validateWorktreeDirectory(input);
    invalidateChangesRemoteRefreshCache(input.directory);
    timing.setStage('deletion_fence');
    await fenceDirectoryOperations(input.directory);
    // Fence completion does not stop a capture that already entered its refresh;
    // evict anything cached while draining so no entry survives deletion.
    invalidateChangesRemoteRefreshCache(input.directory);
    timing.setStage('directory_validation');
    await (deps.assertDirectory ?? assertNoSymlinks)(input.directory);
    const clients = uniqueClients(deps.clients);
    timing.setStage('manifest_discovery');
    const sessionIds = new Set([
      ...input.sessionIds,
      ...(await Promise.all(clients.map(client => client.listSessionIds(input.directory)))).flat(),
    ]);
    sessionCount = sessionIds.size;
    for (const sessionId of sessionIds) {
      timing.setStage('manifest_discovery');
      const rememberedDirectory = directoryForSession(sessionId);
      if (rememberedDirectory && rememberedDirectory !== input.directory)
        throw new Error('Worktree session directory conflict');
      const owners = await ownersForSession(clients, input.directory, sessionId);
      if (owners.some(({ session }) => session.directory !== input.directory))
        throw new Error('Worktree session directory conflict');
      if (owners.length === 0) continue;
      timing.setStage('session_abort');
      await Promise.all(
        owners.map(({ client }) => client.abortSession(input.directory, sessionId))
      );
      timing.setStage('manifest_discovery');
      for (const { client } of owners) {
        for (const child of await client.children(input.directory, sessionId)) {
          if (child.directory !== input.directory)
            throw new Error('Worktree child directory conflict');
          sessionIds.add(child.id);
          sessionCount = sessionIds.size;
        }
      }
    }
    timing.setStage('manifest_discovery');
    diagnostic('completed');
    return [...sessionIds];
  } catch (error) {
    diagnostic('failed');
    throw error;
  }
}

export async function deleteWorktree(
  raw: unknown,
  deps: WorktreeCleanupDeps
): Promise<WorktreeDeleteResult> {
  const startedAt = Date.now();
  const input = worktreeDeletePayloadSchema.parse(raw);
  const timing = cleanupTiming('manifest_discovery');
  let sessionCount = input.sessionIds.length;
  const diagnostic = (phase: 'completed' | 'failed'): void => {
    timing.setStage(timing.stage);
    emitControlDiagnostic(deps.onDiagnostic, 'control.request', {
      operation: 'worktree.delete',
      phase,
      stage: timing.stage,
      worktreeId: input.worktreeId,
      sessionCount,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      ok: phase === 'completed',
      ...timing.durations,
    });
  };
  try {
    const sessionIds = await prepareWorktreeDeletion(input, deps);
    sessionCount = sessionIds.length;
    const journaled = new Set(input.sessionIds);
    if (sessionIds.some(id => !journaled.has(id))) {
      timing.setStage('manifest_growth');
      throw new Error('Worktree cleanup manifest changed');
    }
    const clients = uniqueClients(deps.clients);
    const ownersBySession = new Map<
      string,
      Array<{ client: WorktreeKiloCleanupClient; session: CleanupSession }>
    >();
    await cleanupInBatches(sessionIds, async sessionId => {
      const owners = await ownersForSession(clients, input.directory, sessionId);
      if (owners.some(({ session }) => session.directory !== input.directory))
        throw new Error('Worktree session directory conflict');
      ownersBySession.set(sessionId, owners);
    });
    timing.setStage('process_cleanup');
    await cleanupInBatches(sessionIds, async sessionId => {
      const owners = ownersBySession.get(sessionId) ?? [];
      await awaitCleanup(
        owners.map(async ({ client }) => client.stopSessionProcesses(input.directory, sessionId))
      );
    });
    timing.setStage('terminal_cleanup');
    await deps.detachTerminals?.(input.directory);
    for (const client of clients) {
      timing.setStage('terminal_cleanup');
      await client.closeTerminals(input.directory);
      timing.setStage('session_delete');
      for (const sessionId of [...sessionIds].reverse()) {
        const owners = ownersBySession.get(sessionId) ?? [];
        if (!owners.some(owner => owner.client === client)) continue;
        await client.deleteSession(input.directory, sessionId);
      }
    }
    timing.setStage('session_delete_confirmation');
    for (const [sessionId, owners] of ownersBySession) {
      for (const { client } of owners) {
        if (!(await client.getSession(input.directory, sessionId))) continue;
        timing.setStage('session_delete_unconfirmed');
        throw new Error('Kilo session deletion was not confirmed');
      }
    }
    timing.setStage('directory_dispose');
    for (const client of clients) {
      await client.disposeDirectory(input.directory);
    }
    timing.setStage('runtime_retirement');
    await deps.retireDirectory?.(input.directory);
    timing.setStage('directory_validation');
    await (deps.assertDirectory ?? assertNoSymlinks)(input.directory);
    timing.setStage('directory_removal');
    await (
      deps.removeDirectory ?? (directory => fs.rm(directory, { recursive: true, force: true }))
    )(input.directory);
    timing.setStage('root_detach');
    for (const sessionId of sessionIds) {
      forgetAttachedRoot(sessionId, input.directory);
      deps.detachRoot?.(sessionId);
    }
    diagnostic('completed');
    return { deleted: true, sessionIds };
  } catch (error) {
    diagnostic('failed');
    throw error;
  }
}
