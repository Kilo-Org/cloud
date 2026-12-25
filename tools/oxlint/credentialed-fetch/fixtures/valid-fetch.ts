const url = 'https://example.test/resource';
const token = 'test-token';
const init: RequestInit = {};
const baseHeaders = { accept: 'application/json' };

const authorizationHeaders = (value: string) => ({ authorization: `Bearer ${value}` });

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
