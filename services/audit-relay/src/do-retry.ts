import { withDORetry as withDORetryBase, type DORetryConfig } from '@kilocode/worker-utils';

/**
 * The shared DO retry bound to this service's structured logs: every retry decision is one JSON
 * line carrying the operation, attempt and error fields, like the relay's other console lines.
 * Retry policy itself (fresh stub per attempt, only `retryable` and not `overloaded` errors,
 * default 3 attempts) stays in `@kilocode/worker-utils`.
 */
function logRetry(level: 'warn' | 'error', args: unknown[]): void {
  const [message, fields] = args;
  const entry: Record<string, unknown> = {
    event: 'audit_relay.do_retry',
    message: String(message),
  };
  if (typeof fields === 'object' && fields !== null) Object.assign(entry, fields);
  console[level](JSON.stringify(entry));
}

const logger = {
  warn: (...args: unknown[]) => logRetry('warn', args),
  error: (...args: unknown[]) => logRetry('error', args),
};

export function withDORetry<TStub, TResult>(
  getStub: () => TStub,
  operation: (stub: TStub) => Promise<TResult>,
  operationName: string,
  config?: DORetryConfig
): Promise<TResult> {
  return withDORetryBase(getStub, operation, operationName, config, logger);
}
