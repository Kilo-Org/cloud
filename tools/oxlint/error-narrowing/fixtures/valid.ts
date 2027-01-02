declare const error: { name?: string; message?: string; code?: string };
declare const a: string;
declare const b: string;

export const acceptsBothPositive =
  (error instanceof Error || error instanceof DOMException) && error.name === 'TimeoutError';
export const acceptsBothReversed =
  (error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError';
export const acceptsBothNegated =
  !(error instanceof Error || error instanceof DOMException) || error.name !== 'TimeoutError';
export const acceptsBothNegatedReversed =
  !(error instanceof DOMException || error instanceof Error) || error.name !== 'TimeoutError';
export const acceptsGlobalDOMException =
  (error instanceof Error || error instanceof globalThis.DOMException) &&
  error.name === 'AbortError';
export const acceptsDOMExceptionOnly =
  error instanceof DOMException && error.name === 'TimeoutError';
export const acceptsOtherErrorName = error instanceof Error && error.name === 'TypeError';
export const acceptsRangeError = error instanceof Error && error.name === 'RangeError';
export const acceptsMessageProperty = error instanceof Error && error.message === 'TimeoutError';
export const acceptsCodeProperty = error instanceof Error && error.code === 'AbortError';
export const acceptsOptionalMessage =
  error instanceof Error && error.message?.includes('TimeoutError');
export const acceptsConditionalMessage =
  (error instanceof Error ? error.message : '') === 'TimeoutError';
export const acceptsConditionalOtherName =
  (error instanceof Error ? error.name : '') === 'RangeError';
export const acceptsConditionalDOMException =
  (error instanceof DOMException ? error.name : '') === 'TimeoutError';
export const acceptsConditionalBoth =
  (error instanceof Error || error instanceof DOMException ? error.name : '') === 'TimeoutError';
export const acceptsConditionalAlternateDOMException =
  (error instanceof Error ? error.name : error instanceof DOMException ? error.name : '') ===
  'TimeoutError';
export const acceptsNegatedConjunction = !(error instanceof Error) && error.name === 'TimeoutError';
export const acceptsDisjunction = error instanceof Error || error.name === 'TimeoutError';
export const acceptsNegatedConditional =
  (!(error instanceof Error) ? error.name : '') === 'TimeoutError';
export const acceptsSiblingDOMExceptionBranch =
  (error instanceof DOMException && error.name === 'TimeoutError') ||
  (error instanceof Error ? error.name : '') === 'TimeoutError';
export const acceptsUnconditionalDOMExceptionBranch =
  (error instanceof Error && error.name === 'TimeoutError') || error instanceof DOMException;
export const acceptsChainedConjunction =
  !(a === b) &&
  (error instanceof Error || error instanceof DOMException) &&
  error.name === 'TimeoutError';

export function shadowedError(error: { name?: string }) {
  class Error {
    name = 'TimeoutError';
  }
  return error instanceof Error && error.name === 'TimeoutError';
}
