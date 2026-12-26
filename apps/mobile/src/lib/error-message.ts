/**
 * A mutation error carries a message worth showing inline when it is an `Error`
 * with non-whitespace text; otherwise callers supply their own fallback copy.
 */
export function hasUsableMessage(error: unknown): error is Error {
  return error instanceof Error && error.message.trim().length > 0;
}
