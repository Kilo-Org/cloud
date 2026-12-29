import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionTranscriptFetchError } from './errors';
import { logExportEvent, safeError } from './logging';

const serviceRoot = resolve(import.meta.dirname, '..');

afterEach(() => vi.restoreAllMocks());

function importInPlainNode(modulePath: string) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', `await import(${JSON.stringify(modulePath)})`],
    { cwd: serviceRoot, encoding: 'utf8' }
  );
  if (result.error) throw result.error;
  return result;
}

describe('node module boundaries', () => {
  it.each(['./src/logging.ts', './src/secrets.ts', './src/dispatch.ts', './src/index.ts'])(
    'imports %s without the Workers runtime',
    modulePath => {
      const result = importInPlainNode(modulePath);

      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    }
  );
});

describe('export logging', () => {
  it('logs structured fields with a stable service name', () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    logExportEvent('info', 'export_test_event', {
      exportId: 'export-id',
      generation: 2,
      source: null,
    });

    expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toEqual({
      event: 'export_test_event',
      service: 'user-data-export',
      exportId: 'export-id',
      generation: 2,
      source: null,
    });
  });

  it('classifies errors without exposing messages or stacks', () => {
    const error = Object.assign(new Error('untrusted-error-detail private query text'), {
      code: 'ECONNRESET',
    });

    expect(safeError(error)).toEqual({ errorName: 'Error', errorCode: 'ECONNRESET' });
    expect(JSON.stringify(safeError(error))).not.toContain('untrusted-error-detail');
    expect(JSON.stringify(safeError(error))).not.toContain('query');
  });

  it('does not copy properties from non-error throws', () => {
    expect(safeError({ token: 'untrusted-value', message: 'private' })).toEqual({
      errorName: 'NonErrorThrow',
    });
  });

  it('drops nonstandard names and codes that could contain sensitive text', () => {
    const error = Object.assign(new Error('private'), {
      name: 'Database detail leaked',
      code: 'untrusted-code',
    });

    expect(safeError(error)).toEqual({ errorName: 'Error' });
  });

  it('preserves typed transcript failure fields without exposing the message', () => {
    const error = new SessionTranscriptFetchError(
      'TRANSCRIPT_HTTP_ERROR',
      'http_status',
      'session transcript service responded 503',
      503
    );

    expect(safeError(error)).toEqual({
      errorName: 'SessionTranscriptFetchError',
      errorCode: 'TRANSCRIPT_HTTP_ERROR',
      reason: 'http_status',
      statusCode: 503,
    });
    expect(JSON.stringify(safeError(error))).not.toContain('session transcript service');
  });

  it('omits statusCode for transcript failures without an HTTP response', () => {
    const error = new SessionTranscriptFetchError(
      'TRANSCRIPT_BINDING_MISSING',
      'binding_unavailable',
      'session transcript service binding unavailable'
    );

    expect(safeError(error)).toEqual({
      errorName: 'SessionTranscriptFetchError',
      errorCode: 'TRANSCRIPT_BINDING_MISSING',
      reason: 'binding_unavailable',
    });
  });
});
