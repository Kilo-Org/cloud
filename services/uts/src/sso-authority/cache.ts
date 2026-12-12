import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';

const MAX_CACHE_ENTRIES = 1024;

function memoizedPort<Request, Response>(
  keyOf: (request: Request) => string | null,
  retentionOf: (response: Response) => number | 'clear' | 'skip'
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
    },
    memoize: (inner: (request: Request) => Promise<Response>) => {
      return async (request: Request): Promise<Response> => {
        const key = keyOf(request);
        if (key === null) return await inner(request);
        const now = Date.now();
        const entry = entries.get(key);
        if (entry !== undefined && now < entry.expiresAt) return entry.response;

        // Store only plain data; promises cannot cross requests. A read that finishes behind a
        // newer request must not overwrite that request's answer.
        const generation = ++sequence;
        generations.delete(key);
        generations.set(key, generation);
        trim(generations, MAX_CACHE_ENTRIES * 2);
        const response = await inner(request);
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
    response.outcome === 'retry' ? 'skip' : response.outcome === 'not_found' ? 15_000 : 60_000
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
