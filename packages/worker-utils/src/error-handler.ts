import { redactBriefingExcerpt } from '@kilocode/app-shared/agent-briefing';
import type { ErrorHandler } from 'hono';

const MAX_LOGGED_MESSAGE_BYTES = 4 * 1024;
const MAX_LOGGED_STACK_BYTES = 16 * 1024;

/**
 * Create a Hono `app.onError` handler that logs the error, with credentials redacted, and
 * returns a 500 JSON response that never carries the error text.
 */
export function createErrorHandler(
  logger: { error: (...args: unknown[]) => void } = console
): ErrorHandler {
  return (err, c) => {
    const stack = err instanceof Error ? err.stack : undefined;
    logger.error('Unhandled error', {
      error: redactBriefingExcerpt(
        err instanceof Error ? err.message : String(err),
        MAX_LOGGED_MESSAGE_BYTES
      ),
      stack: stack === undefined ? undefined : redactBriefingExcerpt(stack, MAX_LOGGED_STACK_BYTES),
    });
    return c.json({ error: 'Internal server error' }, 500);
  };
}
