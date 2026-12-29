import { SessionTranscriptFetchError } from './errors';

type LogLevel = 'info' | 'warn' | 'error';

export type ExportFields = Record<string, boolean | number | string | null | undefined>;

/**
 * Summarize an error for structured logs without exposing raw messages, stacks, or values.
 */
export type SafeErrorFields = {
  errorName: string;
  errorCode?: string | number;
  reason?: string;
  statusCode?: number;
};

export function safeError(error: unknown): SafeErrorFields {
  if (!(error instanceof Error)) return { errorName: 'NonErrorThrow' };
  const code = (error as Error & { code?: unknown }).code;
  const errorName = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error';
  if (error instanceof SessionTranscriptFetchError) {
    return {
      errorName,
      errorCode: error.code,
      reason: error.reason,
      ...(error.statusCode === undefined ? {} : { statusCode: error.statusCode }),
    };
  }
  const errorCode =
    typeof code === 'number'
      ? code
      : typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code)
        ? code
        : undefined;
  return {
    errorName,
    ...(errorCode === undefined ? {} : { errorCode }),
  };
}

export function logExportEvent(level: LogLevel, event: string, fields: ExportFields = {}): void {
  const value = JSON.stringify({ event, service: 'user-data-export', ...fields });
  if (level === 'error') console.error(value);
  else if (level === 'warn') console.warn(value);
  else console.log(value);
}
