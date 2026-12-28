import { describe, expect, it } from 'vitest';

import { FINGERPRINT_MESSAGE_LIMIT, scrubBreadcrumb } from './sentry-scrub';
import { scrubEvent as requireScrubbedEvent } from './sentry-scrub.test-helpers';
import { scrubTransactionEvent } from './sentry-scrub-transaction';

// Assembled from parts so each fixture reads as a plain secret value.
const SECRET = ['abcdefghij', 'klmnopqrst'].join('');
const USERINFO = ['user', SECRET].join(':');

describe('scrubTransactionEvent', () => {
  it('reduces a path target to its path and empties a non-string URL attribute', () => {
    const result = scrubTransactionEvent({
      spans: [{ data: { 'http.target': '/trpc/user.get?input=fake-query-value', url: 42 } }],
    });

    expect(result?.spans).toEqual([{ data: { 'http.target': '/trpc/user.get', url: '' } }]);
  });

  it('strips the query and userinfo of a URL in a name or a description', () => {
    const userinfo = ['user', 'short'].join(':');
    const result = scrubTransactionEvent({
      transaction: '/agent-chat/list?owner=short',
      spans: [{ description: `GET https://${userinfo}@api.example.com/trpc/user.get?input=1#x` }],
    });

    expect(result?.transaction).toBe('/agent-chat/list');
    expect(result?.spans).toEqual([{ description: 'GET https://api.example.com/trpc/user.get' }]);
  });

  it('drops the transaction when a span scrub fails', () => {
    const spans = [
      {
        data: {
          get 'http.target'() {
            throw new Error('malformed span data');
          },
        },
      },
    ];

    expect(scrubTransactionEvent({ spans })).toBeNull();
  });

  it('scrubs opaque path tokens in URL span attributes and keeps the path', () => {
    const secret = ['abcdefghij', 'klmnopqrst'].join('');
    const userinfo = ['user', secret].join(':');
    const result = scrubTransactionEvent({
      spans: [
        {
          data: {
            'http.target': `https://${userinfo}@example.com/files/${secret}/x?pin=1234`,
          },
        },
      ],
    });

    expect(result?.spans).toEqual([
      { data: { 'http.target': 'https://example.com/files/[redacted]/x' } },
    ]);
    expect(JSON.stringify(result?.spans)).not.toContain(secret);
  });

  it('redacts non-URL span attributes and nested attribute values', () => {
    const secret = ['abcdefghij', 'klmnopqrst'].join('');
    const userinfo = ['user', secret].join(':');
    const result = scrubTransactionEvent({
      contexts: {
        trace: {
          trace_id: 'abcdef0123456789abcdef0123456789',
          data: {
            url: `https://${userinfo}@api.example.com/x?token=${secret}`,
            procedure: 'cliSessionsV2.getSessionMessagesPage',
          },
        },
      },
      spans: [
        {
          data: {
            note: `GET https://${userinfo}@api.example.com/v1/x?token=${secret}`,
            credential: `Bearer ${secret}`,
            procedure: 'cliSessionsV2.getSessionMessagesPage',
            nested: { token: secret, list: [secret] },
          },
        },
      ],
    });

    expect(result?.contexts.trace).toEqual({
      trace_id: 'abcdef0123456789abcdef0123456789',
      data: {
        url: 'https://api.example.com/x',
        procedure: 'cliSessionsV2.getSessionMessagesPage',
      },
    });
    expect(result?.spans).toEqual([
      {
        data: {
          note: 'GET https://api.example.com/v1/x',
          credential: '[redacted]',
          procedure: 'cliSessionsV2.getSessionMessagesPage',
          nested: { token: '[redacted]', list: ['[redacted]'] },
        },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('keeps malformed spans and trace contexts without throwing', () => {
    const event = {
      contexts: { trace: 'not-an-object' },
      spans: [null, 'span', { data: 'not-an-object' }, { op: 'ui.load' }],
    };

    expect(scrubTransactionEvent(event)).toEqual({
      contexts: { trace: 'not-an-object' },
      spans: [null, 'span', { data: 'not-an-object' }, { op: 'ui.load' }],
    });
  });
});

describe('scrubEvent contexts, transaction, and fingerprint hardening', () => {
  it('scrubs event.transaction while keeping app-set word-chain names', () => {
    const url = requireScrubbedEvent({
      transaction: `GET https://${USERINFO}@api.example.com/v1/items?token=${SECRET}`,
    });
    const named = requireScrubbedEvent({ transaction: 'agent-message-render' });

    expect(url.transaction).toBe('GET https://api.example.com/v1/items');
    expect(named.transaction).toBe('agent-message-render');
  });

  it('scrubs contexts.trace description and data while keeping correlation ids', () => {
    const result = requireScrubbedEvent({
      contexts: {
        trace: {
          trace_id: 'abcdef0123456789abcdef0123456789',
          span_id: 'abcdef0123456789',
          parent_span_id: 'fedcba9876543210',
          description: `GET https://${USERINFO}@api.example.com/v1/x?token=${SECRET}`,
          data: {
            url: `https://${USERINFO}@api.example.com/files/${SECRET}/x?pin=1234`,
            procedure: 'cliSessionsV2.getSessionMessagesPage',
            token: SECRET,
            'http.query': `token=${SECRET}`,
            nested: { note: `retry ${SECRET}` },
          },
          op: 'http.server',
        },
      },
    });

    expect(result.contexts.trace).toEqual({
      trace_id: 'abcdef0123456789abcdef0123456789',
      span_id: 'abcdef0123456789',
      parent_span_id: 'fedcba9876543210',
      description: 'GET https://api.example.com/v1/x',
      data: {
        url: 'https://api.example.com/files/[redacted]/x',
        procedure: 'cliSessionsV2.getSessionMessagesPage',
        token: '[redacted]',
        nested: { note: 'retry [redacted]' },
      },
      op: 'http.server',
    });
    expect(JSON.stringify(result.contexts)).not.toContain(SECRET);
    expect(JSON.stringify(result.contexts)).not.toContain('pin=1234');
  });

  it('rebuilds contexts.response from its safe fields alone', () => {
    const event = {
      contexts: {
        response: {
          url: `https://cdn.example.com/file/${SECRET}?token=${SECRET}`,
          status_code: 500,
          body_size: 1234,
          headers: { authorization: `Bearer ${SECRET}` },
          cookies: `session=${SECRET}`,
          data: { body: `private ${SECRET}` },
        },
      },
    };

    const result = requireScrubbedEvent(event);

    expect(result.contexts.response).toEqual({
      url: 'https://cdn.example.com/file/[redacted]',
      status_code: 500,
      body_size: 1234,
    });
    expect(JSON.stringify(result.contexts)).not.toContain(SECRET);
  });

  it('scrubs contexts entries that do not match an exception type', () => {
    const event = {
      exception: { values: [{ type: 'TypeError' }] },
      contexts: {
        TypeError: { detail: `kept ${SECRET}` },
        OtherContext: {
          token: `Bearer ${SECRET}`,
          nested: { note: `retry ${SECRET}` },
        },
      },
    };

    const result = requireScrubbedEvent(event);

    expect(result.contexts.TypeError).toEqual({ detail: 'kept [redacted]' });
    expect(result.contexts.OtherContext).toEqual({
      token: '[redacted]',
      nested: { note: 'retry [redacted]' },
    });
    expect(JSON.stringify(result.contexts)).not.toContain(SECRET);
  });

  it('redacts caller-supplied fingerprints while preserving identifier parts', () => {
    const longPart = 'word '.repeat(200);
    const event = {
      fingerprint: [
        'agent-message-render',
        `GET https://${USERINFO}@api.example.com/v1/x?token=${SECRET}`,
        `Bearer ${SECRET}`,
        `token=${SECRET}`,
        longPart,
        { nested: SECRET },
      ],
    };

    const result = requireScrubbedEvent(event);
    const fingerprint = result.fingerprint as unknown[];

    expect(fingerprint[0]).toBe('agent-message-render');
    expect(fingerprint[1]).toBe('GET https://api.example.com/v1/x');
    expect(fingerprint[2]).toBe('[redacted]');
    expect(fingerprint[3]).toBe('token=[redacted]');
    expect(typeof fingerprint[4]).toBe('string');
    expect((fingerprint[4] as string).length).toBeLessThanOrEqual(FINGERPRINT_MESSAGE_LIMIT);
    expect(fingerprint[5]).toEqual({ nested: '[redacted]' });
    expect(JSON.stringify(fingerprint)).not.toContain(SECRET);
  });
});

describe('scrubBreadcrumb data scrubbing', () => {
  it('drops query, fragment, and header attributes from breadcrumb data', () => {
    const result = scrubBreadcrumb({
      category: 'http',
      data: {
        'http.query': `token=${SECRET}`,
        'url.query': `token=${SECRET}`,
        'http.fragment': SECRET,
        'url.fragment': SECRET,
        'http.response.header.authorization': `Bearer ${SECRET}`,
        'http.request.header.authorization': `Bearer ${SECRET}`,
        'http.request.header.cookie': `session=${SECRET}`,
        'http.request.header.content-type': 'application/json',
        'http.request.header.user-agent': 'kilo-app/1.0',
        method: 'GET',
      },
    });

    expect(result?.data).toEqual({
      'http.request.header.content-type': 'application/json',
      'http.request.header.user-agent': 'kilo-app/1.0',
      method: 'GET',
    });
  });

  it('scrubs every URL field in breadcrumb data through the URL policy', () => {
    const url = `https://${USERINFO}@example.com/files/${SECRET}/x?pin=1234#frag`;
    const fields = ['url', 'http.url', 'url.full', 'http.target', 'url.path', 'deeplink.url'];
    const data: Record<string, unknown> = { from: url, to: url };
    for (const field of fields) {
      data[field] = url;
    }

    const result = scrubBreadcrumb({ category: 'navigation', data });

    for (const field of [...fields, 'from', 'to']) {
      expect(result?.data[field]).toBe('https://example.com/files/[redacted]/x');
    }
    expect(JSON.stringify(result?.data)).not.toContain(SECRET);
  });

  it('recursively redacts nested and cyclic breadcrumb data', () => {
    const nested: Record<string, unknown> = {
      note: `kept ${SECRET}`,
      list: [SECRET, { detail: `retry ${SECRET}` }],
    };
    nested.self = nested;
    const result = scrubBreadcrumb({ category: 'fetch', data: { nested, plain: SECRET } });

    if (result === null) {
      throw new Error('expected breadcrumb to be scrubbed');
    }
    expect(result.data.plain).toBe('[redacted]');
    expect(result.data.nested.note).toBe('kept [redacted]');
    expect(result.data.nested.list).toEqual(['[redacted]', { detail: 'retry [redacted]' }]);
    expect((result.data.nested.self as Record<string, unknown>).note).toBe('kept [redacted]');
  });
});
