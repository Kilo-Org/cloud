declare const result: { error: unknown };

export function positive(error: unknown): string {
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout'; // reported
  if (error instanceof Error && error.name === 'AbortError') return 'abort'; // reported
  if (!(error instanceof Error) || error.name !== 'TimeoutError') return 'retry'; // reported
  if (error instanceof Error && !(error.name === 'TimeoutError')) return 'not-timeout'; // reported
  if (error instanceof Error && error.name === 'AbortError') return 'abort'; // reported
  const timedOut =
    error instanceof Error &&
    (error.name === 'TimeoutError' || // reported
      error.name === 'AbortError'); // reported
  const label = error instanceof Error && error.name === 'AbortError' ? 'a' : 'b'; // reported
  if (result.error instanceof Error && result.error.name === 'TimeoutError') return 'x'; // reported
  return timedOut || label ? 'timeout' : '';
}
