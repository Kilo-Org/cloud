import { z } from 'zod';
import {
  BACKGROUND_ACTIVITY_INVENTORY_LIMIT,
  backgroundJobSchema,
  backgroundActivityInventorySchema,
} from '../../../src/shared/background-activity.js';
import { kilo2SessionSchema, type Kilo2Api } from './kilo2-api.js';
import { createKilo2Reads, kilo2LocationQuery } from './kilo2-reads.js';

const LIMIT = BACKGROUND_ACTIVITY_INVENTORY_LIMIT;
const MAX_OWNERSHIP_DEPTH = 32;
const SESSION_LOOKUP_CHUNK = 8;
const SESSION_LIST_PAGE_SIZE = 100;
const MAX_SESSION_LIST_PAGES = 3;
const SESSION_LIST_TTL_MS = 5_000;
const shellListSchema = z.array(z.object({ id: z.string(), status: z.string() }));
const sessionListPageSchema = z.object({
  data: z.array(kilo2SessionSchema),
  cursor: z.object({ next: z.string().nullish() }),
});

export async function readKilo2BackgroundActivity(
  api: Kilo2Api,
  sessionID: string,
  directory: string,
  signal: AbortSignal
) {
  const { reads, session } = createKilo2Reads(api, directory);
  async function readJobs() {
    const query = new URLSearchParams({ sessionID, descendants: 'true', status: 'running' });
    const raw = await api.data(`/api/experimental/job?${query}`, { signal });
    const jobs = z
      .array(z.unknown())
      .parse(raw)
      .flatMap(entry => {
        const job = backgroundJobSchema.safeParse(entry);
        return job.success ? [job.data] : [];
      });
    if (!jobs.some(job => job.kind === 'shell')) return jobs;

    let shells: z.infer<typeof shellListSchema>;
    try {
      shells = shellListSchema.parse(
        await api.data(`/api/shell?${kilo2LocationQuery(directory)}`, { signal })
      );
    } catch {
      signal.throwIfAborted();
      return jobs.filter(job => job.kind !== 'shell');
    }
    const liveShells = new Set(
      shells.filter(shell => shell.status === 'running').map(shell => shell.id)
    );
    return jobs.filter(job => job.kind !== 'shell' || liveShells.has(job.shellID));
  }

  const [readable, questions, permissions, root] = await Promise.all([
    readJobs(),
    reads.getQuestions(directory, signal),
    reads.getPermissions(directory, signal),
    session(sessionID, signal),
  ]);
  if (root.location.directory !== directory)
    throw new Error('Background activity directory mismatch');

  type SessionInfo = Awaited<ReturnType<typeof session>>;
  const sessions = new Map<string, SessionInfo>([[sessionID, root]]);
  const sessionOrder = [sessionID];
  const inflight = new Map<string, Promise<SessionInfo>>();
  const prefetchedSessions = new Map<string, SessionInfo>();
  let prefetchedExpiresAt = 0;
  let prefetch: Promise<void> | null = null;
  let fetched = 1;

  function clearPrefetchedSessions() {
    prefetchedSessions.clear();
    prefetchedExpiresAt = 0;
  }

  function readPrefetchedSession(id: string): SessionInfo | undefined {
    if (prefetch === null) return undefined;
    if (prefetchedExpiresAt === 0 || Date.now() >= prefetchedExpiresAt) {
      clearPrefetchedSessions();
      return undefined;
    }
    return prefetchedSessions.get(id);
  }

  function ensureSessionPrefetch(): Promise<void> {
    if (prefetch) return prefetch;
    prefetch = (async () => {
      prefetchedExpiresAt = Date.now() + SESSION_LIST_TTL_MS;
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_SESSION_LIST_PAGES; pageIndex++) {
        const query = new URLSearchParams({
          limit: String(SESSION_LIST_PAGE_SIZE),
          directory,
          ...(cursor ? { cursor } : {}),
        });
        const page = sessionListPageSchema.parse(
          await api.request(`/api/session?${query}`, { signal })
        );
        signal.throwIfAborted();
        if (Date.now() >= prefetchedExpiresAt) {
          clearPrefetchedSessions();
          return;
        }
        for (const info of page.data.slice(0, SESSION_LIST_PAGE_SIZE)) {
          if (!prefetchedSessions.has(info.id)) prefetchedSessions.set(info.id, info);
        }
        cursor = page.cursor.next ?? undefined;
        if (!cursor || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      }
    })().catch(() => {
      clearPrefetchedSessions();
      signal.throwIfAborted();
    });
    return prefetch;
  }

  function fetchSession(id: string): Promise<SessionInfo | null> {
    const existing = sessions.get(id);
    if (existing) return Promise.resolve(existing);
    const pending = inflight.get(id);
    if (pending) return pending;
    if (fetched >= LIMIT) return Promise.resolve(null);
    fetched += 1;
    sessionOrder.push(id);
    const request = (async (): Promise<SessionInfo> => {
      await ensureSessionPrefetch();
      signal.throwIfAborted();
      const prefetched = readPrefetchedSession(id);
      if (prefetched) return prefetched;
      return session(id, signal);
    })().then(
      info => {
        inflight.delete(id);
        sessions.set(id, info);
        return info;
      },
      error => {
        inflight.delete(id);
        throw error;
      }
    );
    inflight.set(id, request);
    return request;
  }

  const ownershipDepth = new Map<string, number | null>([[sessionID, 0]]);

  async function resolveOwnershipDepth(id: string): Promise<number | null> {
    const cached = ownershipDepth.get(id);
    if (cached !== undefined) return cached;
    const path: string[] = [];
    const pathSet = new Set<string>();
    let current = id;
    let terminalDepth: number | null | undefined;
    let hitUnknownLimit = false;
    while (terminalDepth === undefined) {
      const known = ownershipDepth.get(current);
      if (known !== undefined) {
        terminalDepth = known;
        break;
      }
      if (pathSet.has(current)) {
        terminalDepth = null;
        break;
      }
      if (path.length >= MAX_OWNERSHIP_DEPTH) {
        hitUnknownLimit = true;
        break;
      }
      pathSet.add(current);
      path.push(current);
      const info = await fetchSession(current);
      if (!info || info.location.directory !== directory || !info.parentID) {
        terminalDepth = null;
        break;
      }
      current = info.parentID;
    }
    if (hitUnknownLimit) {
      ownershipDepth.set(id, null);
      return null;
    }
    if (terminalDepth === undefined) return null;
    if (terminalDepth === null) {
      for (const node of path) ownershipDepth.set(node, null);
      return null;
    }
    let depth = terminalDepth;
    for (let index = path.length - 1; index >= 0; index--) {
      depth += 1;
      ownershipDepth.set(path[index], depth <= MAX_OWNERSHIP_DEPTH ? depth : null);
    }
    return ownershipDepth.get(id) ?? null;
  }

  async function owns(id: string): Promise<boolean> {
    return (await resolveOwnershipDepth(id)) !== null;
  }

  function takeChunk<T>(items: readonly T[], start: number, maxItems: number): T[] {
    const remaining = LIMIT - fetched;
    const budgeted = remaining > 0 ? remaining : SESSION_LOOKUP_CHUNK;
    const size = Math.min(SESSION_LOOKUP_CHUNK, maxItems, items.length - start, budgeted);
    return items.slice(start, start + size);
  }

  const clearOnAbort = () => clearPrefetchedSessions();
  signal.addEventListener('abort', clearOnAbort, { once: true });
  try {
    const jobs: typeof readable = [];
    for (let index = 0; index < readable.length && jobs.length < LIMIT;) {
      const chunk = takeChunk(readable, index, LIMIT - jobs.length);
      index += chunk.length;
      const accepted = await Promise.all(
        chunk.map(async job => {
          if (!(await owns(job.sessionID))) return false;
          if (job.kind !== 'subagent') return true;
          if (!(await owns(job.childSessionID))) return false;
          return sessions.get(job.childSessionID)?.parentID === job.sessionID;
        })
      );
      for (let offset = 0; offset < chunk.length && jobs.length < LIMIT; offset++) {
        if (accepted[offset]) jobs.push(chunk[offset]);
      }
    }

    const waitRequests = [
      ...questions.map(request => ({ sessionID: request.sessionID, kind: 'question' as const })),
      ...permissions.map(request => ({
        sessionID: request.sessionID,
        kind: 'permission' as const,
      })),
    ];
    const waits: Array<{ sessionID: string; kind: 'question' | 'permission' }> = [];
    for (let index = 0; index < waitRequests.length && waits.length < LIMIT;) {
      const chunk = takeChunk(waitRequests, index, LIMIT - waits.length);
      index += chunk.length;
      const accepted = await Promise.all(chunk.map(request => owns(request.sessionID)));
      for (let offset = 0; offset < chunk.length && waits.length < LIMIT; offset++) {
        if (accepted[offset]) waits.push(chunk[offset]);
      }
    }

    const owned: Array<{ id: string; parentID?: string; title?: string }> = [];
    for (const id of sessionOrder) {
      if (owned.length >= LIMIT) break;
      if ((await resolveOwnershipDepth(id)) === null) continue;
      const info = sessions.get(id);
      if (!info) continue;
      owned.push({
        id: info.id,
        ...(info.parentID ? { parentID: info.parentID } : {}),
        ...(info.title ? { title: info.title } : {}),
      });
    }
    return backgroundActivityInventorySchema.parse({
      sessionID,
      jobs,
      sessions: owned,
      waits,
    });
  } finally {
    signal.removeEventListener('abort', clearOnAbort);
    clearPrefetchedSessions();
  }
}
