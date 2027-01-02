import { captureException } from '@sentry/nextjs';
import { getPostgresErrorCode } from '@/lib/db-errors';
import {
  buildSanitizedReportedError,
  sanitizedErrorName,
  type SanitizedErrorNameOptions,
} from '@/lib/sanitize-error-for-telemetry';

type AuthRouteErrorContext = {
  operation: string;
  errorName: string;
  errorCode: string | null;
};

type ReportAuthRouteErrorOptions = {
  event: string;
  route: string;
  operation: string;
  error: unknown;
  message: string | ((context: AuthRouteErrorContext) => string);
  errorNameOptions?: SanitizedErrorNameOptions;
  includeErrorCode?: boolean;
  includeErrorNameTag?: boolean;
  preserveStack?: boolean;
};

/**
 * Emits one bounded structured line and reports a sanitized Error for an unexpected
 * auth-route exception, preserving each route's event, tags, and stack-frame policy.
 */
export function reportAuthRouteError(options: ReportAuthRouteErrorOptions): void {
  const { event, route, operation, error, preserveStack } = options;
  const errorName = sanitizedErrorName(error, options.errorNameOptions);
  const errorCode = options.includeErrorCode === true ? getPostgresErrorCode(error) : null;
  console.error(
    JSON.stringify({
      event,
      route,
      operation,
      errorName,
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  const message =
    typeof options.message === 'function'
      ? options.message({ operation, errorName, errorCode })
      : options.message;
  const reported = preserveStack
    ? buildSanitizedReportedError(error, errorName, message)
    : Object.assign(new Error(message), { name: errorName });
  captureException(reported, {
    tags: {
      route,
      operation,
      ...(options.includeErrorNameTag === true ? { errorName } : {}),
      ...(errorCode === null ? {} : { errorCode }),
    },
  });
}
