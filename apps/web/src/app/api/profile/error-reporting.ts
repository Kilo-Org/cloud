import { captureException } from '@sentry/nextjs';

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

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
