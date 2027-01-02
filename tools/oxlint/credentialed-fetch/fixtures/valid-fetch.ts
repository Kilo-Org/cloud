const url = 'https://example.test/resource';
const token = 'test-token';
const CONTROL_TOKEN_HEADER = 'x-kilo-benchmark-control-token';
const init: RequestInit = {};
const baseHeaders = { accept: 'application/json' };

const authorizationHeaders = (value: string) => ({ authorization: `Bearer ${value}` });
const withTraceHeaders = (headers: Record<string, string>, _context?: unknown) => headers;
const service = { fetch };

export async function safeFetches() {
  await fetch(url);
  await fetch(url, { method: 'POST' });
  await fetch(url, { headers: { accept: 'application/json' } });
  await fetch(url, { headers: { ...baseHeaders } });
  await fetch(url, { headers: new Headers({ accept: 'application/json' }) });
  await fetch(url, { headers: new Headers([['accept', token]]) });
  await fetch(url, { credentials: 'omit' });
  await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
  await fetch(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual' });
  await fetch(url, { headers: { [CONTROL_TOKEN_HEADER]: token }, redirect: 'manual' });
  await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: token ? 'error' : 'manual',
  });
  await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    ...(token ? { redirect: 'error' } : { redirect: 'manual' }),
  });
  await fetch(url, {
    headers: { authorization: `Bearer ${token}` },
    ...{ redirect: 'error' },
  });
  await fetch(url, { headers: authorizationHeaders(token), redirect: 'error' });
  await fetch(url, init);
  await fetch(url, { ...init, headers: { accept: 'application/json' } });
  const forward = (input: string, options: RequestInit) => fetch(input, { ...options });
  await forward(url, init);
  const forwardWithHeaders = (input: string, options: RequestInit) =>
    fetch(input, { ...options, headers: options.headers });
  await forwardWithHeaders(url, init);
  const prepared: RequestInit = { headers: { authorization: `Bearer ${token}` } };
  prepared.redirect = 'error';
  await fetch(url, prepared);
  const refusedFromInit: RequestInit = {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
  };
  await fetch(url, refusedFromInit);
  await fetchWithTimeout(fetch, url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'manual',
  });
  await fetchWithTimeout(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
  });
  await fetchWithTimeout(fetch, url, init);
  await fetchWithTimeout(fetch, url, { headers: { accept: 'application/json' } });
  new Request(url);
  new Request(url, { headers: { accept: 'application/json' } });
  new Request(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'error' });
  new Request(url, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual' });
}

export async function safeInjectedAndWrappedFetches(
  fetchImpl: typeof fetch,
  fetchFn: typeof fetch,
  fetcher: typeof fetch,
  deps: {
    fetchImpl: typeof fetch;
    fetchFn: typeof fetch;
    fetcher: typeof fetch;
  }
) {
  await fetchImpl(url);
  await fetchImpl(url, { headers: { accept: 'application/json' } });
  await fetchFn(url, { headers: withTraceHeaders({ accept: 'application/json' }) });
  await fetcher(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'manual',
  });
  await deps.fetchImpl(url, {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
  });
  await deps.fetchFn(url, { headers: withTraceHeaders({ accept: 'application/json' }) });
  await deps.fetcher(url, {
    headers: withTraceHeaders({ authorization: `Bearer ${token}` }),
    redirect: 'manual',
  });
  await fetch(url, {
    headers: withTraceHeaders({ authorization: `Bearer ${token}` }),
    redirect: 'error',
  });
  await fetch(url, { headers: withTraceHeaders({ accept: 'application/json' }) });
  await service.fetch(url, {
    headers: withTraceHeaders({ authorization: `Bearer ${token}` }),
    redirect: 'manual',
  });
  await service.fetch(url, { headers: withTraceHeaders({ accept: 'application/json' }) });
}

export async function safeFallbackFetches(
  customFetch: typeof fetch,
  githubFetch: typeof fetch | undefined,
  deps: { fetch: typeof fetch },
  cond: boolean
) {
  const headers = { authorization: `Bearer ${token}` };
  await fetch(url);
  await (fetch as typeof fetch)(url);
  await (githubFetch ?? fetch)(url, { headers, redirect: 'manual' });
  await (deps.fetch ?? globalThis.fetch)(url, { headers, redirect: 'error' });
  await (customFetch || fetch)(url, { headers, redirect: 'manual' });
  await (cond ? customFetch : fetch)(url, { headers, redirect: 'error' });
  await (githubFetch ?? fetch)(url, { headers: { accept: 'application/json' } });
  await (cond ? customFetch : fetch)(url);
}
