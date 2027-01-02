declare const input: RequestInit;
declare const args: unknown[];
declare const flag: boolean;
declare const githubFetch: typeof fetch | null;
declare const binding: { fetch: typeof globalThis.fetch };
declare const deps: { fetch: typeof globalThis.fetch };
declare function makeSignal(): AbortSignal;

export async function invalidFetches(url: string, init: RequestInit) {
  const timeoutSignal = AbortSignal.timeout(1000);
  await fetch(url); // reported
  await fetch(url, {}); // reported
  await fetch(url, { headers: {} }); // reported
  await fetch(url, undefined); // reported
  await fetch(url, { signal: undefined }); // reported
  await fetch(url, { signal: input.signal }); // reported
  await fetch(url, { signal: makeSignal() }); // reported
  await fetch(url, { signal: AbortSignal.any([input.signal]) }); // reported
  await fetch(url, { signal: AbortSignal.any([]) }); // reported
  await fetch(url, { ...(flag ? { signal: input.signal } : {}) }); // reported
  await fetch(url, { ...(flag ? { signal: AbortSignal.timeout(5) } : {}) }); // reported
  await fetch(url, { ...(flag ? { signal: timeoutSignal } : { headers: {} }) }); // reported
  const localOptions = { headers: {} };
  await fetch(url, localOptions); // reported
  const localSignalOptions = { signal: input.signal };
  await fetch(url, localSignalOptions); // reported
  await globalThis.fetch(url); // reported
  await globalThis.fetch(url, { redirect: 'manual' }); // reported
  await (githubFetch ?? fetch)(url); // reported
  await (githubFetch ?? fetch)(url, { signal: input.signal }); // reported
  await (flag ? fetch : githubFetch)(url); // reported
  await fetch(url, { ...localOptions, signal: undefined }); // reported
  await fetch(url, init ?? {}); // reported
  await fetch(url, flag ? init : {}); // reported
  await fetch(url, { signal: AbortSignal.timeout(1000), ...init }); // reported
  await fetch(url, { signal: input.signal, ...init }); // reported
  await fetch(url, { signal: AbortSignal.any(AbortSignal.timeout(1000)) }); // reported
  await fetch(url, { signal: AbortSignal.any(timeoutSignal) }); // reported
  await fetch(url, { signal: AbortSignal.any(...[AbortSignal.timeout(1000)]) }); // reported
  await fetch(...args, { signal: AbortSignal.timeout(1000) }); // reported
  await binding.fetch(url); // reported
  await binding.fetch(new Request(url)); // reported
  await deps.fetch(url, {}); // reported
}

export async function invalidInjectedFetches(
  url: string,
  fetch: typeof globalThis.fetch,
  fetchImpl: typeof globalThis.fetch,
  fetchFn: typeof globalThis.fetch,
  init: RequestInit
) {
  await fetch(url); // reported
  await fetch(url, { signal: input.signal }); // reported
  await fetchImpl(url); // reported
  await fetchImpl(url, {}); // reported
  await fetchFn(url); // reported
  await fetchFn(url, { signal: input.signal }); // reported
  await fetchFn(url, init);
}
