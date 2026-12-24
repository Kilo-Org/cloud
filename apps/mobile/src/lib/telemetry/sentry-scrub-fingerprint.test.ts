import { describe, expect, it } from 'vitest';

import { FINGERPRINT_MESSAGE_LIMIT } from './sentry-scrub';
import { scrubEvent } from './sentry-scrub.test-helpers';

// An event shape as the SDK builds it for one captured exception: the
// exception class and message plus the capture options the sink passes.
type FallbackEvent = {
  message?: string;
  fingerprint?: string[];
  exception: { values: { type?: string; value?: string }[] };
};

function unhandledError(value: string): FallbackEvent {
  return { exception: { values: [{ type: 'Error', value }] } };
}

describe('scrubEvent fingerprint fallback', () => {
  it('keys an un-fingerprinted event on its class and message, not the worktree path', () => {
    const first = scrubEvent(
      unhandledError(
        'Error: fetch failed at /home/ci/worktrees/a1/apps/mobile/node_modules/expo-modules-core/build/ExpoFetch.ts:12:3'
      )
    );
    const second = scrubEvent(
      unhandledError(
        'Error: fetch failed at /home/ci/worktrees/b2/apps/mobile/node_modules/expo-modules-core/build/ExpoFetch.ts:12:3'
      )
    );

    expect(first.fingerprint).toEqual(second.fingerprint);
    expect(first.fingerprint).toEqual(['Error', 'Error: fetch failed at <path>']);
  });

  it('keys an unhandled native failure on host and port', () => {
    const first = scrubEvent(
      unhandledError(
        'Error: fetch failed: java.net.ConnectException: Failed to connect to /127.0.0.1:10416'
      )
    );
    const second = scrubEvent(
      unhandledError(
        'Error: fetch failed: java.net.ConnectException: Failed to connect to /10.0.2.2:8080'
      )
    );

    expect(first.fingerprint).toEqual(second.fingerprint);
    expect(first.fingerprint).toEqual([
      'Error',
      'Error: fetch failed: java.net.ConnectException: Failed to connect to <host>',
    ]);
  });

  it('still keys a Java-style hostname address on the host placeholder', () => {
    const event = unhandledError(
      'Error: fetch failed: java.net.ConnectException: Failed to connect to /api.example.com:8443'
    );

    expect(scrubEvent(event).fingerprint).toEqual([
      'Error',
      'Error: fetch failed: java.net.ConnectException: Failed to connect to <host>',
    ]);
  });

  it('does not rewrite a source file:line or a clock run to the host placeholder', () => {
    const frame = scrubEvent(unhandledError('Error: native crash at com.foo.Bar.baz(Bar.java:12)'));
    const nextFrame = scrubEvent(
      unhandledError('Error: native crash at com.foo.Bar.baz(Bar.java:13)')
    );
    const clock = scrubEvent(unhandledError('Error: retry at 12:30 failed'));

    // A `file:line` names the defect: folding it into `<host>` would merge two
    // native defects that differ only in the source line.
    expect(frame.fingerprint).toEqual([
      'Error',
      'Error: native crash at com.foo.Bar.baz(Bar.java:12)',
    ]);
    expect(nextFrame.fingerprint).not.toEqual(frame.fingerprint);
    expect(clock.fingerprint).toEqual(['Error', 'Error: retry at 12:30 failed']);
  });

  it('strips a URL origin to a placeholder', () => {
    const event = unhandledError('Upload to https://api.example.com:8443/api/attachments failed');

    expect(scrubEvent(event).fingerprint).toEqual(['Error', 'Upload to <host><path> failed']);
  });

  it('keeps an app-set fingerprint', () => {
    const event: FallbackEvent = {
      fingerprint: ['network-error', 'fetch', '/v1/latency', 'http.401'],
      exception: { values: [{ type: 'NetworkError', value: 'POST /v1/latency -> 401' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'network-error',
      'fetch',
      '/v1/latency',
      'http.401',
    ]);
  });

  it('strips a query string and token-shaped runs from the fallback message', () => {
    const event = unhandledError(
      'GET /v1/latency?input=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 failed'
    );

    const fingerprint = scrubEvent(event).fingerprint ?? [];

    expect(fingerprint).toEqual(['Error', 'GET <path> failed']);
    expect(fingerprint.join(' ')).not.toContain('input=');
    expect(fingerprint.join(' ')).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
  });

  it('leaves an event with no exception unfingerprinted', () => {
    const event: FallbackEvent = {
      message: 'a message-only event',
      exception: { values: [] },
    };

    expect(scrubEvent(event).fingerprint).toBeUndefined();
  });

  it('bounds the work on a pathologically long message', () => {
    // `beforeSend` runs on the JS thread and an exception message is unbounded.
    // One contiguous 200k-character word run is the input shape that made the
    // old unanchored host:port pattern restart a full scan at every character,
    // so the fallback reads only a bounded prefix of it: the fingerprint is the
    // redacted 512-character prefix, never the whole message.
    const event = unhandledError('x'.repeat(200_000));

    const [type, message] = scrubEvent(event).fingerprint ?? [];

    expect(type).toBe('Error');
    expect(message).toBe('[redacted]');
    expect((message ?? '').length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
  });

  it('normalizes a volatile value that sits inside the bounded prefix', () => {
    const event = unhandledError(`${'detail '.repeat(60)}Failed to connect to /10.0.2.2:8080`);

    const [type, message] = scrubEvent(event).fingerprint ?? [];

    expect(type).toBe('Error');
    expect(message).toContain('<host>');
    expect(message ?? '').not.toContain('10.0.2.2');
    expect(message ?? '').not.toContain('8080');
  });

  it('scrubs caller-supplied fingerprint parts while keeping app-set identifiers', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'credit-catalog-query',
        'purchase-verification-finish-failed',
        '/v1/latency',
        'cliSessionsV2.getSessionMessagesPage',
        'render failed for GET https://api.example.com/page?token=shortsecret',
        'Authorization: Bearer abcdefghijklmnopqrst',
        '/shared/abcdefghijklmnopqrst',
        'abcdefghijklmnopqrst',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const result = scrubEvent(event);
    const serialized = JSON.stringify(result.fingerprint);

    expect(result.fingerprint).toEqual([
      'credit-catalog-query',
      'purchase-verification-finish-failed',
      '/v1/latency',
      'cliSessionsV2.getSessionMessagesPage',
      'render failed for GET <host>/page',
      'Authorization: [redacted]',
      '/shared/[redacted]',
      '[redacted]',
    ]);
    expect(serialized).not.toContain('shortsecret');
    expect(serialized).not.toContain('abcdefghijklmnopqrst');
  });

  it('redacts an unknown word-chain fingerprint part while keeping app-set labels', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'agent-message-render',
        'render_part',
        'Error',
        'unrecognized-word-chain-value',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'agent-message-render',
      'render_part',
      'Error',
      '[redacted]',
    ]);
  });

  it('keeps distinct long tRPC procedure labels the event declares', () => {
    const scrub = (procedure: string) =>
      scrubEvent({
        fingerprint: ['network-error', 'trpc', procedure, 'http.500'],
        tags: { 'trpc.procedure': procedure },
      }).fingerprint;

    expect(scrub('user.getNotificationPreferences')).toEqual([
      'network-error',
      'trpc',
      'user.getNotificationPreferences',
      'http.500',
    ]);
    expect(scrub('user.setNotificationPreferences')).toEqual([
      'network-error',
      'trpc',
      'user.setNotificationPreferences',
      'http.500',
    ]);
  });

  it('keeps a long procedure label the network context declares', () => {
    const procedure = 'personalReviewAgent.listGitHubRepositories';
    const result = scrubEvent({
      fingerprint: ['network-error', 'trpc', procedure, 'http.500'],
      contexts: { network: { procedure } },
    });

    expect(result.fingerprint).toEqual([
      'network-error',
      'trpc',
      'personalReviewAgent.listGitHubRepositories',
      'http.500',
    ]);
  });

  it('redacts an undeclared word-chain fingerprint part beside a declared label', () => {
    const result = scrubEvent({
      fingerprint: ['network-error', 'unrecognized-word-chain-value'],
      tags: { 'trpc.procedure': 'user.getNotificationPreferences' },
    });

    expect(result.fingerprint).toEqual(['network-error', '[redacted]']);
  });

  it('bounds a pathologically long single-token fingerprint part', () => {
    const part = 'a.'.repeat(100_000);
    const event: FallbackEvent = {
      fingerprint: [part],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const [scrubbed] = scrubEvent(event).fingerprint ?? [];

    expect(scrubbed).toBe(part.slice(0, FINGERPRINT_MESSAGE_LIMIT));
  });

  it('scrubs arbitrary contexts and non-url response fields', () => {
    const result = scrubEvent({
      exception: { values: [{ type: 'NetworkError' }] },
      contexts: {
        custom: {
          detail: 'Authorization: bearer shortsecret',
          token: 'abcdefghijklmnopqrst',
          nested: [{ note: 'pre BEARER anothersecret post' }],
        },
        response: {
          url: 'https://cdn.example.com/file?token=secret',
          body: 'Authorization: Bearer bodysecret',
          status: 500,
        },
        network: {
          url: 'https://api.example.com/api/trpc/session.list?input=abcdefghijklmnopqrst',
          procedure: 'session.list',
        },
        trace: { trace_id: 'abcdef0123456789abcdef0123456789' },
      },
    });

    expect(result.contexts).toEqual({
      custom: {
        detail: 'Authorization: [redacted]',
        token: '[redacted]',
        nested: [{ note: 'pre [redacted] post' }],
      },
      response: {
        url: 'https://cdn.example.com/file',
        body: 'Authorization: [redacted]',
        status: 500,
      },
      network: {
        url: 'https://api.example.com/api/trpc/session.list',
        procedure: 'session.list',
      },
      trace: { trace_id: 'abcdef0123456789abcdef0123456789' },
    });
  });
});
