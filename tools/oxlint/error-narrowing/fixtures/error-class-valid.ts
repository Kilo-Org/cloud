declare const error: { name?: string; message?: string; code?: string };
declare const record: { name?: string };
declare const ALLOWED: readonly string[];
declare const allowedSet: Set<string>;

export const acceptsBoth =
  (error instanceof Error || error instanceof DOMException) && ALLOWED.includes(error.name);
export const acceptsBothReversed =
  (error instanceof DOMException || error instanceof Error) && allowedSet.has(error.name);
export const acceptsBothGlobal =
  (error instanceof Error || error instanceof globalThis.DOMException) &&
  ALLOWED.includes(error.name);
export const acceptsBothNegated =
  !(error instanceof Error || error instanceof DOMException) || allowedSet.has(error.name);
export const acceptsDOMExceptionOnly =
  error instanceof DOMException && ALLOWED.includes(error.name);
export const acceptsStructuralRecord =
  typeof record.name === 'string' && allowedSet.has(record.name);
export const acceptsMessage = error instanceof Error && ALLOWED.includes(error.message ?? '');
export const acceptsCode = error instanceof Error && allowedSet.has(error.code ?? '');
export const acceptsOtherNameUse = error instanceof Error ? error.name : 'unknown';
export const acceptsNonAllowlistedComparison =
  error instanceof Error && error.name === 'CustomError';
export const acceptsUnconditionalMembership = ALLOWED.includes(error.name);
export const acceptsConditionalMessage =
  (error instanceof Error ? error.message : '') === 'TimeoutError';

export function shadowedError(error: { name?: string }) {
  class Error {
    name = 'TimeoutError';
  }
  return error instanceof Error && ALLOWED.includes(error.name);
}
