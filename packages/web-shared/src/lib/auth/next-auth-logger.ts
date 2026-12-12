import 'server-only';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LoggerInstance } from 'next-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

const errorCodes = {
  SIGNIN_OAUTH_ERROR: true,
  OAUTH_CALLBACK_ERROR: true,
  OAUTH_CALLBACK_HANDLER_ERROR: true,
  OAUTH_PARSE_PROFILE_ERROR: true,
} as const;
const warningCodes = { NEXTAUTH_URL: true, NO_SECRET: true } as const;
const errorLog = sentryLogger('NEXTAUTH', 'error');
const warningLog = sentryLogger('NEXTAUTH', 'warning');
const scopedLog = new AsyncLocalStorage<(code: string) => void>();

export function withScopedOpenAiNextAuthLogging<T>(
  run: () => T,
  onError: (code: string) => void
): T {
  return scopedLog.run(onError, run);
}

// NextAuth v4 installs all handlers on a process-global logger. Every Web
// registration must dispatch by the context of the emission, not the setter.
export function logScopedOpenAiNextAuth(level: 'debug' | 'warn' | 'error', code: string): boolean {
  const onError = scopedLog.getStore();
  if (onError === undefined) return false;
  if (level === 'error' && Object.hasOwn(errorCodes, code)) {
    errorLog(code, { providerId: 'openai' });
    onError(code);
  } else if (level === 'warn' && Object.hasOwn(warningCodes, code)) {
    warningLog(code, { providerId: 'openai' });
  }
  return true;
}

export function guardNextAuthLogger(fallback: Partial<LoggerInstance>): LoggerInstance {
  return {
    debug(code, metadata) {
      if (!logScopedOpenAiNextAuth('debug', code)) fallback.debug?.(code, metadata);
    },
    warn(code, ...metadata: unknown[]) {
      if (!logScopedOpenAiNextAuth('warn', code) && fallback.warn) {
        Reflect.apply(fallback.warn, fallback, [code, ...metadata]);
      }
    },
    error(code, metadata) {
      if (!logScopedOpenAiNextAuth('error', code)) fallback.error?.(code, metadata);
    },
  };
}
