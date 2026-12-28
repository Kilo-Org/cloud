import { CancelledError } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isAlreadyReportedNetworkError, reportAppError } from '@/lib/telemetry/app-error-reporting';
import {
  setTelemetrySink,
  TELEMETRY_DESCRIPTION_KEY,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';
import { createNetworkErrorFetch } from '@/lib/telemetry/network-errors';
import { FINGERPRINT_MESSAGE_LIMIT } from '@/lib/telemetry/sentry-scrub';

let events: TelemetryEvent[] = [];

beforeEach(() => {
  events = [];
  setTelemetrySink(event => {
    events.push(event);
  });
});

afterEach(() => {
  setTelemetrySink(null);
});

describe('isAlreadyReportedNetworkError', () => {
  it('skips a tRPC client error by name', () => {
    const error = new Error('client');
    error.name = 'TRPCClientError';
    expect(isAlreadyReportedNetworkError(error)).toBe(true);
  });

  it.each([
    { data: { code: 'INTERNAL_SERVER_ERROR' } },
    { shape: { data: { code: 'FORBIDDEN' } } },
  ])('skips a tRPC-shaped error %j', metadata => {
    expect(isAlreadyReportedNetworkError(Object.assign(new Error('trpc'), metadata))).toBe(true);
  });

  it('does not skip a non-tRPC error that merely carries a top-level code', () => {
    expect(isAlreadyReportedNetworkError(Object.assign(new Error('fs'), { code: 'ENOENT' }))).toBe(
      false
    );
  });

  it('skips a react-query CancelledError', () => {
    expect(isAlreadyReportedNetworkError(new CancelledError())).toBe(true);
  });

  it('skips a RequestDeadlineError', () => {
    const error = new Error('deadline');
    error.name = 'RequestDeadlineError';
    expect(isAlreadyReportedNetworkError(error)).toBe(true);
  });

  it('skips a RequestDeadlineError nested in a cause chain', () => {
    const error = new Error('deadline');
    error.name = 'RequestDeadlineError';
    const nested = new Error('inner', { cause: error });
    expect(isAlreadyReportedNetworkError(new Error('copy', { cause: nested }))).toBe(true);
  });

  it('does not skip a plain Error', () => {
    expect(isAlreadyReportedNetworkError(new Error('plain'))).toBe(false);
  });

  it('skips user-facing copy that wraps a tRPC error as its cause', () => {
    const server = Object.assign(new Error('operation_in_progress'), {
      data: { code: 'CONFLICT' },
    });
    expect(isAlreadyReportedNetworkError(new Error('copy', { cause: server }))).toBe(true);
  });

  it('does not skip an error whose cause is a plain Error', () => {
    expect(isAlreadyReportedNetworkError(new Error('outer', { cause: new Error('inner') }))).toBe(
      false
    );
  });

  it('does not skip a non-Error throw and never throws on null', () => {
    expect(isAlreadyReportedNetworkError('plain string')).toBe(false);
    expect(isAlreadyReportedNetworkError(null)).toBe(false);
    expect(isAlreadyReportedNetworkError(undefined)).toBe(false);
  });

  it('skips a rejection the fetch wrapper recorded as a transport failure', async () => {
    const rejection = new Error('fetch failed: The network connection was lost.');
    const wrapped = createNetworkErrorFetch(
      vi.fn().mockRejectedValue(rejection) as unknown as typeof fetch
    );

    const rethrown = await wrapped('https://api.kilo.ai/api/openrouter/models').catch(
      (error: unknown) => error
    );

    expect(rethrown).toBe(rejection);
    expect(isAlreadyReportedNetworkError(rethrown)).toBe(true);
  });
});

describe('reportAppError', () => {
  it('files no event for a transport failure the fetch wrapper recorded', async () => {
    const rejection = new Error('fetch failed: Unable to resolve host "api.kilo.ai"');
    const wrapped = createNetworkErrorFetch(
      vi.fn().mockRejectedValue(rejection) as unknown as typeof fetch
    );
    const rethrown = await wrapped('https://api.kilo.ai/api/openrouter/models').catch(
      (error: unknown) => error
    );

    reportAppError(rethrown, { source: 'query', queryKey: ['models'] });

    expect(events).toHaveLength(0);
  });

  it('reports a plain Error at error level with tags and a stable fingerprint', () => {
    const error = new Error('boom');
    const queryKey: unknown[] = [['session', 'list'], { type: 'query' }];

    reportAppError(error, { source: 'query', queryKey });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      error,
      tags: { 'error.subsystem': 'app', 'error.source': 'query' },
      fingerprint: ['app-error', 'query', 'Error', 'boom'],
    });
    expect(events[0]?.extra).toEqual({ queryKey: JSON.stringify(queryKey) });
  });

  it('reports a non-Error throw', () => {
    reportAppError('string failure', { source: 'mutation' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      error: 'string failure',
      tags: { 'error.subsystem': 'app', 'error.source': 'mutation' },
      fingerprint: ['app-error', 'mutation', 'unknown', 'string failure'],
    });
  });

  it('redacts a long opaque run in the fingerprint message and keeps the words', () => {
    reportAppError(new Error('sync failed for abcdefghijklmnopqrst'), { source: 'query' });

    expect(events).toHaveLength(1);
    expect(events[0]?.fingerprint).toEqual([
      'app-error',
      'query',
      'Error',
      'sync failed for [redacted]',
    ]);
  });

  it('strips the volatile host, path, and query from the fingerprint message', () => {
    reportAppError(
      new Error(
        'POST https://api.example.com:8443/api/trpc/session.list?input=abcdefghijklmnopqrst failed'
      ),
      { source: 'mutation' }
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.fingerprint).toEqual([
      'app-error',
      'mutation',
      'Error',
      'POST <host><path> failed',
    ]);
  });

  it('bounds the fingerprint message of a pathologically long error', () => {
    reportAppError(new Error('x'.repeat(200_000)), { source: 'query' });

    const fingerprint = events[0]?.fingerprint ?? [];

    expect(fingerprint).toEqual(['app-error', 'query', 'Error', '[redacted]']);
    expect((fingerprint[3] ?? '').length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
  });

  it('does not report an already-reported tRPC-shaped error', () => {
    reportAppError(Object.assign(new Error('trpc'), { data: { code: 'FORBIDDEN' } }), {
      source: 'query',
    });
    expect(events).toEqual([]);
  });

  it('reports an unrelated error that carries a top-level code', () => {
    reportAppError(Object.assign(new Error('fs'), { code: 'ENOENT' }), { source: 'query' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: 'error' });
  });

  it('files a typed error under its declared fingerprint and tags', () => {
    const error = Object.assign(new Error('typed failure'), {
      [TELEMETRY_DESCRIPTION_KEY]: {
        fingerprint: ['kilo-pass-product-query', 'store-unavailable', 'android', 'play', 'unknown'],
        tags: { 'error.subsystem': 'kilo-pass', 'kilo_pass.platform': 'android' },
        contexts: { kiloPassProductQuery: { productIds: ['kilopass_tier19'] } },
        extra: { storefront: 'play' },
      },
    });

    reportAppError(error, { source: 'query' });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'error',
      error,
      tags: {
        'error.subsystem': 'kilo-pass',
        'error.source': 'query',
        'kilo_pass.platform': 'android',
      },
      contexts: { kiloPassProductQuery: { productIds: ['kilopass_tier19'] } },
      extra: { storefront: 'play' },
      fingerprint: ['kilo-pass-product-query', 'store-unavailable', 'android', 'play', 'unknown'],
    });
  });

  it('files a typed error at its declared level', () => {
    reportAppError(
      Object.assign(new Error('expected outage'), {
        [TELEMETRY_DESCRIPTION_KEY]: { fingerprint: ['expected-outage'], level: 'warning' },
      }),
      { source: 'query' }
    );

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ level: 'warning', fingerprint: ['expected-outage'] });
  });

  it('stays silent for a declared none, which the network layer already owns', () => {
    reportAppError(
      Object.assign(new Error('stale token'), {
        [TELEMETRY_DESCRIPTION_KEY]: {
          fingerprint: ['transcription-models-fetch', 'http.401'],
          level: 'warning',
          report: 'none',
          tags: { 'error.subsystem': 'transcription-models', 'http.status': 401 },
        },
      }),
      { source: 'query' }
    );

    expect(events).toEqual([]);
  });

  it.each([
    { fingerprint: [] },
    { fingerprint: ['expected-outage'], level: 'info' },
    { fingerprint: ['expected-outage'], report: 'always' },
  ])('ignores malformed declared telemetry %j and keeps the generic fingerprint', declared => {
    reportAppError(Object.assign(new Error('boom'), { [TELEMETRY_DESCRIPTION_KEY]: declared }), {
      source: 'query',
    });

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tags: { 'error.subsystem': 'app', 'error.source': 'query' },
      fingerprint: ['app-error', 'query', 'Error', 'boom'],
    });
  });

  it('does not report a CancelledError', () => {
    reportAppError(new CancelledError(), { source: 'query' });
    expect(events).toEqual([]);
  });

  it('never throws on a circular or hostile query key and still reports', () => {
    const circular: unknown[] = [];
    circular.push(circular);
    const hostile = {
      get boom(): never {
        throw new Error('hostile getter');
      },
    };

    expect(() => {
      reportAppError(new Error('x'), { source: 'query', queryKey: circular });
    }).not.toThrow();
    expect(() => {
      reportAppError(new Error('y'), { source: 'query', queryKey: hostile });
    }).not.toThrow();

    expect(events).toHaveLength(2);
    expect(typeof events[0]?.extra?.queryKey).toBe('string');
    expect(typeof events[1]?.extra?.queryKey).toBe('string');
  });
});
