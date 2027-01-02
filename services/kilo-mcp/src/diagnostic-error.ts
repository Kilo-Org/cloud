const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,40}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/**
 * Extract only a bounded machine error code (for example `ECONNREFUSED` from
 * a fetch `cause.code`) for structured diagnostics. Never returns messages or
 * arbitrary thrown values, which may contain URLs, tokens, or payload text.
 */
export function diagnosticErrorCode(error: unknown): string | undefined {
  const candidates = [error, (error as { cause?: unknown } | null)?.cause];
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const code = (candidate as { code?: unknown }).code;
    if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  }
  return undefined;
}

export function diagnosticErrorName(error: unknown): string {
  // AbortSignal.timeout() and aborted fetches reject with a DOMException, which
  // is not an Error subclass in every runtime (for example Workers).
  if (
    (error instanceof Error ||
      (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
    SAFE_ERROR_NAME.test(error.name)
  )
    return error.name;
  return 'NonError';
}
