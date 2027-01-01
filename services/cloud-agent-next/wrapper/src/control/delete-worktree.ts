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
export type CleanupListedSession = CleanupSession & { parentID?: string };

export type WorktreeKiloCleanupClient = {
  listSessionIds(directory: string): Promise<string[]>;
  listSessions?(directory: string): Promise<CleanupListedSession[]>;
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
  const listedSessionSchema = z.object({
    id: z.string(),
    location: z.object({ directory: z.string() }),
    parentID: z.string().optional(),
  });
  async function listSessions(directory: string): Promise<CleanupListedSession[]> {
    const sessions: CleanupListedSession[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = requireData(
        await client.v2.session.list({ directory, limit: 100, cursor }, options())
      );
      for (const raw of page.data) {
        const session = listedSessionSchema.parse(raw);
        const child = sessionChildSchema.parse({
          id: session.id,
          directory: session.location.directory,
        });
        sessions.push({
          ...child,
          ...(session.parentID !== undefined ? { parentID: session.parentID } : {}),
        });
      }
      cursor = page.cursor.next;
      if (cursor && cursors.has(cursor)) throw new Error('Kilo session pagination did not advance');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return sessions;
  }
  return {
    async listSessionIds(directory) {
      return [...new Set((await listSessions(directory)).map(session => session.id))];
    },
    listSessions,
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
      await cleanupInBatches(ptys, async pty => {
        requireTrue(await client.pty.remove({ ptyID: pty.id, directory }, options()));
      });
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

type CleanupStage = Exclude<
  ControlDiagnosticRecord,
  { event: 'control.terminal' }
>['fields']['stage'];

const timingFieldNames = new Map<NonNullable<CleanupStage>, string>();

function timingFieldName(stage: NonNullable<CleanupStage>): string {
  let field = timingFieldNames.get(stage);
  if (field === undefined) {
    field = `${stage.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())}Ms`;
    timingFieldNames.set(stage, field);
  }
  return field;
}

function cleanupTiming(initialStage: CleanupStage) {
  let stage = initialStage;
  let startedAt = Date.now();
  const durations: Record<string, number> = {};
  return {
    setStage(next: CleanupStage) {
      const now = Date.now();
      if (stage) {
        const field = timingFieldName(stage);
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

type SessionOwners = Array<{ client: WorktreeKiloCleanupClient; session: CleanupSession }>;

type WorktreeCleanupManifest = {
  sessionIds: string[];
  ownersBySession: Map<string, SessionOwners>;
  childrenByParent: Map<string, Set<string>>;
};

async function discoverWorktreeSessions(
  input: WorktreeDeletePayload,
  deps: WorktreeCleanupDeps,
  timing: ReturnType<typeof cleanupTiming>,
  setSessionCount: (count: number) => void
): Promise<WorktreeCleanupManifest> {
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
  const discovered = new Set(input.sessionIds);
  const ownersBySession = new Map<string, SessionOwners>();
  const childrenByParent = new Map<string, Set<string>>();
  const listings = new Map<WorktreeKiloCleanupClient, Map<string, CleanupSession>>();
  const clientDiscoveries = await awaitCleanup(
    clients.map(async client => {
      if (client.listSessions) {
        return { client, sessions: await client.listSessions(input.directory), legacyIds: null };
      }
      return {
        client,
        sessions: null,
        legacyIds: await client.listSessionIds(input.directory),
      };
    })
  );
  for (const { client, sessions, legacyIds } of clientDiscoveries) {
    if (sessions) {
      const listed = new Map<string, CleanupSession>();
      for (const session of sessions) {
        if (session.directory !== input.directory)
          throw new Error('Worktree session directory conflict');
        if (!listed.has(session.id)) {
          listed.set(session.id, { id: session.id, directory: session.directory });
        }
        discovered.add(session.id);
        if (session.parentID !== undefined) {
          let edges = childrenByParent.get(session.parentID);
          if (!edges) {
            edges = new Set();
            childrenByParent.set(session.parentID, edges);
          }
          edges.add(session.id);
        }
      }
      listings.set(client, listed);
    } else {
      for (const sessionId of legacyIds ?? []) discovered.add(sessionId);
    }
  }
  for (const sessionId of discovered) {
    const rememberedDirectory = directoryForSession(sessionId);
    if (rememberedDirectory && rememberedDirectory !== input.directory)
      throw new Error('Worktree session directory conflict');
  }
  setSessionCount(discovered.size);
  const singleClient = clients.length === 1 ? clients[0] : undefined;
  const singleListing = singleClient ? listings.get(singleClient) : undefined;
  let frontier = [...discovered];
  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    for (let offset = 0; offset < frontier.length; offset += 8) {
      const batch = frontier.slice(offset, offset + 8);
      let batchOwners: Array<{ owners: SessionOwners; fallbackOwners: SessionOwners }>;
      if (singleClient && singleListing) {
        const listedSessions: CleanupSession[] = [];
        for (const sessionId of batch) {
          const listed = singleListing.get(sessionId);
          if (!listed) break;
          listedSessions.push(listed);
        }
        if (listedSessions.length === batch.length) {
          timing.setStage('session_abort');
          const aborts = new Array<Promise<void>>(batch.length);
          for (let index = 0; index < batch.length; index++) {
            const sessionId = batch[index];
            ownersBySession.set(sessionId, [
              { client: singleClient, session: listedSessions[index] },
            ]);
            aborts[index] = singleClient.abortSession(input.directory, sessionId);
          }
          await awaitCleanup(aborts);
          timing.setStage('manifest_discovery');
          continue;
        }
        batchOwners = await awaitCleanup(
          batch.map(async sessionId => {
            const listed = singleListing.get(sessionId);
            if (listed)
              return {
                owners: [{ client: singleClient, session: listed }],
                fallbackOwners: [],
              };
            const session = await singleClient.getSession(input.directory, sessionId);
            if (!session) return { owners: [], fallbackOwners: [] };
            if (session.directory !== input.directory)
              throw new Error('Worktree session directory conflict');
            const owner = { client: singleClient, session };
            return { owners: [owner], fallbackOwners: [owner] };
          })
        );
      } else if (singleClient) {
        batchOwners = await awaitCleanup(
          batch.map(async sessionId => {
            const session = await singleClient.getSession(input.directory, sessionId);
            if (!session) return { owners: [], fallbackOwners: [] };
            if (session.directory !== input.directory)
              throw new Error('Worktree session directory conflict');
            const owner = { client: singleClient, session };
            return { owners: [owner], fallbackOwners: [owner] };
          })
        );
      } else {
        batchOwners = await awaitCleanup(
          batch.map(async sessionId => {
            const ownerResults = await awaitCleanup(
              clients.map(async client => {
                const listed = listings.get(client)?.get(sessionId);
                if (listed) return { owner: { client, session: listed }, fallback: false };
                const session = await client.getSession(input.directory, sessionId);
                if (!session) return { owner: null, fallback: false };
                if (session.directory !== input.directory)
                  throw new Error('Worktree session directory conflict');
                return { owner: { client, session }, fallback: true };
              })
            );
            const owners: SessionOwners = [];
            const fallbackOwners: SessionOwners = [];
            for (const result of ownerResults) {
              if (!result.owner) continue;
              if (result.owner.session.directory !== input.directory)
                throw new Error('Worktree session directory conflict');
              owners.push(result.owner);
              if (result.fallback) fallbackOwners.push(result.owner);
            }
            return { owners, fallbackOwners };
          })
        );
      }
      timing.setStage('session_abort');
      const aborts: Promise<void>[] = [];
      for (let index = 0; index < batch.length; index++) {
        const sessionId = batch[index];
        for (const { client } of batchOwners[index].owners) {
          aborts.push(client.abortSession(input.directory, sessionId));
        }
      }
      await awaitCleanup(aborts);
      timing.setStage('manifest_discovery');
      for (let index = 0; index < batch.length; index++) {
        ownersBySession.set(batch[index], batchOwners[index].owners);
      }
      let hasFallbackOwners = false;
      for (const entry of batchOwners) {
        if (entry.fallbackOwners.length > 0) {
          hasFallbackOwners = true;
          break;
        }
      }
      if (!hasFallbackOwners) continue;
      const childRequests: Promise<{ parentId: string; children: CleanupSession[] }>[] = [];
      for (let index = 0; index < batch.length; index++) {
        const sessionId = batch[index];
        for (const { client } of batchOwners[index].fallbackOwners) {
          childRequests.push(
            client.children(input.directory, sessionId).then(children => ({
              parentId: sessionId,
              children,
            }))
          );
        }
      }
      const childResults = await awaitCleanup(childRequests);
      for (const { parentId, children } of childResults) {
        let edges = childrenByParent.get(parentId);
        if (!edges) {
          edges = new Set();
          childrenByParent.set(parentId, edges);
        }
        for (const child of children) {
          if (child.directory !== input.directory)
            throw new Error('Worktree child directory conflict');
          edges.add(child.id);
          if (!discovered.has(child.id)) {
            const rememberedDirectory = directoryForSession(child.id);
            if (rememberedDirectory && rememberedDirectory !== input.directory)
              throw new Error('Worktree session directory conflict');
            discovered.add(child.id);
            nextFrontier.push(child.id);
            setSessionCount(discovered.size);
          }
        }
      }
    }
    frontier = nextFrontier;
  }
  timing.setStage('manifest_discovery');
  return { sessionIds: [...discovered], ownersBySession, childrenByParent };
}

function deletionWaves(
  sessionIds: readonly string[],
  childrenByParent: ReadonlyMap<string, ReadonlySet<string>>
): string[][] {
  const remaining = new Set(sessionIds);
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const ready = [...remaining].filter(sessionId => {
      const children = childrenByParent.get(sessionId);
      if (!children) return true;
      for (const childId of children) {
        if (childId !== sessionId && remaining.has(childId)) return false;
      }
      return true;
    });
    const wave = ready.length > 0 ? ready : [...remaining];
    for (const sessionId of wave) remaining.delete(sessionId);
    waves.push(wave);
  }
  return waves;
}

async function prepareWorktreeDeletionManifest(
  input: WorktreeDeletePayload,
  deps: WorktreeCleanupDeps
): Promise<WorktreeCleanupManifest> {
  const startedAt = Date.now();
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
    const manifest = await discoverWorktreeSessions(input, deps, timing, count => {
      sessionCount = count;
    });
    diagnostic('completed');
    return manifest;
  } catch (error) {
    diagnostic('failed');
    throw error;
  }
}

export async function prepareWorktreeDeletion(
  raw: unknown,
  deps: WorktreeCleanupDeps
): Promise<string[]> {
  const input = worktreeDeletePayloadSchema.parse(raw);
  const manifest = await prepareWorktreeDeletionManifest(input, deps);
  return manifest.sessionIds;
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
    const manifest = await prepareWorktreeDeletionManifest(input, deps);
    const sessionIds = manifest.sessionIds;
    sessionCount = sessionIds.length;
    const journaled = new Set(input.sessionIds);
    if (sessionIds.some(id => !journaled.has(id))) {
      timing.setStage('manifest_growth');
      throw new Error('Worktree cleanup manifest changed');
    }
    const clients = uniqueClients(deps.clients);
    const ownersBySession = manifest.ownersBySession;
    timing.setStage('process_cleanup');
    await cleanupInBatches(sessionIds, async sessionId => {
      const owners = ownersBySession.get(sessionId) ?? [];
      await awaitCleanup(
        owners.map(({ client }) => client.stopSessionProcesses(input.directory, sessionId))
      );
    });
    timing.setStage('terminal_cleanup');
    await deps.detachTerminals?.(input.directory);
    await awaitCleanup(clients.map(client => client.closeTerminals(input.directory)));
    timing.setStage('session_delete');
    for (const wave of deletionWaves(sessionIds, manifest.childrenByParent)) {
      await cleanupInBatches(wave, async sessionId => {
        const owners = ownersBySession.get(sessionId) ?? [];
        await awaitCleanup(
          owners.map(({ client }) => client.deleteSession(input.directory, sessionId))
        );
      });
    }
    timing.setStage('session_delete_confirmation');
    const confirmations = sessionIds.flatMap(sessionId =>
      (ownersBySession.get(sessionId) ?? []).map(({ client }) => ({ client, sessionId }))
    );
    for (let offset = 0; offset < confirmations.length; offset += 8) {
      const batch = confirmations.slice(offset, offset + 8);
      const remaining = await awaitCleanup(
        batch.map(async ({ client, sessionId }) => ({
          session: await client.getSession(input.directory, sessionId),
        }))
      );
      if (remaining.some(({ session }) => session)) {
        timing.setStage('session_delete_unconfirmed');
        throw new Error('Kilo session deletion was not confirmed');
      }
    }
    timing.setStage('directory_dispose');
    await awaitCleanup(clients.map(client => client.disposeDirectory(input.directory)));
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
