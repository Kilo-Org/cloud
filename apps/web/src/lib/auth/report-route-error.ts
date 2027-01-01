import { captureException } from '@sentry/nextjs';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  buildSanitizedTelemetryError,
  sanitizedErrorName,
  type SanitizeErrorNameOptions,
} from '@/lib/sanitize-error-for-telemetry';

type ReportAuthRouteErrorOptions = {
  event: string;
  route: string;
  operation: string;
  error: unknown;
  message: string | ((context: { errorName: string; errorCode: string | null }) => string);
  nameOptions?: SanitizeErrorNameOptions;
  includeErrorCode?: boolean;
  includeErrorNameTag?: boolean;
  preserveStackFrames?: boolean;
};

/**
 * One structured line per unexpected auth-route exception, plus a fresh,
 * credential-free Error with bounded tags handed to Sentry. The route's event
 * name, SQLSTATE inclusion, error-name tag inclusion, and stack-frame
 * preservation stay configurable so each route's existing contract is kept.
 */
export function reportAuthRouteError({
  event,
  route,
  operation,
  error,
  message,
  nameOptions,
  includeErrorCode = false,
  includeErrorNameTag = false,
  preserveStackFrames = false,
}: ReportAuthRouteErrorOptions): void {
  const errorName = sanitizedErrorName(error, nameOptions);
  const errorCode = includeErrorCode ? getPostgresErrorCode(error) : null;
  console.error(
    JSON.stringify({
      event,
      route,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const reported = buildSanitizedTelemetryError(
    error,
    typeof message === 'function' ? message({ errorName, errorCode }) : message,
    errorName,
    { preserveStackFrames }
  );
  captureException(reported, {
    tags: {
      route,
      operation,
      ...(includeErrorNameTag ? { errorName } : {}),
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}
