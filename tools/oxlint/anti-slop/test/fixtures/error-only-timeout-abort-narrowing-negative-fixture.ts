declare const result: { error: unknown };

export function negative(error: unknown, other: unknown): string {
  if ((error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError') {
    return 'a';
  }
  if (error instanceof DOMException && error.name === 'AbortError') return 'b';
  if (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    error.name === 'TimeoutError'
  ) {
    return 'c';
  }
  if (error instanceof Error && 'name' in error && error.name === 'TimeoutError') return 'd';
  if (error instanceof Error && error.name === 'TypeError') return 'e';
  if (error instanceof Error && error.message === 'TimeoutError') return 'f';
  if (error instanceof Error && '_tag' in error && error._tag === 'TimeoutError') return 'g';
  if (error.name === 'AbortError') return 'h';
  if (error instanceof Error && other.name === 'TimeoutError') return 'i';
  if (error instanceof Error && error.name.startsWith('TimeoutError')) return 'j';
  return result.error ? 'k' : 'l';
}
