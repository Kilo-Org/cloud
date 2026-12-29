import { afterEach, describe, expect, jest, test } from '@jest/globals';
import type { Breadcrumb } from '@sentry/nextjs';
import { RESTRICTED_DATA_COLLECTION } from '@kilocode/web-shared/lib/observability/sentry-data-collection';

type InitOptions = {
  dsn?: string;
  tracesSampleRate?: number;
  tracesSampler?: (context: unknown) => number;
  ignoreSpans?: RegExp[];
  replaysSessionSampleRate?: number;
  replaysOnErrorSampleRate?: number;
  normalizeDepth?: number;
  attachStacktrace?: boolean;
  dataCollection?: unknown;
  beforeBreadcrumb?: (breadcrumb: Breadcrumb) => Breadcrumb | null;
  beforeSend?: (event: unknown) => unknown;
};

const env = process.env as Record<string, string | undefined>;
const originalDsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
const originalNodeEnv = process.env.NODE_ENV;

afterEach(() => {
  if (originalDsn === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  else process.env.NEXT_PUBLIC_SENTRY_DSN = originalDsn;
  env.NODE_ENV = originalNodeEnv;
});

async function loadClientInitializer(dsn: string | undefined) {
  if (dsn === undefined) delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  else process.env.NEXT_PUBLIC_SENTRY_DSN = dsn;
  env.NODE_ENV = 'production';

  const on = jest.fn();
  const init = jest.fn((_options: unknown) => ({ on }));
  const captureRouterTransitionStart = jest.fn();

  await jest.isolateModulesAsync(async () => {
    jest.doMock('@sentry/nextjs', () => ({
      init,
      captureRouterTransitionStart,
      captureException: jest.fn(),
    }));
    await import('../../instrumentation-client');
  });

  return { init, on, captureRouterTransitionStart };
}

describe('browser Sentry initializer', () => {
  test('uses the shared base options plus browser-specific settings and hooks', async () => {
    const { init, on } = await loadClientInitializer('https://example.invalid/1');

    expect(init).toHaveBeenCalledTimes(1);
    const options = init.mock.calls[0]?.[0] as InitOptions;

    expect(options.tracesSampleRate).toBe(0);
    expect(options.tracesSampler?.({})).toBe(0);
    expect(options.ignoreSpans?.some(pattern => pattern.test('some span name'))).toBe(true);
    expect(options.normalizeDepth).toBe(5);
    expect(options.attachStacktrace).toBe(false);
    expect(options.dataCollection).toEqual(RESTRICTED_DATA_COLLECTION);
    expect(options.replaysSessionSampleRate).toBe(0);
    expect(options.replaysOnErrorSampleRate).toBe(0);

    const breadcrumb = options.beforeBreadcrumb?.({
      category: 'navigation',
      data: {
        from: '/a?token=secret#frag',
        to: '/b?token=secret#frag',
        url: '/c?token=secret#frag',
      },
    });
    expect(breadcrumb).toEqual({
      category: 'navigation',
      data: { from: '/a', to: '/b', url: '/c' },
    });

    const unchanged = {
      category: 'ui.click',
      data: { url: 'https://app.kilo.ai/chat', note: 'user@example.com' },
    };
    const unchangedResult = options.beforeBreadcrumb?.(unchanged);
    expect(unchangedResult).toBe(unchanged);
    expect(unchangedResult?.data?.note).toBe('user@example.com');
    expect(options.beforeBreadcrumb?.({ category: 'console', message: 'log line' })).toBeNull();

    expect(on).toHaveBeenCalledWith('createDsc', expect.any(Function));
    const dropName = on.mock.calls[0]?.[1] as (dsc: Record<string, string>) => void;
    const dsc = { trace_id: 't', transaction: 'GET /share/fake-share-path' };
    dropName(dsc);
    expect(dsc).toEqual({ trace_id: 't' });
  });

  test('does not initialize without a DSN', async () => {
    const { init } = await loadClientInitializer(undefined);

    expect(init).not.toHaveBeenCalled();
  });
});
