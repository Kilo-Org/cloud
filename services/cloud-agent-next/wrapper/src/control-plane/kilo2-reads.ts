import { z } from 'zod';
import type { PermissionRequest, QuestionRequest } from '@kilocode/sdk/v2';
import {
  kilo2FormSchema,
  kilo2MessageSchema,
  kilo2PermissionSchema,
  kilo2SessionPath,
  kilo2SessionSchema,
  Kilo2HttpError,
  KILO2_REQUEST_TIMEOUT_MS,
  type Kilo2Api,
} from './kilo2-api.js';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import { mapWithConcurrency } from '../utils.js';
import { kilo2MessageActivity } from './kilo2-message-activity.js';
export const kilo2LocationQuery = (directory: string) =>
  `location[directory]=${encodeURIComponent(directory)}`;
const locationQuery = kilo2LocationQuery;
const pageSchema = z.object({
  data: z.array(kilo2SessionSchema),
  cursor: z.object({ next: z.string().nullish() }),
});
const messagePageSchema = z.object({
  data: z.array(kilo2MessageSchema),
  cursor: z.object({ next: z.string().nullish() }),
});
const MAX_PARENT_LOOKBACK_PAGES = 8;
const ACTIVE_SESSION_LOOKUP_CONCURRENCY = 8;
export const ACTIVE_SESSION_CACHE_TTL_MS = 5_000;
export const ACTIVE_LIST_CACHE_MAX_IDS = 1_000;
export const ACTIVE_SESSION_CACHE_MAX_ENTRIES = ACTIVE_LIST_CACHE_MAX_IDS;
const activeSessionsSchema = z.record(z.string(), z.object({ type: z.literal('running') }));

type ActiveSessionInfo = { id: string; directory: string };
type ActiveSessionRecord = z.infer<typeof activeSessionsSchema>;
type ExpiringEntry = { expiresAt: number };
type CachedActiveSession = ExpiringEntry & { value: ActiveSessionInfo | null };
type CachedActiveList = ExpiringEntry & { active: ActiveSessionRecord };
type ActiveSessionLookup = {
  id: string;
  promise: Promise<ActiveSessionInfo | null>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
};
type ActiveListLookup = {
  promise: Promise<ActiveSessionRecord>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
};

export function projectKilo2Question(form: z.infer<typeof kilo2FormSchema>): QuestionRequest {
  return {
    id: form.id,
    sessionID: form.sessionID,
    blocking: true,
    ...(form.metadata?.tool
      ? { tool: { messageID: form.metadata.tool.messageID, callID: form.metadata.tool.id } }
      : {}),
    questions: form.fields.map(field => ({
      header: field.title ?? form.title,
      question: field.description ?? field.title ?? form.title,
      options: (field.options ?? []).map(option => ({
        label: option.label,
        description: option.description ?? '',
      })),
      multiple: field.type === 'multiselect',
      custom: field.custom ?? !field.options?.length,
    })),
  };
}

export function projectKilo2Permission(
  request: z.infer<typeof kilo2PermissionSchema>
): PermissionRequest {
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission:
      request.action === 'shell' ? 'bash' : request.action === 'subagent' ? 'task' : request.action,
    patterns: request.resources,
    always: request.save ?? [],
    metadata: request.metadata ?? {},
    ...(request.source
      ? { tool: { messageID: request.source.messageID, callID: request.source.id } }
      : {}),
  };
}

export function createKilo2Reads(
  api: Kilo2Api,
  defaultDirectory: string,
  options: {
    now?: () => number;
    cacheMaxEntries?: number;
    cacheTtlMs?: number;
    lookupTimeoutMs?: number;
  } = {}
) {
  const now = options.now ?? (() => Date.now());
  const cacheTtlMs = options.cacheTtlMs ?? ACTIVE_SESSION_CACHE_TTL_MS;
  const cacheMaxEntries = Math.max(
    1,
    Math.floor(options.cacheMaxEntries ?? ACTIVE_SESSION_CACHE_MAX_ENTRIES)
  );
  const lookupTimeoutMs = options.lookupTimeoutMs ?? KILO2_REQUEST_TIMEOUT_MS;
  const activeSessionCache = new Map<string, CachedActiveSession>();
  const activeSessionFailures = new Map<string, ExpiringEntry>();
  const activeSessionLookups = new Map<string, ActiveSessionLookup>();
  let cachedActiveList: CachedActiveList | null = null;
  let activeListLookup: ActiveListLookup | null = null;

  async function session(id: string, signal?: AbortSignal) {
    return kilo2SessionSchema.parse(await api.data(kilo2SessionPath(id), { signal }));
  }
  function pruneExpiredEntries<V extends ExpiringEntry>(cache: Map<string, V>, current: number) {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= current) cache.delete(key);
    }
  }
  function writeBoundedEntry<V extends ExpiringEntry>(
    cache: Map<string, V>,
    id: string,
    entry: V,
    current: number
  ) {
    pruneExpiredEntries(cache, current);
    cache.delete(id);
    while (cache.size >= cacheMaxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(id, entry);
  }
  function readActiveSessionCache(id: string): CachedActiveSession | undefined {
    const entry = activeSessionCache.get(id);
    if (!entry) return undefined;
    if (entry.expiresAt > now()) return entry;
    activeSessionCache.delete(id);
    return undefined;
  }
  function writeActiveSessionCache(id: string, value: ActiveSessionInfo | null) {
    const current = now();
    activeSessionFailures.delete(id);
    writeBoundedEntry(activeSessionCache, id, { value, expiresAt: current + cacheTtlMs }, current);
  }
  function hasActiveSessionFailure(id: string): boolean {
    const entry = activeSessionFailures.get(id);
    if (!entry) return false;
    if (entry.expiresAt > now()) return true;
    activeSessionFailures.delete(id);
    return false;
  }
  function writeActiveSessionFailure(id: string) {
    const current = now();
    writeBoundedEntry(activeSessionFailures, id, { expiresAt: current + cacheTtlMs }, current);
  }
  function pruneInactiveSessions<V>(cache: Map<string, V>, active: Record<string, unknown>) {
    for (const id of cache.keys()) {
      if (!Object.hasOwn(active, id)) cache.delete(id);
    }
  }
  function pruneActiveSessionCaches(active: Record<string, unknown>) {
    pruneInactiveSessions(activeSessionCache, active);
    pruneInactiveSessions(activeSessionFailures, active);
  }
  function invalidateActiveListCache() {
    cachedActiveList = null;
    activeListLookup = null;
  }
  function readActiveListCache(): ActiveSessionRecord | null {
    if (!cachedActiveList) return null;
    if (cachedActiveList.expiresAt > now()) return cachedActiveList.active;
    cachedActiveList = null;
    return null;
  }
  function startActiveListLookup(): ActiveListLookup {
    const controller = new AbortController();
    const requestSignal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(lookupTimeoutMs),
    ]);
    const lookup = {
      controller,
      waiters: 0,
      settled: false,
    } as ActiveListLookup;
    const promise = (async (): Promise<ActiveSessionRecord> => {
      const raw = await api.data('/api/session/active', { signal: requestSignal });
      requestSignal.throwIfAborted();
      const active = activeSessionsSchema.parse(raw);
      if (
        activeListLookup === lookup &&
        !requestSignal.aborted &&
        Object.keys(active).length <= ACTIVE_LIST_CACHE_MAX_IDS
      ) {
        cachedActiveList = { active, expiresAt: now() + cacheTtlMs };
      }
      return active;
    })();
    lookup.promise = promise;
    activeListLookup = lookup;
    const finish = (): void => {
      lookup.settled = true;
      if (activeListLookup === lookup) activeListLookup = null;
    };
    void promise.then(finish, finish);
    return lookup;
  }
  function waitForActiveListLookup(
    lookup: ActiveListLookup,
    signal?: AbortSignal
  ): Promise<ActiveSessionRecord> {
    if (signal === undefined) {
      lookup.waiters += 1;
      const release = (): void => {
        lookup.waiters -= 1;
      };
      void lookup.promise.then(release, release);
      return lookup.promise;
    }
    signal.throwIfAborted();
    lookup.waiters += 1;
    return new Promise<ActiveSessionRecord>((resolve, reject) => {
      let settled = false;
      const release = (): void => {
        lookup.waiters -= 1;
        signal.removeEventListener('abort', onAbort);
        if (lookup.waiters === 0 && !lookup.settled) {
          if (activeListLookup === lookup) activeListLookup = null;
          lookup.controller.abort(signal.reason);
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        release();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      lookup.promise.then(
        value => {
          if (settled) return;
          settled = true;
          release();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          release();
          reject(error);
        }
      );
    });
  }
  async function getActiveSessions(signal?: AbortSignal): Promise<ActiveSessionRecord> {
    signal?.throwIfAborted();
    const cached = readActiveListCache();
    if (cached) return cached;
    const lookup = activeListLookup ?? startActiveListLookup();
    return await waitForActiveListLookup(lookup, signal);
  }
  function startActiveSessionLookup(id: string): ActiveSessionLookup {
    const controller = new AbortController();
    const lookupSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(lookupTimeoutMs)]);
    const promise = (async (): Promise<ActiveSessionInfo | null> => {
      try {
        const info = await session(id, lookupSignal);
        lookupSignal.throwIfAborted();
        const value = { id: info.id, directory: info.location.directory };
        writeActiveSessionCache(id, value);
        return value;
      } catch (error) {
        if (error instanceof Kilo2HttpError && error.status === 404) {
          lookupSignal.throwIfAborted();
          writeActiveSessionCache(id, null);
          return null;
        }
        throw error;
      }
    })();
    const lookup: ActiveSessionLookup = {
      id,
      promise,
      controller,
      waiters: 0,
      settled: false,
    };
    activeSessionLookups.set(id, lookup);
    const finish = (): void => {
      lookup.settled = true;
      if (activeSessionLookups.get(id) === lookup) activeSessionLookups.delete(id);
    };
    void promise.then(finish, finish);
    return lookup;
  }
  function waitForActiveSessionLookup(
    lookup: ActiveSessionLookup,
    signal?: AbortSignal
  ): Promise<ActiveSessionInfo | null> {
    if (signal === undefined) {
      lookup.waiters += 1;
      const release = (): void => {
        lookup.waiters -= 1;
      };
      void lookup.promise.then(release, release);
      return lookup.promise;
    }
    signal.throwIfAborted();
    lookup.waiters += 1;
    return new Promise<ActiveSessionInfo | null>((resolve, reject) => {
      let settled = false;
      const release = (): void => {
        lookup.waiters -= 1;
        signal.removeEventListener('abort', onAbort);
        if (lookup.waiters === 0 && !lookup.settled) {
          if (activeSessionLookups.get(lookup.id) === lookup) {
            activeSessionLookups.delete(lookup.id);
          }
          lookup.controller.abort(signal.reason);
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        release();
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      lookup.promise.then(
        value => {
          if (settled) return;
          settled = true;
          release();
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          release();
          reject(error);
        }
      );
    });
  }
  async function lookupActiveSession(
    id: string,
    signal?: AbortSignal
  ): Promise<ActiveSessionInfo | null> {
    signal?.throwIfAborted();
    const cached = readActiveSessionCache(id);
    if (cached) return cached.value;
    const existing = activeSessionLookups.get(id);
    const lookup = existing ?? startActiveSessionLookup(id);
    return await waitForActiveSessionLookup(lookup, signal);
  }
  async function list(directory?: string, signal?: AbortSignal) {
    const sessions: z.infer<typeof kilo2SessionSchema>[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({
        limit: '100',
        ...(directory ? { directory } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const page = pageSchema.parse(await api.request(`/api/session?${query}`, { signal }));
      sessions.push(...page.data);
      if (sessions.length > 1000)
        throw new Error('Kilo v2 session discovery exceeded its bounded window');
      cursor = page.cursor.next ?? undefined;
      if (cursor && seen.has(cursor)) throw new Error('Kilo v2 session pagination did not advance');
      if (cursor) seen.add(cursor);
    } while (cursor);
    return sessions;
  }
  /** The latest native messages, oldest first. */
  async function messages(id: string, signal?: AbortSignal) {
    const page = messagePageSchema.parse(
      await api.request(
        `${kilo2SessionPath(id)}/message?limit=${KILO_ACTIVITY_MESSAGE_LIMIT}&order=desc`,
        { signal }
      )
    );
    return { messages: page.data.toReversed(), olderCursor: page.cursor.next };
  }
  async function findEarlierParent(id: string, cursor: string, signal: AbortSignal) {
    const seen = new Set<string>();
    let next: string | null | undefined = cursor;
    while (next && !seen.has(next) && seen.size < MAX_PARENT_LOOKBACK_PAGES) {
      seen.add(next);
      const query = new URLSearchParams({
        limit: String(KILO_ACTIVITY_MESSAGE_LIMIT),
        cursor: next,
      });
      const page = messagePageSchema.parse(
        await api.request(`${kilo2SessionPath(id)}/message?${query}`, { signal })
      );
      const parent = page.data.find(
        message => message.type === 'user' || message.type === 'synthetic'
      );
      if (parent) return { parentID: parent.id };
      next = page.cursor.next;
    }
    return {
      reason: !next ? 'history_exhausted' : seen.has(next) ? 'cursor_repeated' : 'page_limit',
    };
  }
  const reads = {
    async getSessionDetails(id: string, _directory: string, signal?: AbortSignal) {
      const info = await session(id, signal);
      return { id: info.id, directory: info.location.directory, parentID: info.parentID };
    },
    async listSessionMetadata(signal: AbortSignal) {
      invalidateActiveListCache();
      return (await list(undefined, signal)).map(info => ({
        id: info.id,
        directory: info.location.directory,
        parentID: info.parentID,
      }));
    },
    async getRecentActivity(id: string, _directory: string, signal: AbortSignal) {
      const page = await messages(id, signal);
      return page.messages.flatMap(message => kilo2MessageActivity(id, message) ?? []);
    },
    async getMessageActivity(
      id: string,
      _directory: string,
      messageId: string,
      signal: AbortSignal
    ) {
      const raw = await api.data(
        `${kilo2SessionPath(id)}/message/${encodeURIComponent(messageId)}`,
        { signal }
      );
      const message = kilo2MessageActivity(id, kilo2MessageSchema.parse(raw));
      if (!message) throw new Error('Kilo v2 message is not a conversation message');
      return message;
    },
    async getSessionStatuses(directory = defaultDirectory, signal?: AbortSignal) {
      const active = await getActiveSessions(signal);
      const activeIds = Object.keys(active);
      pruneActiveSessionCaches(active);
      if (activeIds.length === 0) return {};
      if (!activeIds.some(id => hasActiveSessionFailure(id))) {
        let fallbackToDirectoryListing = false;
        const lookupController = new AbortController();
        const abortFromCaller = (): void => lookupController.abort(signal?.reason);
        if (signal?.aborted) lookupController.abort(signal.reason);
        else signal?.addEventListener('abort', abortFromCaller, { once: true });
        try {
          const sessions = await mapWithConcurrency(
            activeIds,
            ACTIVE_SESSION_LOOKUP_CONCURRENCY,
            async (id, _index, lookupSignal) => {
              if (fallbackToDirectoryListing) return null;
              try {
                return await lookupActiveSession(id, lookupSignal);
              } catch (error) {
                if (signal?.aborted) throw error;
                if (fallbackToDirectoryListing || lookupSignal.aborted) return null;
                fallbackToDirectoryListing = true;
                writeActiveSessionFailure(id);
                lookupController.abort(error);
                return null;
              }
            },
            lookupController.signal
          );
          if (!fallbackToDirectoryListing) {
            return Object.fromEntries(
              sessions
                .filter(
                  (info): info is ActiveSessionInfo =>
                    info !== null && Object.hasOwn(active, info.id) && info.directory === directory
                )
                .map(info => [info.id, { type: 'busy' }])
            );
          }
        } catch (error) {
          if (!fallbackToDirectoryListing) throw error;
        } finally {
          signal?.removeEventListener('abort', abortFromCaller);
        }
      }
      signal?.throwIfAborted();
      const sessions = await list(directory, signal);
      signal?.throwIfAborted();
      for (const info of sessions) {
        if (Object.hasOwn(active, info.id)) {
          writeActiveSessionCache(info.id, { id: info.id, directory: info.location.directory });
        }
      }
      return Object.fromEntries(
        sessions
          .filter(info => Object.hasOwn(active, info.id))
          .map(info => [info.id, { type: 'busy' }])
      );
    },
    async getQuestions(directory = defaultDirectory, signal?: AbortSignal) {
      return z
        .array(kilo2FormSchema)
        .parse(await api.data(`/api/form?${locationQuery(directory)}`, { signal }))
        .map(projectKilo2Question);
    },
    async getPermissions(directory = defaultDirectory, signal?: AbortSignal) {
      return z
        .array(kilo2PermissionSchema)
        .parse(await api.data(`/api/permission/request?${locationQuery(directory)}`, { signal }))
        .map(projectKilo2Permission);
    },
    async getSuggestions() {
      return [];
    },
    async getSessionTodos() {
      return [];
    },
    // The bounded worktree capture owns diff state; the native v2 diff is not used.
    async getSessionDiff() {
      return [];
    },
  };
  return { reads, session, list, messages, findEarlierParent };
}
