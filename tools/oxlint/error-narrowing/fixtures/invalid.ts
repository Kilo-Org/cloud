declare const error: { name?: string };
declare const a: string;
declare const b: string;

export const v1 = error instanceof Error && error.name === 'TimeoutError'; // reported
export const v2 = error instanceof Error && error.name === 'AbortError'; // reported
export const v3 = error instanceof globalThis.Error && error.name === 'TimeoutError'; // reported
export const v4 = !(error instanceof Error) || error.name !== 'TimeoutError'; // reported
export const v5 = error.name === 'AbortError' && error instanceof Error; // reported
export const v6 = 'TimeoutError' === (error as Error).name && error instanceof Error; // reported
export const v7 =
  error instanceof Error && // reported
  (error.name === 'TimeoutError' || error.name === 'AbortError');
export const v8 =
  !(error instanceof Error) || // reported
  (error.name !== 'TimeoutError' && error.name !== 'AbortError');
export const v9 = error instanceof Error && error?.name === 'TimeoutError'; // reported
export const v10 = (error as Error) instanceof Error && error.name === 'AbortError'; // reported
export const v11 = (error instanceof Error ? error.name : '') === 'TimeoutError'; // reported
export const v12 = 'AbortError' === (error instanceof Error ? error.name : ''); // reported
export const v13 = (error instanceof Error ? error.name : '') !== 'AbortError'; // reported
export const v14 =
  !(error instanceof globalThis.Error) || // reported
  error.name !== 'TimeoutError';
export const v15 = error.name !== 'TimeoutError' || !(error instanceof Error); // reported
export const v16 = !(error instanceof Error) || error?.name !== 'AbortError'; // reported
export const v17 =
  (error instanceof Error && error.name === 'TimeoutError') || // reported
  (error instanceof DOMException && error.name === 'AbortError');
export const v18 =
  error instanceof Error && // reported
  !(error instanceof DOMException) &&
  error.name === 'TimeoutError';
export const v19 =
  error instanceof Error && // reported
  (error.name === 'TimeoutError' || a === b);
export const v20 =
  !(a === b) &&
  error instanceof Error && // reported
  error.name === 'TimeoutError';
