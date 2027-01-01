import { captureException } from '@sentry/nextjs';
import { sanitizedErrorCode, sanitizedErrorName } from '@/lib/sanitize-error-for-telemetry';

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
