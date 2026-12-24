import { describe, expect, it } from 'vitest';

import { errorFingerprintParts, FINGERPRINT_MESSAGE_LIMIT } from './sentry-scrub';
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

  it('scrubs sensitive values in an app-set fingerprint while keeping identifier slugs', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'credit-catalog-query',
        'purchase-verification-finish-failed',
        'cliSessionsV2.getSessionMessagesPage',
        '/v1/latency',
        'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
        'upload abcdefghijklmnopqrst failed',
        'https://api.example.com/oauth/callback?token=supersecret#fragment',
        '/api/callback#secret-fragment',
        'see /shared/shareTokenSecret',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'credit-catalog-query',
      'purchase-verification-finish-failed',
      'cliSessionsV2.getSessionMessagesPage',
      '/v1/latency',
      '[redacted]',
      'upload [redacted] failed',
      '<host>/oauth/callback',
      '/api/callback',
      'see /shared/[redacted]',
    ]);
  });

  it('bounds a pathologically long app-set fingerprint entry', () => {
    const event: FallbackEvent = {
      fingerprint: ['word '.repeat(200)],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const [entry] = scrubEvent(event).fingerprint ?? [];
    expect((entry ?? '').length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
  });

  it('redacts a mid-string Bearer credential and URL fragment in the fallback', () => {
    const event = unhandledError(
      'request failed with Bearer abcdefghijklmnopqrst at https://api.example.com/oauth/callback#secret-fragment'
    );

    const fingerprint = scrubEvent(event).fingerprint ?? [];
    expect(fingerprint).toEqual(['Error', 'request failed with [redacted] at <host><path>']);
    expect(JSON.stringify(fingerprint)).not.toContain('Bearer');
    expect(JSON.stringify(fingerprint)).not.toContain('secret-fragment');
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
});

describe('errorFingerprintParts', () => {
  it('keeps plain error name and message unchanged', () => {
    expect(errorFingerprintParts(new Error('tab render failed'))).toEqual([
      'Error',
      'tab render failed',
    ]);
  });

  it('falls back to unknown for non-Error throws and empty fields without throwing', () => {
    expect(() => errorFingerprintParts(null)).not.toThrow();
    expect(errorFingerprintParts(null)).toEqual(['unknown', 'unknown']);
    expect(errorFingerprintParts('render failed')).toEqual(['unknown', 'unknown']);

    const empty = new Error('placeholder');
    empty.name = '';
    empty.message = '';
    expect(errorFingerprintParts(empty)).toEqual(['unknown', 'unknown']);
  });

  it('falls back to unknown when a message strips to empty', () => {
    expect(errorFingerprintParts(new Error('?token=supersecret'))).toEqual(['Error', 'unknown']);
  });

  it('redacts tokens, Bearer credentials, word-chain secrets, and sensitive URLs', () => {
    const error = new Error(
      'failed with Bearer abcdefghijklmnopqrst and my-super-secret-prod-token at https://api.example.com/oauth/callback?token=x#frag'
    );
    const [name, message] = errorFingerprintParts(error);

    expect(name).toBe('Error');
    expect(message).toBe('failed with [redacted] and [redacted] at <host><path>');
  });

  it('bounds a pathologically long message', () => {
    const [, message] = errorFingerprintParts(new Error('word '.repeat(500)));

    expect(message.length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
  });
});
