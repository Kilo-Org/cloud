const url = 'https://example.test/resource';
const token = 'test-token';
const CONTROL_TOKEN_HEADER = 'x-kilo-benchmark-control-token';
const apiKey = 'test-key';
const init: RequestInit = {};

const authorizationHeaders = (value: string) => ({ authorization: `Bearer ${value}` });
const withTraceHeaders = (headers: Record<string, string>, _context?: unknown) => headers;
const service = { fetch };

export async function credentialedFetches() {
  await fetch(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetch(url, { headers: { 'x-api-key': apiKey } }); // reported
  await fetch(url, { headers: { [CONTROL_TOKEN_HEADER]: token } }); // reported
  const directHeaders = { authorization: `Bearer ${token}` };
  await fetch(url, { headers: directHeaders }); // reported
  const instanceHeaders = new Headers({ authorization: `Bearer ${token}` });
  await fetch(url, { headers: instanceHeaders }); // reported
  await fetch(url, { headers: new Headers([['authorization', token]]) }); // reported
  await fetch(url, { headers: authorizationHeaders(token) }); // reported
  await fetch(url, { headers: { accept: 'application/json', ...directHeaders } }); // reported
  await fetch(url, { credentials: 'include' }); // reported
  await fetch(url, { credentials: 'same-origin' }); // reported
  await fetch(url, { headers: directHeaders, redirect: 'follow' }); // reported
  const headers = directHeaders;
  await fetch(url, init ? { ...init, headers } : { headers }); // reported
  await fetch(url, { ...init, headers }); // reported
  await fetch(url, { headers: directHeaders, ...(token ? { redirect: 'error' } : {}) }); // reported
  await fetch(url, { headers: directHeaders, ...(token && { redirect: 'error' }) }); // reported
  const prepared: RequestInit = { headers: { authorization: `Bearer ${token}` } };
  await fetch(url, prepared); // reported
  const overridden: RequestInit = {
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
  };
  overridden.redirect = 'follow';
  await fetch(url, overridden); // reported
  const otherInit: RequestInit = {};
  otherInit.redirect = 'error';
  await fetch(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetch(url, { ...{ redirect: 'follow' }, headers: directHeaders }); // reported
  await fetch(url, { headers: directHeaders, ...{ redirect: 'follow' } }); // reported
  await fetchWithTimeout(fetch, url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetchWithTimeout(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  new Request(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  new Request(url, { credentials: 'include' }); // reported
}

export async function parameterCredentialHeaders(authHeaders: Record<string, string>) {
  await fetch(url, { headers: authHeaders }); // reported
}

export async function injectedAndWrappedCredentialedFetches(
  fetchImpl: typeof fetch,
  fetchFn: typeof fetch,
  fetcher: typeof fetch,
  deps: {
    fetchImpl: typeof fetch;
    fetchFn: typeof fetch;
    fetcher: typeof fetch;
  }
) {
  await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetchFn(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetcher(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await deps.fetchImpl(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await deps.fetchFn(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await deps.fetcher(url, { headers: { authorization: `Bearer ${token}` } }); // reported
  await fetch(url, { headers: withTraceHeaders({ authorization: token }) }); // reported
  await fetchImpl(url, { headers: withTraceHeaders({ authorization: token }) }); // reported
  await service.fetch(url, { headers: withTraceHeaders({ authorization: token }) }); // reported
}

export async function wrappedCredentialedFetches(
  customFetch: typeof fetch,
  githubFetch: typeof fetch | undefined,
  deps: { fetch: typeof fetch },
  cond: boolean
) {
  const headers = { authorization: `Bearer ${token}` };
  await fetch(url, { headers }); // reported
  await (fetch as typeof fetch)(url, { headers }); // reported
  await (githubFetch ?? fetch)(url, { headers }); // reported
  await (deps.fetch ?? globalThis.fetch)(url, { headers }); // reported
  await (customFetch || fetch)(url, { headers }); // reported
  await (cond ? customFetch : fetch)(url, { headers }); // reported
}
