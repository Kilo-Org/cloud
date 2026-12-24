/* oxlint-disable max-lines -- one suite covers fingerprint fallback, app-set entry scrubbing, and error part extraction */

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

  it('redacts an unrecognized word-chain entry in an app-set fingerprint', () => {
    const event: FallbackEvent = {
      fingerprint: ['my-super-secret-prod-token'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual(['[redacted]']);
  });

  it('redacts share links and opaque runs in a network producer fingerprint', () => {
    const opaque = 'EyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
    const shareEvent: FallbackEvent = {
      fingerprint: ['network-error', 'fetch', '/s/sharedTokenValue', 'http.404'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };
    const pathEvent: FallbackEvent = {
      fingerprint: ['network-error', 'fetch', `/api/trpc/${opaque}`, 'http.500'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };
    const procedureEvent: FallbackEvent = {
      fingerprint: ['network-error', 'trpc', `session.list.${opaque}`, 'http.500'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(shareEvent).fingerprint).toEqual([
      'network-error',
      'fetch',
      '/s/[redacted]',
      'http.404',
    ]);
    expect(scrubEvent(pathEvent).fingerprint).toEqual([
      'network-error',
      'fetch',
      '/api/trpc/[redacted]',
      'http.500',
    ]);
    expect(scrubEvent(procedureEvent).fingerprint).toEqual([
      'network-error',
      'trpc',
      'session.list.[redacted]',
      'http.500',
    ]);
  });

  it('does not keep a store slug when a companion producer entry is not text', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'credit-catalog-query',
        'store-error',
        'app_store',
        'purchase-verification-v2-finish-failed',
        42 as unknown as string,
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'credit-catalog-query',
      'store-error',
      'app_store',
      '[redacted]',
      42,
    ]);
  });

  it('redacts a token-shaped app-error class name and keeps a word-shaped one', () => {
    const tokenEvent: FallbackEvent = {
      fingerprint: ['app-error', 'query', 'EyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9', 'boom'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };
    const classNameEvent: FallbackEvent = {
      fingerprint: ['app-error', 'mutation', 'MissingSQLCipherError', 'boom'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(tokenEvent).fingerprint).toEqual([
      'app-error',
      'query',
      '[redacted]',
      'boom',
    ]);
    expect(scrubEvent(classNameEvent).fingerprint).toEqual([
      'app-error',
      'mutation',
      'MissingSQLCipherError',
      'boom',
    ]);
  });

  it('redacts an authorization credential that carries punctuation or percent encoding', () => {
    const scheme = ['Bea', 'rer'].join('');
    const event: FallbackEvent = {
      fingerprint: [
        `Authorization: ${scheme} acct:shortvalue`,
        `Authorization: ${scheme} ab%2Fcd`,
        `{"a":"${scheme} one:two","b":"${scheme} three%2Ffour"}`,
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'Authorization: [redacted]',
      'Authorization: [redacted]',
      '{"a":"[redacted]","b":"[redacted]"}',
    ]);
  });

  it('keeps a digit-bearing store failure slug in its producer fingerprint', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'credit-catalog-query',
        'store-error',
        'app_store',
        'purchase-error',
        'purchase-verification-v2-finish-failed',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'credit-catalog-query',
      'store-error',
      'app_store',
      'purchase-error',
      'purchase-verification-v2-finish-failed',
    ]);
  });

  it('keeps a producer endpoint path and procedure identifier in its fingerprint', () => {
    const endpoint: FallbackEvent = {
      fingerprint: ['network-error', 'fetch', '/api/v1/transcription-models', 'http.500'],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };
    const procedure: FallbackEvent = {
      fingerprint: [
        'network-error',
        'trpc',
        'organizations.cloud_agent.get_attachment_upload_url',
        'FORBIDDEN',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(endpoint).fingerprint).toEqual([
      'network-error',
      'fetch',
      '/api/v1/transcription-models',
      'http.500',
    ]);
    expect(scrubEvent(procedure).fingerprint).toEqual([
      'network-error',
      'trpc',
      'organizations.cloud_agent.get_attachment_upload_url',
      'FORBIDDEN',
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

  it('does not keep a token prefix when the entry is cut at the bound', () => {
    const token = 'abcdefghijklmnopqrst';
    const event: FallbackEvent = {
      fingerprint: [`${'word '.repeat(102)}${token}`],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const entry = scrubEvent(event).fingerprint?.[0] ?? '';
    expect(entry.length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
    expect(entry).not.toContain('abcdef');
    expect(entry).not.toContain(token);
  });

  it('keeps a scrubbed app-set fingerprint entry within the bound after expansion', () => {
    const event: FallbackEvent = {
      fingerprint: ['/s/a'.repeat(128)],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const entry = scrubEvent(event).fingerprint?.[0] ?? '';
    expect(entry.length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
    expect(entry).not.toContain('/s/a');
  });

  it('redacts both header values when structural delimiters separate them', () => {
    const scheme = ['Bea', 'rer'].join('');
    const event: FallbackEvent = {
      fingerprint: [`{"a":"${scheme} token1","b":"${scheme} short2"}`],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    const [entry] = scrubEvent(event).fingerprint ?? [];
    expect(entry).toBe('{"a":"[redacted]","b":"[redacted]"}');
  });

  it('removes a quoted fragment from a URL and keeps non-URL hash text', () => {
    const event: FallbackEvent = {
      fingerprint: [
        "https://api.example.com/a#token='secretvalue'",
        'C#',
        'user#name',
        'color=#ff0000',
        '#access_token=shortsecret',
        'https://api.example.com/a?#secret',
        'https://api.example.com#secret-fragment',
        'error #fragment=shortsecret',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      '<host>/a',
      'C#',
      'user#name',
      'color=#ff0000',
      '',
      '<host>/a',
      '<host>',
      'error ',
    ]);
  });

  it('removes quoted, punctuated, and slashless fragments from fingerprint text', () => {
    const event: FallbackEvent = {
      fingerprint: [
        'redirect failed: "#access_token=shortvalue"',
        'fragment=#access_token=shortvalue',
        '{"fragment":"#access_token=shortvalue"}',
        'error:#id_token=shortvalue',
        '(#token=shortvalue)',
        'foo-bar#baz',
      ],
      exception: { values: [{ type: 'Error', value: 'boom' }] },
    };

    expect(scrubEvent(event).fingerprint).toEqual([
      'redirect failed: ""',
      'fragment=',
      '{"fragment":""}',
      'error:',
      '()',
      'foo-bar#baz',
    ]);
  });

  it('keeps the text after a URL fragment in a fingerprint', () => {
    const first = scrubEvent(
      unhandledError('{"url":"https://api.example.com/a#shortvalue","status":500}')
    );
    const second = scrubEvent(
      unhandledError('{"url":"https://api.example.com/a#shortvalue","status":502}')
    );
    const quotedValue = scrubEvent(
      unhandledError('{"url":"https://api.example.com/a#token=\'shortvalue\'","status":500}')
    );

    expect(first.fingerprint).toEqual(['Error', '{"url":"<host>/a","status":500}']);
    expect(second.fingerprint).not.toEqual(first.fingerprint);
    expect(first.fingerprint?.[1]).not.toContain('shortvalue');
    expect(quotedValue.fingerprint).toEqual(['Error', '{"url":"<host>/a","status":500}']);
  });

  it('keeps structured fields after slashless fragments in quoted JSON messages', () => {
    const first = scrubEvent(
      unhandledError('{"msg":"fragment=#access_token=shortvalue","status":"500"}')
    );
    const second = scrubEvent(
      unhandledError('{"msg":"fragment=#access_token=shortvalue","status":"502"}')
    );
    const singleQuoted = scrubEvent(
      unhandledError('{"msg":"fragment=#token=\'shortvalue\'","status":500}')
    );
    const midString = scrubEvent(
      unhandledError('{"value":"callback#access_token=shortvalue","status":500}')
    );
    const expired = scrubEvent(unhandledError('auth="redirect#token=abc" reason="expired"'));
    const revoked = scrubEvent(unhandledError('auth="redirect#token=abc" reason="revoked"'));

    expect(first.fingerprint).toEqual(['Error', '{"msg":"fragment=","status":"500"}']);
    expect(second.fingerprint).toEqual(['Error', '{"msg":"fragment=","status":"502"}']);
    expect(singleQuoted.fingerprint).toEqual(['Error', '{"msg":"fragment=","status":500}']);
    expect(midString.fingerprint).toEqual(['Error', '{"value":"callback","status":500}']);
    expect(expired.fingerprint).toEqual(['Error', 'auth="redirect" reason="expired"']);
    expect(revoked.fingerprint).toEqual(['Error', 'auth="redirect" reason="revoked"']);
  });

  it('keeps structured fields after base64-padded URL queries and fragments', () => {
    const fragment = scrubEvent(
      unhandledError('{"url":"https://api.example.com/a#token=YWJj=","status":500}')
    );
    const query = scrubEvent(
      unhandledError('{"url":"https://api.example.com/a?sig=YWJj=","status":500}')
    );
    const standalone = scrubEvent(unhandledError('{"fragment":"#token=YWJj=","status":500}'));
    const expired = scrubEvent(
      unhandledError('redirect failed: "#access_token=YWJj=" reason="expired"')
    );
    const revoked = scrubEvent(
      unhandledError('redirect failed: "#access_token=YWJj=" reason="revoked"')
    );

    expect(fragment.fingerprint).toEqual(['Error', '{"url":"<host>/a","status":500}']);
    expect(query.fingerprint).toEqual(['Error', '{"url":"<host>/a","status":500}']);
    expect(standalone.fingerprint).toEqual(['Error', '{"fragment":"","status":500}']);
    expect(expired.fingerprint).toEqual(['Error', 'redirect failed: "" reason="expired"']);
    expect(revoked.fingerprint).toEqual(['Error', 'redirect failed: "" reason="revoked"']);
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

  it('falls back to unknown when an Error carries non-string name or message', () => {
    const error = new Error('placeholder');
    Object.assign(error, { name: 42, message: { text: 'boom' } });
    expect(() => errorFingerprintParts(error)).not.toThrow();
    expect(errorFingerprintParts(error)).toEqual(['unknown', 'unknown']);

    const getter = new Error('placeholder');
    Object.defineProperty(getter, 'message', {
      get() {
        throw new Error('read failed');
      },
    });
    expect(errorFingerprintParts(getter)).toEqual(['Error', 'unknown']);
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
