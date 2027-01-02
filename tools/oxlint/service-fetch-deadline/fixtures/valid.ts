declare const githubFetch: typeof fetch | null;
declare const binding: { fetch: typeof globalThis.fetch };
declare const app: { fetch: (request: Request, env: unknown, ctx: unknown) => Promise<Response> };
declare const router: { fetch: (request: Request) => Promise<Response> };
declare function fetchWithTimeout(...args: unknown[]): Promise<Response>;
declare const input: RequestInit;
declare const flag: boolean;

export async function validFetches(url: string, init: RequestInit) {
  await fetch(url, { signal: AbortSignal.timeout(1000) });
  await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1000) });
  await globalThis.fetch(url, { signal: AbortSignal.timeout(1000) });
  await (githubFetch ?? fetch)(url, { signal: AbortSignal.timeout(1000) });
  const timeoutSignal = AbortSignal.timeout(1000);
  await fetch(url, { signal: timeoutSignal });
  await fetch(url, { signal: AbortSignal.any([input.signal, timeoutSignal]) });
  const combinedSignal = AbortSignal.any([input.signal, timeoutSignal]);
  await fetch(url, { signal: combinedSignal });
  const fallbackSignal = input.signal ?? AbortSignal.timeout(1000);
  await fetch(url, { signal: fallbackSignal });
  await fetch(url, { signal: input.signal ?? AbortSignal.timeout(1000) });
  const options = { headers: {}, signal: timeoutSignal };
  await fetch(url, options);
  const baseOptions = { method: 'POST' };
  await fetch(url, { ...baseOptions, signal: timeoutSignal });
  await fetch(url, init);
  await globalThis.fetch(url, init);
  await fetch(url, { ...init, redirect: 'manual' });
  await fetch(url, { ...init, signal: timeoutSignal });
  await fetch(url, init ?? { signal: AbortSignal.timeout(1000) });
  await fetch(url, flag ? init : { signal: AbortSignal.timeout(1000) });
  await fetch(...[url, { signal: AbortSignal.timeout(1000) }]);
  await fetch(...[url, ...[{ signal: AbortSignal.timeout(1000) }]]);
  await globalThis.fetch(url, { ...init, redirect: 'manual' });
  const forwarded = init;
  await fetch(url, forwarded);
  await binding.fetch(url, { signal: AbortSignal.timeout(1000) });
  await binding.fetch(new Request(url), { signal: AbortSignal.timeout(1000) });
  await binding.fetch(new Request(url), init);
}

export async function validInjectedAndInboundFetches(
  url: string,
  init: RequestInit,
  fetchImpl: typeof globalThis.fetch,
  fetchFn: typeof globalThis.fetch
) {
  await app.fetch(new Request(url), {}, {});
  await router.fetch(new Request(url));
  await fetchWithTimeout(fetchImpl, url, undefined, 1000);
  await fetchImpl(url, { signal: AbortSignal.timeout(1000) });
  await fetchFn(url, init);
}
