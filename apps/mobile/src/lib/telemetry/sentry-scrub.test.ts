import { describe, expect, it } from 'vitest';

import {
  NETWORK_BODY_CONTEXT,
  scrubBreadcrumb,
  scrubEvent as scrubEventOrDrop,
} from './sentry-scrub';
import { scrubEvent } from './sentry-scrub.test-helpers';

describe('scrubEvent', () => {
  it('strips query strings from request.url', () => {
    const event = {
      request: { url: 'https://api.example.com/trpc/getUser?input=%7B%22id%22%3A%221%22%7D' },
    };

    const result = scrubEvent(event);

    expect(result.request.url).toBe('https://api.example.com/trpc/getUser');
  });

  it('strips query strings from request.url with repo and org params', () => {
    const event = {
      request: { url: 'https://api.example.com/data?repo=kilocode&org=myorg' },
    };

    const result = scrubEvent(event);

    expect(result.request.url).toBe('https://api.example.com/data');
  });

  it('strips query strings from contexts.response.url', () => {
    const event = {
      contexts: { response: { url: 'https://cdn.example.com/file?token=abc' } },
    };

    const result = scrubEvent(event);

    expect(result.contexts.response.url).toBe('https://cdn.example.com/file');
  });

  it('deletes user.email', () => {
    const event = {
      user: { email: 'user@example.com', id: 'abc' },
    };

    const result = scrubEvent(event);

    expect(result.user.email).toBeUndefined();
    expect(result.user.id).toBe('abc');
  });

  it('deletes user.username', () => {
    const event = {
      user: { username: 'jdoe', id: 'abc' },
    };

    const result = scrubEvent(event);

    expect(result.user.username).toBeUndefined();
    expect(result.user.id).toBe('abc');
  });

  it('deletes user.ip_address', () => {
    const event = {
      user: { ip_address: '1.2.3.4', id: 'abc' },
    };

    const result = scrubEvent(event);

    expect(result.user.ip_address).toBeUndefined();
    expect(result.user.id).toBe('abc');
  });

  it('redacts Bearer token values in extra', () => {
    const event = {
      extra: { auth: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0' },
    };

    const result = scrubEvent(event);

    expect(result.extra.auth).toBe('[redacted]');
  });

  it('redacts long base64url token values in extra', () => {
    const event = {
      extra: { token: 'abcdefghijklmnopqrst' },
    };

    const result = scrubEvent(event);

    expect(result.extra.token).toBe('[redacted]');
  });

  it('does not redact short non-token values in extra', () => {
    const event = {
      extra: { count: 42, name: 'short' },
    };

    const result = scrubEvent(event);

    expect(result.extra.count).toBe(42);
    expect(result.extra.name).toBe('short');
  });

  it('redacts token values in tags', () => {
    const event = {
      tags: { session: 'Bearer tok1234567890abcdef' },
    };

    const result = scrubEvent(event);

    expect(result.tags.session).toBe('[redacted]');
  });

  it('redacts token-shaped runs that mix cases or carry digits', () => {
    const event = {
      extra: {
        upper: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        hyphenated: 'sk-proj-abc123def456ghi789jkl',
      },
    };

    const result = scrubEvent(event);

    expect(result.extra.upper).toBe('[redacted]');
    expect(result.extra.hyphenated).toBe('[redacted]');
  });

  it('redacts token values nested in extra', () => {
    const event = {
      extra: { cause: { token: 'abcdefghijklmnopqrst' } },
    };

    const result = scrubEvent(event);

    expect(result.extra.cause.token).toBe('[redacted]');
  });

  it('handles a cyclic extra value without throwing', () => {
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    const event = { extra: cyclic };

    expect(() => scrubEvent(event)).not.toThrow();
  });

  it('redacts token values in an object reachable through two references', () => {
    const shared = { token: 'abcdefghijklmnopqrst' };
    const event = { extra: { first: shared, second: shared } };

    const result = scrubEvent(event);

    expect(result.extra.first.token).toBe('[redacted]');
    expect(result.extra.second.token).toBe('[redacted]');
  });

  it('redacts token values in a cyclic extra value', () => {
    const cyclic: Record<string, unknown> = { token: 'abcdefghijklmnopqrst' };
    cyclic.self = cyclic;
    const event = { extra: cyclic };

    const result = scrubEvent(event);

    expect(result.extra.token).toBe('[redacted]');
    expect((result.extra.self as Record<string, unknown>).token).toBe('[redacted]');
  });

  it('redacts token values in the context extraErrorDataIntegration attaches', () => {
    const event = {
      exception: { values: [{ type: 'TRPCClientError' }] },
      contexts: { TRPCClientError: { data: { token: 'abcdefghijklmnopqrst' } } },
    };

    const result = scrubEvent(event);

    expect(result.contexts.TRPCClientError.data.token).toBe('[redacted]');
  });

  it('rebuilds the app payload context from its allow-listed fields', () => {
    const event = {
      // The integration replaces `contexts[error.name]`; the payload lives
      // under a different key, so it survives to be redacted here.
      exception: { values: [{ type: 'NetworkError' }] },
      contexts: {
        NetworkError: {},
        [NETWORK_BODY_CONTEXT]: {
          code: 'UNAUTHORIZED',
          httpStatus: 401,
          path: 'session.list',
          message: 'alice@example.com signed in twice',
          email: 'alice@example.com',
          nested: { token: 'abcdefghijklmnopqrst' },
        },
      },
    };

    const result = scrubEvent(event);

    expect(result.contexts[NETWORK_BODY_CONTEXT]).toEqual({
      code: 'UNAUTHORIZED',
      httpStatus: 401,
      path: 'session.list',
    });
    expect(JSON.stringify(result.contexts)).not.toContain('alice@example.com');
    expect(JSON.stringify(result.contexts)).not.toContain('abcdefghijklmnopqrst');
  });

  it('keeps declared payload fields of the declared type only', () => {
    const scrub = (payload: Record<string, unknown>) =>
      scrubEvent({
        exception: { values: [{ type: 'NetworkError' }] },
        contexts: { [NETWORK_BODY_CONTEXT]: payload },
      }).contexts[NETWORK_BODY_CONTEXT];

    expect(
      scrub({ code: { text: 'UNAUTHORIZED' }, httpStatus: '401 a@b.example', path: ['a.b'] })
    ).toEqual({});
    // Word-chain codes and procedure paths stay readable, like the `trpc.*`
    // tags; a token-shaped run is redacted at any depth.
    expect(
      scrub({
        code: 'INTERNAL_SERVER_ERROR',
        httpStatus: 500,
        path: 'cliSessionsV2.getSessionMessagesPage',
      })
    ).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      httpStatus: 500,
      path: 'cliSessionsV2.getSessionMessagesPage',
    });
    expect(scrub({ code: 'abcdefghijklmnopqrst', path: 'a.b' })).toEqual({
      code: '[redacted]',
      path: 'a.b',
    });
  });

  it('leaves structured network and trace contexts intact', () => {
    const event = {
      exception: { values: [{ type: 'TypeError' }] },
      contexts: {
        TypeError: { data: { code: 'FORBIDDEN' } },
        network: {
          url: 'https://api.example.com/api/trpc/cliSessionsV2.getSessionMessagesPage',
          procedure: 'cliSessionsV2.getSessionMessagesPage',
          trpcCode: 'INTERNAL_SERVER_ERROR',
        },
        trace: { trace_id: 'abcdef0123456789abcdef0123456789' },
      },
    };

    const result = scrubEvent(event);

    expect(result.contexts.network.url).toBe(
      'https://api.example.com/api/trpc/cliSessionsV2.getSessionMessagesPage'
    );
    expect(result.contexts.network.trpcCode).toBe('INTERNAL_SERVER_ERROR');
    expect(result.contexts.trace.trace_id).toBe('abcdef0123456789abcdef0123456789');
  });

  it('returns malformed event unchanged without throwing', () => {
    const event = null;
    expect(() => scrubEventOrDrop(event)).not.toThrow();
    expect(scrubEventOrDrop(event)).toBe(null);
  });

  it('returns undefined unchanged without throwing', () => {
    expect(() => {
      scrubEvent<Record<string, unknown> | undefined>(undefined);
    }).not.toThrow();
    expect(scrubEvent<Record<string, unknown> | undefined>(undefined)).toBeUndefined();
  });

  it('returns string input unchanged without throwing', () => {
    expect(() => scrubEvent('bad')).not.toThrow();
    expect(scrubEvent('bad')).toBe('bad');
  });

  it('returns number input unchanged without throwing', () => {
    expect(() => scrubEvent(42)).not.toThrow();
    expect(scrubEvent(42)).toBe(42);
  });

  it('handles event with null request gracefully', () => {
    const event = { request: null, user: {} };
    expect(() => scrubEvent(event)).not.toThrow();
  });

  it('handles event with null contexts gracefully', () => {
    const event = { contexts: null, user: {} };
    expect(() => scrubEvent(event)).not.toThrow();
  });

  it('handles event with null user gracefully', () => {
    const event = { request: { url: 'https://x.com/path?q=1' }, user: null };
    expect(() => scrubEvent(event)).not.toThrow();
  });

  it('leaves URL without query string unchanged', () => {
    const event = { request: { url: 'https://api.example.com/trpc/getUser' } };

    const result = scrubEvent(event);

    expect(result.request.url).toBe('https://api.example.com/trpc/getUser');
  });

  it('does not mutate extra when no token values present', () => {
    const event = { extra: { env: 'production', build: 123 } };

    const result = scrubEvent(event);

    expect(result.extra).toEqual({ env: 'production', build: 123 });
  });

  it('redacts embedded and case-variant Bearer tokens', () => {
    const result = scrubEvent({
      extra: { a: 'Authorization: Bearer one', b: 'bearer two', c: 'x BEARER three y' },
    });

    expect(result.extra.a).toBe('Authorization: [redacted]');
    expect(result.extra.b).toBe('[redacted]');
    expect(result.extra.c).toBe('x [redacted] y');
  });
});

describe('scrubBreadcrumb', () => {
  it('returns null for console breadcrumbs', () => {
    const breadcrumb = {
      category: 'console',
      message: 'User prompt: secret stuff',
    };

    expect(scrubBreadcrumb(breadcrumb)).toBeNull();
  });

  it('keeps navigation breadcrumbs intact', () => {
    const breadcrumb = {
      category: 'navigation',
      message: 'Navigated to /home',
    };

    const result = scrubBreadcrumb(breadcrumb);

    expect(result).toEqual(breadcrumb);
  });

  it('keeps fetch breadcrumbs intact', () => {
    const breadcrumb = {
      category: 'fetch',
      data: { method: 'GET' },
    };

    const result = scrubBreadcrumb(breadcrumb);

    expect(result).toEqual(breadcrumb);
  });

  it('strips query string from breadcrumb data.url', () => {
    const breadcrumb = {
      category: 'navigation',
      data: { url: 'https://example.com/page?secret=123', method: 'GET' },
    };

    const result = scrubBreadcrumb(breadcrumb);

    expect(result?.data.url).toBe('https://example.com/page');
    expect(result?.data.method).toBe('GET');
  });

  it('returns null input unchanged without throwing', () => {
    expect(() => scrubBreadcrumb(null)).not.toThrow();
    expect(scrubBreadcrumb(null)).toBeNull();
  });

  it('returns undefined input unchanged without throwing', () => {
    expect(() => scrubBreadcrumb(undefined)).not.toThrow();
    expect(scrubBreadcrumb(undefined)).toBeUndefined();
  });

  it('returns string input unchanged without throwing', () => {
    expect(() => scrubBreadcrumb('bad')).not.toThrow();
    expect(scrubBreadcrumb('bad')).toBe('bad');
  });

  it('handles breadcrumb with null data gracefully', () => {
    const breadcrumb = { category: 'navigation', data: null };
    expect(() => scrubBreadcrumb(breadcrumb)).not.toThrow();
  });
});
