import { redactBriefingExcerpt } from '@kilocode/app-shared/agent-briefing';
import type { ErrorHandler } from 'hono';

const MAX_LOGGED_MESSAGE_BYTES = 4 * 1024;
const MAX_LOGGED_STACK_BYTES = 16 * 1024;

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

/**
 * Create a Hono `app.onError` handler that logs the error, with credentials redacted, and
 * returns a 500 JSON response that never carries the error text.
 */
export function createErrorHandler(
  logger: { error: (...args: unknown[]) => void } = console
): ErrorHandler {
  return (err, c) => {
    logger.error('Unhandled error', redactErrorForLog(err));
    return c.json({ error: 'Internal server error' }, 500);
  };
}
