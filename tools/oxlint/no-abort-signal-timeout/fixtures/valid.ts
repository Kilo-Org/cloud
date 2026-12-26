const ms = 1_000;
const signal = new AbortController().signal;
const other = { timeout: (value: number) => value };

declare function withTimeoutSignal<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>
): Promise<T>;
declare function fetchWithTimeout(
  fetchImpl: typeof fetch,
  input: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response>;

export const validCalls = () => [
  withTimeoutSignal(ms, async () => undefined),
  fetchWithTimeout(fetch, 'https://example.invalid/', undefined, ms),
  new AbortController(),
  AbortSignal.any([signal]),
  AbortSignal.abort(new Error('cancelled')),
  other.timeout(ms),
  globalThis.AbortSignal.any([signal]),
];
