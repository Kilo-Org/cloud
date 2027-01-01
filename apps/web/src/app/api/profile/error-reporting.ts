import { captureException } from '@sentry/nextjs';
import { sanitizedErrorName } from '@/lib/sanitize-error-for-telemetry';

const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function rawErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && error.code !== undefined) return error.code;
  const cause = 'cause' in error ? error.cause : undefined;
  if (typeof cause === 'object' && cause !== null && 'code' in cause) return cause.code;
  return undefined;
}

function sanitizedErrorCode(error: unknown): string | undefined {
  const code = rawErrorCode(error);
  if (code === undefined || code === null) return undefined;
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : 'Unknown';
}

/** One structured line per profile route failure: bounded metadata only. */
export function reportProfileRouteError({
  event,
  route,
  operation,
  error,
}: {
  event: string;
  route: string;
  operation: string;
  error: unknown;
}): void {
  const errorCode = sanitizedErrorCode(error);
  console.error(
    JSON.stringify({
      event,
      route,
      operation,
      errorName: sanitizedErrorName(error),
      ...(errorCode !== undefined && { errorCode }),
    })
  );
  captureException(error, { tags: { route, operation } });
}
