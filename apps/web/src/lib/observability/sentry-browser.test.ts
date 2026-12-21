import * as Sentry from '@sentry/nextjs';
import type { ErrorEvent } from '@sentry/nextjs';
import {
  captureBrowserException,
  isBenignBrowserNoise,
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
});

describe('captureBrowserException', () => {
  it('forwards to Sentry.mockCaptureException (used by global-error and MessageErrorBoundary)', () => {
    const error = new Error('render failed');
    captureBrowserException(error);
    expect(mockCaptureException).toHaveBeenCalledWith(error);
  });
});
