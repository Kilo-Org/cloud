import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';

const MAX_CACHE_ENTRIES = 1024;

/** How long an in-flight read may run before a waiting request stops polling it and reads itself. */
const INFLIGHT_TTL_MS = 5_000;
/** How often a coalesced request re-reads the in-flight slot it waits on. */
const INFLIGHT_POLL_MS = 5;

/**
 * One in-flight read, as plain data. Workers promises do not cross requests, so no promise is
 * ever stored here: the request that owns the read publishes its plain answer (or its failure)
 * into the slot, and every other request polls the slot or gives up at the deadline above.
 */
type InflightSlot = {
  startedAt: number;
  done: boolean;
  failed: boolean;
  result: unknown;
};

/**
 * The in-flight SSO reads of this isolate, shared by every memoized wrapper instance because
 * each request builds its own wrapper: one slot per cache key, deleted as soon as its owner
 * settles or a waiter abandons it. A slot whose owner was cancelled never settles; the TTL
 * above is what frees its key.
 */
const inflightReads = new Map<string, InflightSlot>();

function memoizedPort<Request, Response>(
  keyOf: (request: Request) => string | null,
  retentionOf: (response: Response) => number | 'clear' | 'skip',
  coalesce = false
) {
  const entries = new Map<string, { response: Response; expiresAt: number }>();
  const generations = new Map<string, number>();
  let sequence = 0;

  const trim = (map: Map<string, unknown>, cap: number) => {
    while (map.size > cap) {
      const oldest = map.keys().next();
      if (oldest.done) return;
      map.delete(oldest.value);
    }
  };

  return {
    reset: () => {
      entries.clear();
      generations.clear();
      inflightReads.clear();
    },
    memoize: (inner: (request: Request) => Promise<Response>) => {
      return async (request: Request): Promise<Response> => {
        const key = keyOf(request);
        if (key === null) return await inner(request);
        const now = Date.now();
        const entry = entries.get(key);
        if (entry !== undefined && now < entry.expiresAt) return entry.response;

        if (coalesce) {
          // One HTTP read per key at a time: a request that misses while another read of the
          // same key runs polls that read's plain-data slot instead of opening a second call.
          // The poll ends at the slot's TTL, and a failed or abandoned slot falls through to
          // a read of its own, so no waiter ever serves an answer nobody produced.
          for (;;) {
            const slot = inflightReads.get(key);
            if (slot === undefined) break;
            if (slot.done && !slot.failed) return slot.result as Response;
            if (slot.done || Date.now() - slot.startedAt >= INFLIGHT_TTL_MS) {
              if (inflightReads.get(key) === slot) inflightReads.delete(key);
              break;
            }
            const deadline = Date.now() + INFLIGHT_TTL_MS;
            while (!slot.done && Date.now() < deadline) {
              const slept = Promise.withResolvers<void>();
              setTimeout(slept.resolve, INFLIGHT_POLL_MS);
              await slept.promise;
            }
            if (slot.done && !slot.failed) return slot.result as Response;
          }
        }

        // Store only plain data; promises cannot cross requests. A read that finishes behind a
        // newer request must not overwrite that request's answer.
        const generation = ++sequence;
        generations.delete(key);
        generations.set(key, generation);
        trim(generations, MAX_CACHE_ENTRIES * 2);
        const slot: InflightSlot | null = coalesce
          ? { startedAt: Date.now(), done: false, failed: false, result: undefined }
          : null;
        if (slot !== null) {
          inflightReads.set(key, slot);
          trim(inflightReads, MAX_CACHE_ENTRIES * 2);
        }
        let response: Response;
        try {
          response = await inner(request);
        } catch (error) {
          if (slot !== null) {
            slot.failed = true;
            slot.done = true;
            if (inflightReads.get(key) === slot) inflightReads.delete(key);
          }
          throw error;
        }
        if (slot !== null) {
          slot.result = response;
          slot.done = true;
          if (inflightReads.get(key) === slot) inflightReads.delete(key);
        }
        if (generations.get(key) !== generation) return response;
        const retention = retentionOf(response);
        if (retention !== 'skip') entries.delete(key);
        if (typeof retention === 'number') {
          // Count the TTL from the request's start so a slow answer cannot extend it.
          entries.set(key, { response, expiresAt: now + retention });
          const finished = Date.now();
          for (const [cachedKey, cached] of entries) {
            if (finished >= cached.expiresAt) entries.delete(cachedKey);
          }
          trim(entries, MAX_CACHE_ENTRIES);
        }
        return response;
      };
    },
  };
}

/** A failed SSO read is never cached; only definite answers and absences have a TTL. */
export const { memoize: memoizeSsoAuthority, reset: resetSsoAuthorityCache } = memoizedPort<
  UtsSsoResolveRequest,
  UtsSsoResolveResponse
>(
  request => {
    switch (request.kind) {
      case 'domain':
        return `domain:${request.domain.toLowerCase()}`;
      case 'connection':
        return `connection:${request.workosConnectionId}`;
      case 'organization':
        return `organization:${request.appOrganizationId.toLowerCase()}`;
    }
  },
  response =>
    response.outcome === 'retry' ? 'skip' : response.outcome === 'not_found' ? 15_000 : 60_000,
  true
);

/** Only positive, single-organization membership reads are cached. */
export const { memoize: memoizeOrgsDirectory, reset: resetOrgsDirectoryCache } = memoizedPort<
  UtsOrgsListRequest,
  UtsOrgsListResponse
>(
  request =>
    request.appOrganizationId === undefined
      ? null
      : `${request.appUserId}:${request.appOrganizationId.toLowerCase()}`,
  response =>
    response.outcome !== 'ok' ? 'skip' : response.organizations.length === 0 ? 'clear' : 30_000
);
