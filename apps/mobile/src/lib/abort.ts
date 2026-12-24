/** Throws an `AbortError` when `signal` has already been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  const error = new Error('Aborted');
  error.name = 'AbortError';
  throw error;
}
