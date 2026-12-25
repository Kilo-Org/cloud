import { redactBriefingExcerpt } from '@kilocode/app-shared/agent-briefing';
import type { Context, ErrorHandler } from 'hono';
import { matchedRoutes } from 'hono/route';

const MAX_LOGGED_MESSAGE_BYTES = 4 * 1024;
const MAX_LOGGED_STACK_BYTES = 16 * 1024;
const INTERNAL_SERVER_ERROR_STATUS = 500;
const UNKNOWN_ROUTE = 'unknown';
const UNKNOWN_METHOD = 'OTHER';
const UNKNOWN_ERROR_CLASS = 'UnknownError';
const KNOWN_HTTP_METHODS = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);
const KNOWN_ERROR_CLASSES = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
]);

/** Redacts credentials and bounds error log fields to the shared log size limits. */
export function redactErrorForLog(err: unknown): { error: string; stack: string | undefined } {
  const stack = err instanceof Error ? err.stack : undefined;
  return {
    error: redactBriefingExcerpt(
      err instanceof Error ? err.message : String(err),
      MAX_LOGGED_MESSAGE_BYTES
    ),
    stack: stack === undefined ? undefined : redactBriefingExcerpt(stack, MAX_LOGGED_STACK_BYTES),
  };
}

function routeForLog(c: Context): string {
  try {
    const route = matchedRoutes(c).at(-1)?.path;
    return route?.startsWith('/') ? route : UNKNOWN_ROUTE;
  } catch {
    return UNKNOWN_ROUTE;
  }
}

function methodForLog(method: string): string {
  const upperMethod = method.toUpperCase();
  return KNOWN_HTTP_METHODS.has(upperMethod) ? upperMethod : UNKNOWN_METHOD;
}

function errorClassForLog(err: unknown): string {
  if (err instanceof Error && KNOWN_ERROR_CLASSES.has(err.name)) return err.name;
  return UNKNOWN_ERROR_CLASS;
}

/**
 * Create a Hono `app.onError` handler that logs the error, with credentials redacted, and
 * returns a 500 JSON response that never carries the error text.
 */
export function createErrorHandler(
  logger: { error: (...args: unknown[]) => void } = console
): ErrorHandler {
  return (err, c) => {
    logger.error('Unhandled error', {
      ...redactErrorForLog(err),
      route: routeForLog(c),
      method: methodForLog(c.req.method),
      status: INTERNAL_SERVER_ERROR_STATUS,
      errorClass: errorClassForLog(err),
    });
    return c.json({ error: 'Internal server error' }, INTERNAL_SERVER_ERROR_STATUS);
  };
}
