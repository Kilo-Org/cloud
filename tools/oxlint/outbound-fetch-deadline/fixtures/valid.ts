import { withTimeoutSignal } from '@kilocode/worker-utils';

const url = 'https://example.test/resource';
const timeoutMs = 1000;
const existingSignal = new AbortController().signal;
const maybeInit: RequestInit = {};
const deadline = AbortSignal.timeout(timeoutMs);
const initWithDeadline = { signal: AbortSignal.timeout(timeoutMs) };

export async function validOutboundFetches(cond: boolean) {
  await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  await fetch(url, { method: 'POST', signal: deadline });
  await fetch(url, initWithDeadline);
  await fetch(url, { signal: AbortSignal.any([existingSignal, AbortSignal.timeout(timeoutMs)]) });
  await fetch(url, { signal: existingSignal ?? AbortSignal.timeout(timeoutMs) });
  await fetch(url, { signal: existingSignal || AbortSignal.timeout(timeoutMs) });
  await fetch(url, {
    signal: cond ? AbortSignal.timeout(timeoutMs) : AbortSignal.timeout(2000),
  });
  await fetch(url, { ...maybeInit, signal: AbortSignal.timeout(timeoutMs) });
  await fetch(url, { signal: AbortSignal.timeout(timeoutMs), ...{ method: 'POST' } });
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  await fetch(url, { signal: timeoutSignal });
  await withTimeoutSignal(timeoutMs, async signal => {
    await fetch(url, { method: 'POST', signal });
  });
  await withTimeoutSignal(timeoutMs, async (scopedSignal: AbortSignal) => {
    await fetch(url, { signal: scopedSignal });
  });
  await globalThis.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  await fetchGitLabInstance(url, { method: 'POST', signal: AbortSignal.timeout(timeoutMs) });
  await env.ASSETS.fetch(new Request(url));
  await binding.fetch(url);
  await app.fetch(new Request(url));
  await stub.fetch(url);
  {
    const fetch = async (_input: RequestInfo | URL, _init?: RequestInit) => new Response();
    await fetch(url);
  }
}

export function forwardFetch(url: string, init: RequestInit) {
  return fetch(url, init);
}

export function forwardOptionsFetch(url: string, init: RequestInit) {
  return fetch(url, { ...init, redirect: 'manual' });
}

export function forwardGlobalFetch(url: string, init: RequestInit) {
  return globalThis.fetch(url, init);
}
