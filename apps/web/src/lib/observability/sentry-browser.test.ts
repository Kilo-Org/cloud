import * as Sentry from '@sentry/nextjs';
import type { Breadcrumb, ErrorEvent } from '@sentry/nextjs';
import {
  captureBrowserException,
  isBenignBrowserNoise,
  redactEmailsDeep,
  scrubBrowserSentryBreadcrumb,
  scrubBrowserSentryEvent,
} from './sentry-browser';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const mockCaptureException = Sentry.captureException as jest.Mock;

function baseEvent(overrides: Partial<ErrorEvent> = {}): ErrorEvent {
  const event: ErrorEvent = {
    type: undefined,
    exception: { values: [{ type: 'TypeError', value: 'boom for user@example.com' }] },
    request: {
      url: 'https://app.example.com/chat?token=secret123&foo=bar#frag',
      query_string: 'token=secret123',
      headers: {
        authorization: 'Bearer abcdefghijklmnopqrstuvwxyz',
        'x-api-key': 'k',
        accept: 'text/html',
      },
      cookies: { session: 'abc' },
    },
    user: { id: 'u1', email: 'user@example.com' },
  };
  return Object.assign(event, overrides);
}

describe('scrubBrowserSentryEvent', () => {
  it('strips query params, auth headers, user and emails but keeps genuine exceptions', () => {
    const result = scrubBrowserSentryEvent(baseEvent());
    expect(result).not.toBeNull();
    expect(result?.request?.url).toBe('https://app.example.com/chat');
    expect(result?.request?.query_string).toBeUndefined();
    expect(result?.request?.headers?.authorization).toBeUndefined();
    expect(result?.request?.headers?.['x-api-key']).toBeUndefined();
    expect(result?.user).toBeUndefined();
    expect(result?.exception?.values?.[0]?.value).not.toContain('user@example.com');
    expect(result?.exception?.values?.[0]?.value).toContain('boom');
    expect(JSON.stringify(result)).not.toContain('secret123');
  });

  it('redacts emails in extra, contexts, tags and breadcrumbs', () => {
    const result = scrubBrowserSentryEvent(
      baseEvent({
        extra: { note: 'for user@example.com', nested: { list: ['other@example.com'] } },
        contexts: { custom: { owner: 'ctx@example.com' } },
        tags: { actor: 'tag@example.com' },
        breadcrumbs: [
          { message: 'clicked by crumb@example.com', data: { who: 'data@example.com' } },
        ],
      })
    );
    expect(result).not.toBeNull();
    const serialized = JSON.stringify(result);
    for (const email of [
      'user@example.com',
      'other@example.com',
      'ctx@example.com',
      'tag@example.com',
      'crumb@example.com',
      'data@example.com',
    ]) {
      expect(serialized).not.toContain(email);
    }
    expect(serialized).toContain('[Filtered]');
  });

  it('redacts emails in logentry, transaction, fingerprint, headers and URL path', () => {
    const event = baseEvent({
      logentry: { message: 'saving for log@example.com', params: ['param@example.com'] },
      transaction: '/users/txn@example.com/settings',
      fingerprint: ['fp@example.com'],
    });
    if (event.request) {
      event.request.url = 'https://app.example.com/invite/url@example.com/enc%40example.com?x=1';
      event.request.headers = { ...event.request.headers, 'user-agent': 'Bot hdr@example.com' };
    }
    const result = scrubBrowserSentryEvent(event);
    expect(result).not.toBeNull();
    const serialized = JSON.stringify(result);
    for (const email of [
      'log@example.com',
      'param@example.com',
      'txn@example.com',
      'fp@example.com',
      'url@example.com',
      'hdr@example.com',
    ]) {
      expect(serialized).not.toContain(email);
    }
    expect(result?.request?.url).toBe('https://app.example.com/invite/[Filtered]/[Filtered]');
  });

  it('redacts every path through shared references and cycles', () => {
    const shared = { owner: 'shared@example.com' };
    const cyclic: Record<string, unknown> = { owner: 'cycle@example.com' };
    cyclic.self = cyclic;
    const redacted = redactEmailsDeep({
      first: shared,
      second: shared,
      list: [shared],
      cyclic,
    }) as {
      first: { owner: string };
      second: { owner: string };
      list: Array<{ owner: string }>;
      cyclic: { owner: string; self: { owner: string } };
    };
    expect(redacted.first.owner).toBe('[Filtered]');
    expect(redacted.second.owner).toBe('[Filtered]');
    expect(redacted.list[0]?.owner).toBe('[Filtered]');
    expect(redacted.cyclic.owner).toBe('[Filtered]');
    expect(redacted.cyclic.self.owner).toBe('[Filtered]');
    expect(redacted.second).not.toBe(shared);
    expect(redacted.cyclic.self).not.toBe(cyclic);
  });

  it('redacts emails in object keys without dropping colliding entries', () => {
    const result = scrubBrowserSentryEvent(
      baseEvent({
        extra: {
          'user@example.com': 1,
          'other@example.com': 2,
          plain: { 'nested@example.com': 'x' },
        },
      })
    );
    expect(result).not.toBeNull();
    expect(result?.extra).toEqual({
      '[Filtered]': 1,
      '[Filtered]#2': 2,
      plain: { '[Filtered]': 'x' },
    });
    expect(JSON.stringify(result?.extra)).not.toContain('@example.com');
  });

  it('keeps keys named like Object.prototype members unchanged', () => {
    const result = scrubBrowserSentryEvent(
      baseEvent({ extra: { constructor: 'a', toString: 'b', 'x@example.com': 'c' } })
    );
    expect(result?.extra).toEqual({ constructor: 'a', toString: 'b', '[Filtered]': 'c' });
  });

  it('drops ResizeObserver loop noise', () => {
    const event = baseEvent({
      exception: {
        values: [
          { type: 'Error', value: 'ResizeObserver loop completed with undelivered notifications.' },
        ],
      },
    });
    expect(isBenignBrowserNoise(event)).toBe(true);
    expect(scrubBrowserSentryEvent(event)).toBeNull();
  });

  it('drops browser-extension script errors', () => {
    const event = baseEvent({
      exception: {
        values: [
          {
            type: 'Error',
            value: 'boom',
            stacktrace: { frames: [{ filename: 'chrome-extension://abc/content.js' }] },
          },
        ],
      },
    });
    expect(scrubBrowserSentryEvent(event)).toBeNull();
  });

  it('keeps app errors wrapped by an outer extension frame', () => {
    const event = baseEvent({
      exception: {
        values: [
          {
            type: 'Error',
            value: 'boom',
            stacktrace: {
              frames: [
                { filename: 'chrome-extension://abc/inject.js' },
                { filename: 'https://app.example.com/_next/static/chunks/app.js' },
              ],
            },
          },
        ],
      },
    });
    expect(isBenignBrowserNoise(event)).toBe(false);
    expect(scrubBrowserSentryEvent(event)).not.toBeNull();
  });

  it('drops errors originating in a safari web extension frame', () => {
    const event = baseEvent({
      exception: {
        values: [
          {
            type: 'Error',
            value: 'boom',
            stacktrace: {
              frames: [
                { filename: 'https://app.example.com/_next/static/chunks/app.js' },
                { filename: 'safari-web-extension://abc/content.js' },
              ],
            },
          },
        ],
      },
    });
    expect(scrubBrowserSentryEvent(event)).toBeNull();
  });
});

describe('scrubBrowserSentryBreadcrumb', () => {
  it('strips query and fragment from navigation breadcrumb urls', () => {
    const result = scrubBrowserSentryBreadcrumb({
      category: 'navigation',
      data: {
        from: 'https://app.kilo.ai/admin/secrets#confirm_code=secret123&request_id=abc',
        to: 'https://app.kilo.ai/chat?token=secret123',
        url: 'https://app.kilo.ai/x?y=1#z',
      },
    });
    expect(result?.data?.from).toBe('https://app.kilo.ai/admin/secrets');
    expect(result?.data?.to).toBe('https://app.kilo.ai/chat');
    expect(result?.data?.url).toBe('https://app.kilo.ai/x');
    expect(JSON.stringify(result)).not.toContain('secret123');
    expect(JSON.stringify(result)).not.toContain('confirm_code');
  });

  it('drops console breadcrumbs before collection', () => {
    expect(scrubBrowserSentryBreadcrumb({ category: 'console', message: 'log line' })).toBeNull();
  });

  it('returns the same breadcrumb and data when no URL field changes', () => {
    const nested = { owner: 'user@example.com' };
    const data = { url: 'https://app.kilo.ai/chat', nested };
    const breadcrumb: Breadcrumb = { category: 'navigation', data };

    const result = scrubBrowserSentryBreadcrumb(breadcrumb);
    if (!result) throw new Error('expected breadcrumb to be kept');

    expect(result).toBe(breadcrumb);
    expect(result.data).toBe(data);
    expect(result.data?.nested).toBe(nested);
    expect(result.data?.nested.owner).toBe('user@example.com');
  });

  it('only shallow-copies changed fields without deep-cloning or regex scrubbing', () => {
    let enumerations = 0;
    const nested = { owner: 'user@example.com' };
    const data = new Proxy<Record<string, unknown>>(
      {
        from: '/a?query=1#frag',
        to: '/b?query=2',
        url: '/c?query=3',
        nested,
        note: 'contact user@example.com',
      },
      {
        ownKeys(target) {
          enumerations += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    const breadcrumb: Breadcrumb = {
      category: 'navigation',
      message: 'visit user@example.com',
      data,
    };

    const result = scrubBrowserSentryBreadcrumb(breadcrumb);
    if (!result) throw new Error('expected breadcrumb to be kept');

    expect(result).not.toBe(breadcrumb);
    expect(result.data).not.toBe(data);
    expect(result.data?.from).toBe('/a');
    expect(result.data?.to).toBe('/b');
    expect(result.data?.url).toBe('/c');
    expect(result.data?.nested).toBe(nested);
    expect(result.data?.note).toBe('contact user@example.com');
    expect(result.message).toBe('visit user@example.com');
    expect(enumerations).toBe(1);
  });
});

describe('captureBrowserException', () => {
  it('forwards to Sentry.mockCaptureException (used by global-error and MessageErrorBoundary)', () => {
    const error = new Error('render failed');
    captureBrowserException(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error);
  });
});
