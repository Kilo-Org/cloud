declare function withTimeoutSignal<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  outerSignal?: AbortSignal | null
): Promise<T>;
declare function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response>;

const controller = new AbortController();
const other = { timeout: (ms: number) => ms };
const fakeGlobal = { AbortSignal: { timeout: (ms: number) => ms } };
const wrapped = { AbortSignal: { timeout: (ms: number) => ms } };

export const validHelpers = async () => {
  const signal = await withTimeoutSignal(1_000, async () => controller.signal);
  const response = await fetchWithTimeout(fetch, 'https://example.test/', undefined, 1_000);
  return { signal, response };
};

export const validStaticMethods = [
  AbortSignal.abort(),
  AbortSignal.any([controller.signal]),
  globalThis.AbortSignal.abort(),
];

export const validTimeoutMethods = [
  other.timeout(1_000),
  fakeGlobal.AbortSignal.timeout(1_000),
  wrapped['AbortSignal'].timeout(1_000),
  setTimeout(() => undefined, 1_000),
];
