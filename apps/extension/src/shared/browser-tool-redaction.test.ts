/* eslint-disable max-lines -- one suite per replacement rule; the expected strings keep the input key order */
/* eslint-disable sort-keys -- the expected string preserves the input JSON key order */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH,
  redactSensitiveBase64Body,
  redactSensitiveBody,
  redactSensitiveHeaders,
  redactSensitiveUrl,
  renderResponseBody,
} from './browser-tool-redaction';

const encode = (text: string): string => btoa(text);

const pemHeader = ['-----', 'BEGIN', ' RSA ', 'PRIVATE', ' KEY-----'].join('');

const unicodeEscape = (character: string): string => {
  const codePoint = character.codePointAt(0);

  if (codePoint === undefined) {
    throw new Error('expected a character');
  }

  return `\\u${codePoint.toString(16).padStart(4, '0')}`;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const parseJsonObject = (text: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(text);

  if (isRecord(parsed)) {
    return parsed;
  }

  throw new Error('expected a JSON object');
};

describe('url redaction', () => {
  it.each([
    ['https://a.example/x?p=2&api_key=SYN#top', 'https://a.example/x?p=2&api_key=[REDACTED]#top'],
    ['https://a.example/cb?code=SYN&state=1', 'https://a.example/cb?code=[REDACTED]&state=1'],
    ['https://a.example/#access_token=SYN&v=1', 'https://a.example/#access_token=[REDACTED]&v=1'],
    ['https://a.example/#/reset?token=SYN', 'https://a.example/#/reset?token=[REDACTED]'],
    ['https://a.example/?access%5Ftoken=SYN', 'https://a.example/?access%5Ftoken=[REDACTED]'],
    ['https://a.example/p;jsessionid=SYN?q=1', 'https://a.example/p;jsessionid=[REDACTED]?q=1'],
    ['https://a.example/f?X-Amz-Signature=SYN', 'https://a.example/f?X-Amz-Signature=[REDACTED]'],
    ['https://a.example/search?q=a%20b&country=RS', 'https://a.example/search?q=a%20b&country=RS'],
  ])('prints %s without its credential', (url, printed) => {
    expect(redactSensitiveUrl(url)).toBe(printed);
  });

  it('follows the URL another URL carries, plain or encoded', () => {
    const userinfo = ['SYN_USER', 'SYN_SECRET'].join(':');
    const nested = 'https://b.test/cb?token=SYN_SECRET';

    expect(redactSensitiveUrl('https://a.test/?next=/cb?token=SYN_SECRET&p=1')).toBe(
      'https://a.test/?next=/cb?token=[REDACTED]&p=1'
    );
    expect(redactSensitiveUrl(`https://a.test/?next=https://${userinfo}@b.test/`)).toBe(
      'https://a.test/?next=https://[REDACTED]@b.test/'
    );

    for (const encoded of [
      encodeURIComponent(nested),
      encodeURIComponent(encodeURIComponent(nested)),
      encodeURIComponent(`https://c.test/?to=${encodeURIComponent(nested)}`),
      encodeURIComponent(`https://${userinfo}@b.test/`),
    ]) {
      expect(redactSensitiveUrl(`https://a.test/?next=${encoded}&p=1`)).toBe(
        'https://a.test/?next=[REDACTED]&p=1'
      );
    }

    // A question mark inside a sensitive value does not end it.
    expect(redactSensitiveUrl('https://a.test/?token=SYN?SECRET')).toBe(
      'https://a.test/?token=[REDACTED]'
    );
    expect(redactSensitiveUrl(`https://a.test/${'?a='.repeat(50_000)}SYN?b`)).not.toContain('SYN');
  });

  it('reads the valid escapes around a malformed one', () => {
    const nested = encodeURIComponent('https://b.test/?token=SYN_SECRET#');

    expect(redactSensitiveUrl(`https://a.test/?next=${nested}%ZZ`)).toBe(
      'https://a.test/?next=[REDACTED]'
    );
    expect(redactSensitiveUrl('https://a.test/?q=100%ZZ%20off')).toBe(
      'https://a.test/?q=100%ZZ%20off'
    );
  });

  it('drops the user and password a url carries', () => {
    const userinfo = ['SYN_USER', 'SYN_SECRET'].join(':');

    expect(redactSensitiveUrl(`https://${userinfo}@a.example/x`)).toBe(
      'https://[REDACTED]@a.example/x'
    );
  });
});

describe('header redaction', () => {
  it('replaces the values of listed header names', () => {
    expect(
      redactSensitiveHeaders({
        accept: 'application/json',
        authorization: 'Bearer sk-live-abc123',
        'content-type': 'application/json',
        cookie: 'session=abc; other=def',
        'proxy-authorization': 'Basic dXNlcjpwYXNz',
        'set-cookie': 'sid=xyz; HttpOnly',
        'x-amz-security-token': 'st credentials',
        'x-api-key': 'ak-123',
        'x-csrf-token': 'csrf-1',
        'x-gitlab-token': 'glpat-abc',
        'x-hub-signature-256': 'sha256=deadbeef',
      })
    ).toStrictEqual({
      accept: 'application/json',
      authorization: '[REDACTED]',
      'content-type': 'application/json',
      cookie: '[REDACTED]',
      'proxy-authorization': '[REDACTED]',
      'set-cookie': '[REDACTED]',
      'x-amz-security-token': '[REDACTED]',
      'x-api-key': '[REDACTED]',
      'x-csrf-token': '[REDACTED]',
      'x-gitlab-token': '[REDACTED]',
      'x-hub-signature-256': '[REDACTED]',
    });
  });

  it('matches names case-insensitively and keeps the original casing', () => {
    const result = redactSensitiveHeaders({ Authorization: 'Bearer x', COOKIE: 'a=b' });

    expect(result).toStrictEqual({ Authorization: '[REDACTED]', COOKIE: '[REDACTED]' });
  });

  it('does not mutate the input record', () => {
    const input = { authorization: 'Bearer fixture-auth' };

    redactSensitiveHeaders(input);

    expect(input.authorization).toBe('Bearer fixture-auth');
  });

  it('passes undefined through so the renderer keeps its none marker', () => {
    const input: Record<string, string> | undefined = undefined;

    expect(redactSensitiveHeaders(input)).toBeUndefined();
  });
});

describe('body redaction', () => {
  it('replaces values of listed keys in JSON bodies and leaves other values', () => {
    expect(
      redactSensitiveBody(
        '{"username":"ada","password":"hunter2","api_key":"ak-1","nested":{"session":"s-1","note":"kept"}}'
      )
    ).toBe(
      JSON.stringify(
        {
          username: 'ada',
          password: '[REDACTED]',
          api_key: '[REDACTED]',
          nested: { session: '[REDACTED]', note: 'kept' },
        },
        null,
        2
      )
    );
  });

  it('redacts nested JSON objects across arbitrary depth', () => {
    expect(
      redactSensitiveBody(
        '{"outer":{"inner":{"token":"t-1","label":"kept"},"list":[{"secret":"s-1"}]}}'
      )
    ).toBe(
      JSON.stringify(
        {
          outer: {
            inner: { token: '[REDACTED]', label: 'kept' },
            list: [{ secret: '[REDACTED]' }],
          },
        },
        null,
        2
      )
    );
  });

  it('replaces every private-key field spelling in JSON bodies', () => {
    expect(
      redactSensitiveBody(
        '{"private_key":"a","privateKey":"b","private-key":"c","client_email":"svc@example.com"}'
      )
    ).toBe(
      JSON.stringify(
        {
          private_key: '[REDACTED]',
          privateKey: '[REDACTED]',
          'private-key': '[REDACTED]',
          client_email: 'svc@example.com',
        },
        null,
        2
      )
    );
  });

  it('replaces private-key material whatever its JSON key or array position', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody';

    expect(
      redactSensitiveBody(JSON.stringify({ items: [{ note: 'kept' }, pem], material: pem }))
    ).toBe(
      JSON.stringify({ items: [{ note: 'kept' }, '[REDACTED]'], material: '[REDACTED]' }, null, 2)
    );
  });

  it('replaces typed private-key labels and leaves public key material', () => {
    expect(
      redactSensitiveBody(
        JSON.stringify({
          ec: '-----BEGIN EC PRIVATE KEY-----',
          pgp: '-----BEGIN PGP PRIVATE KEY BLOCK-----',
          public: '-----BEGIN PUBLIC KEY-----',
          cert: '-----BEGIN CERTIFICATE-----',
        })
      )
    ).toBe(
      JSON.stringify(
        {
          ec: '[REDACTED]',
          pgp: '[REDACTED]',
          public: '-----BEGIN PUBLIC KEY-----',
          cert: '-----BEGIN CERTIFICATE-----',
        },
        null,
        2
      )
    );
  });

  it('matches keys case-insensitively and walks arrays', () => {
    expect(redactSensitiveBody('[{"Token":"t1"},{"ok":true}]')).toBe(
      JSON.stringify([{ Token: '[REDACTED]' }, { ok: true }], null, 2)
    );
  });

  it('returns undefined for non-object JSON scalars', () => {
    expect(redactSensitiveBody('"just a string"')).toBeUndefined();
    expect(redactSensitiveBody('42')).toBeUndefined();
  });

  it('keeps the unstructured pass when a JSON body is nested beyond the walk', () => {
    // A body nested far past the walk's recursion budget still returns, so the
    // Renderer keeps the body instead of the tool call failing.
    let body = '"leaf"';
    for (let index = 0; index < 200_000; index += 1) {
      body = `{"a":${body}}`;
    }

    expect(redactSensitiveBody(body)).toBeUndefined();
  });

  it('replaces listed keys in a JSON body nested beyond the walk', () => {
    const depth = 200_000;
    const body = `${'{"a":'.repeat(depth)}{"password":"SYN\\"VALUE","ok":1}${'}'.repeat(depth)}`;

    expect(redactSensitiveBody(body)).toBe(
      `${'{"a":'.repeat(depth)}{"password":"[REDACTED]","ok":1}${'}'.repeat(depth)}`
    );
  });

  it('reads malformed JSON once, however its quotes are arranged', () => {
    const size = 100_000;
    const startedAt = performance.now();

    expect(redactSensitiveBody(`{"${String.raw`\"`.repeat(size)}`)).toBeUndefined();
    expect(redactSensitiveBody(`{${'"'.repeat(size * 2)}`)).toBeUndefined();
    expect(redactSensitiveBody(`{${'" '.repeat(size)}`)).toBeUndefined();
    // Quadratic work on these takes many seconds.
    expect(performance.now() - startedAt).toBeLessThan(1500);
    // A stray quote before a key does not hide it.
    expect(redactSensitiveBody('{"a":"b"c","token":"SYN_A"')).toBe(
      '{"a":"b"c","token":"[REDACTED]"'
    );
  });

  it.each([
    [String.raw`{\"password":"SYN_A","n":1}`, String.raw`{\"password":"[REDACTED]","n":1}`],
    [String.raw`{\"password\":\"SYN_A\",\"n\":1}`, String.raw`{\"password\":"[REDACTED]",\"n\":1}`],
    [String.raw`{"token\"x":"SYN_A","n":1,}`, String.raw`{"token\"x":"[REDACTED]","n":1,}`],
    ['{"password"\f:\u00A0"SYN_A"}', '{"password"\f:\u00A0"[REDACTED]"}'],
    // Two backslashes do not escape the opening quote, so the escaped quote inside does not end the value.
    [String.raw`{"password":\\"SYN\"SECRET"}`, '{"password":"[REDACTED]"}'],
    // A backslash hides a delimiter from the end of a bare value.
    [String.raw`{"password":SYN\,SECRET}`, '{"password":"[REDACTED]"}'],
    [String.raw`{"password":\,SECRET}`, '{"password":"[REDACTED]"}'],
    // A bare value that runs into a key takes the rest with it, so the key's own value is not printed.
    [String.raw`{"password":\,"token" : "SECRET"}`, '{"password":"[REDACTED]"'],
    [String.raw`{"password":\,"token x" : "SECRET"}`, '{"password":"[REDACTED]"'],
    [String.raw`{\"password\":\,\"token\" : \"SECRET\"}`, String.raw`{\"password\":"[REDACTED]"`],
    ['{"password":SYN"VALUE","n":1}', '{"password":"[REDACTED]","n":1}'],
    // A key or value that ends with a backslash of its own still ends at its quote.
    [
      String.raw`{\"password\":\,\"token\\\\\" : \"SECRET\"}`,
      String.raw`{\"password\":"[REDACTED]"`,
    ],
    [
      String.raw`{\"password\":\"SYN\\\\\",\"token\":\"SECRET\"}`,
      String.raw`{\"password\":"[REDACTED]",\"token\":"[REDACTED]"}`,
    ],
    // One layer deeper, the quote inside the value does not end it.
    [
      String.raw`{\"password\":\"SYN\\\"SECRET\",\"n\":1}`,
      String.raw`{\"password\":"[REDACTED]",\"n\":1}`,
    ],
    // A quote inside a key that was escaped once more does not cut the key.
    [String.raw`{\"token\\\"x\":\"SYN_A\"}`, String.raw`{\"token\\\"x\":"[REDACTED]"}`],
    [String.raw`{"token\"x\\":"SYN_A",}`, String.raw`{"token\"x\\":"[REDACTED]",}`],
    // The escaped letter of such a key was escaped once more too.
    [String.raw`{\"to\\u006ben\":\"SYN_A\"}`, String.raw`{\"to\\u006ben\":"[REDACTED]"}`],
  ])('finds the sensitive key of malformed %s', (body, printed) => {
    expect(redactSensitiveBody(body)).toBe(printed);
  });

  it('replaces listed keys in JSON text that does not parse', () => {
    expect(redactSensitiveBody('{"token":"SYN_A","n":1}\n{"token":"SYN_B"}')).toBe(
      '{"token":"[REDACTED]","n":1}\n{"token":"[REDACTED]"}'
    );
    expect(redactSensitiveBody(String.raw`{"to\u006ben": "SYN_CUT`)).toBe(
      String.raw`{"to\u006ben": "[REDACTED]"`
    );
    // Where a listed key holds a container, nothing after it is trusted.
    expect(redactSensitiveBody('{"session":{"id":"SYN_ID"},')).toBe('{"session":"[REDACTED]"');
  });

  it('replaces private-key material after a key ending in a delimiter', () => {
    const pem = `${pemHeader}MIIEfixtureBody`;
    const percentEncoded = encodeURIComponent(pem);
    const unicodeEncoded = Array.from(pem, unicodeEscape).join('');

    for (const key of ['a:', 'a,', 'a[', 'a{']) {
      expect(redactSensitiveBody(`{"${key}":"${percentEncoded}","pad":"x"`)).toBe(
        `{"${key}":"[REDACTED]","pad":"x"`
      );
      expect(redactSensitiveBody(`{"${key}":"${unicodeEncoded}","pad":"x"`)).toBe(
        `{"${key}":"[REDACTED]","pad":"x"`
      );
      expect(redactSensitiveBody(`{"${key}":["${percentEncoded}","pad":"x"`)).toBe(
        `{"${key}":["[REDACTED]","pad":"x"`
      );
      expect(redactSensitiveBody(`{"${key}":["${unicodeEncoded}","pad":"x"`)).toBe(
        `{"${key}":["[REDACTED]","pad":"x"`
      );
    }

    // A real string value equal to ":" does not hide the next array element.
    expect(redactSensitiveBody(`[":","${percentEncoded}","pad":"x"`)).toBe(
      `[":","[REDACTED]","pad":"x"`
    );
    expect(redactSensitiveBody(`[":","${unicodeEncoded}","pad":"x"`)).toBe(
      `[":","[REDACTED]","pad":"x"`
    );
  });

  it('replaces urlencoded listed-key values only', () => {
    expect(redactSensitiveBody('user=ada&password=hunter2&remember=true')).toBe(
      'user=ada&password=[REDACTED]&remember=true'
    );
  });

  it('matches urlencoded keys case-insensitively and by fragment', () => {
    expect(redactSensitiveBody('Password=x&authToken=y&z=1')).toBe(
      'Password=[REDACTED]&authToken=[REDACTED]&z=1'
    );
  });

  it('returns undefined for an equals-sign text that is not a form', () => {
    expect(redactSensitiveBody('1 + 1 = 2')).toBeUndefined();
  });

  it('replaces listed pairs when the body also carries non-pair segments', () => {
    expect(redactSensitiveBody('note=boundary=x&password=hunter2&flag')).toBe(
      'note=boundary=x&password=[REDACTED]&flag'
    );
  });

  it('replaces bracket-notation names by fragment match', () => {
    expect(redactSensitiveBody('user[password]=hunter2&remember=true')).toBe(
      'user[password]=[REDACTED]&remember=true'
    );
  });

  it('replaces multipart listed-field values and keeps other parts', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="username"',
      '',
      'ada',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="username"',
        '',
        'ada',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('locates the multipart value line past extra part headers', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      'Content-Type: application/json',
      '',
      'hunter2',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        'Content-Type: application/json',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces an empty multipart field value region', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      '',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a multi-line multipart value region up to the delimiter', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      'more-of-the-value',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a multipart value region spanning blank lines', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '',
      'more-of-the-value',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces multipart values that begin with the delimiter prefix', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      '--hunter2',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a form value that holds private-key material under any name', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody';

    expect(redactSensitiveBody(`user=ada&material=${encodeURIComponent(pem)}&flag=true`)).toBe(
      'user=ada&material=[REDACTED]&flag=true'
    );
  });

  it('replaces a form value whose spaces are plus signs', () => {
    expect(redactSensitiveBody('material=-----BEGIN+OPENSSH+PRIVATE+KEY-----&flag=true')).toBe(
      'material=[REDACTED]&flag=true'
    );
  });

  it('leaves a form value with a malformed escape unmatched instead of throwing', () => {
    expect(redactSensitiveBody('material=%E0%A4%A&flag=true')).toBeUndefined();
  });

  it('replaces a multipart part value that holds private-key material under any name', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="username"',
      '',
      'ada',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="material"',
      '',
      '-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="username"',
        '',
        'ada',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="material"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('keeps a following part masked when an earlier part has no blank separator', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="username"',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      'hunter2',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="username"',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="password"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a pem block in a plain text body and keeps the surrounding text', () => {
    const block = '-----BEGIN EC PRIVATE KEY-----MIIEfixtureBody-----END EC PRIVATE KEY-----';

    expect(redactSensitiveBody(['downloaded material', block, 'trailer'].join('\n'))).toBe(
      ['downloaded material', '[REDACTED]', 'trailer'].join('\n')
    );
  });

  it('replaces a multipart part value when the name is unquoted', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name=password',
      '',
      'hunter2',
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name=password',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a pem block in a file part that carries no name', () => {
    const block = '-----BEGIN EC PRIVATE KEY-----MIIEfixtureBody-----END EC PRIVATE KEY-----';
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data',
      'Content-Type: application/octet-stream',
      '',
      block,
      '--BOUNDARY--',
      '',
    ].join('\r\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data',
        'Content-Type: application/octet-stream',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\r\n')
    );
  });

  it('replaces a pgp armored block in a plain text body', () => {
    const block = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'MIIEfixtureBody',
      '-----END PGP PRIVATE KEY BLOCK-----',
    ].join('\n');

    expect(redactSensitiveBody(['downloaded material', block, 'trailer'].join('\n'))).toBe(
      ['downloaded material', '[REDACTED]', 'trailer'].join('\n')
    );
  });

  it('replaces a block in a form segment that carries no separator', () => {
    expect(
      redactSensitiveBody(
        'password=hunter2&-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody&flag=true'
      )
    ).toBe('password=[REDACTED]&[REDACTED]');
  });

  it('returns undefined for free-text bodies', () => {
    expect(redactSensitiveBody('plain text body')).toBeUndefined();
  });

  it('redacts a deeply nested JSON body without recursive traversal', () => {
    let body = '{"password":"p"}';
    for (let depth = 0; depth < 400; depth += 1) {
      body = `{"wrap":${body}}`;
    }

    const result = redactSensitiveBody(body);

    expect(result).toContain('"password": "[REDACTED]"');
    expect(result).not.toContain('"password": "p"');
  });

  it('keeps an own __proto__ property redacted without prototype pollution', () => {
    const result = redactSensitiveBody('{"__proto__":{"password":"p","keep":"k"},"safe":"ok"}');

    expect(result).toBe(
      JSON.stringify(
        JSON.parse('{"__proto__":{"password":"[REDACTED]","keep":"k"},"safe":"ok"}'),
        null,
        2
      )
    );

    const parsed = parseJsonObject(result!);

    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.hasOwn(Object.prototype, 'password')).toBe(false);
  });

  it('enumerates each visited JSON container exactly once and skips sensitive subtrees', () => {
    const keys = vi.spyOn(Object, 'keys');
    const entries = vi.spyOn(Object, 'entries');
    const values = vi.spyOn(Object, 'values');
    const arrayMap = vi.spyOn(Array.prototype, 'map');
    const body =
      '{"token":{"deep":{"nested":"x"}},"keep":{"value":1},"list":[{"item":2},[{"leaf":3}]],"secrets":[{"password":"p"}]}';

    try {
      expect(redactSensitiveBody(body)).toBe(
        JSON.stringify(
          {
            token: '[REDACTED]',
            keep: { value: 1 },
            list: [{ item: 2 }, [{ leaf: 3 }]],
            secrets: '[REDACTED]',
          },
          null,
          2
        )
      );
      expect(keys).toHaveBeenCalledTimes(4);
      expect(entries).not.toHaveBeenCalled();
      expect(values).not.toHaveBeenCalled();
      expect(arrayMap).not.toHaveBeenCalled();
    } finally {
      keys.mockRestore();
      entries.mockRestore();
      values.mockRestore();
      arrayMap.mockRestore();
    }
  });
});

describe('base64 body redaction', () => {
  it('replaces listed keys in a base64 JSON body', () => {
    expect(redactSensitiveBase64Body(encode('{"ok":true,"password":"hunter2"}'))).toBe(
      JSON.stringify({ ok: true, password: '[REDACTED]' }, null, 2)
    );
  });

  it('replaces listed pairs in a base64 urlencoded body', () => {
    expect(redactSensitiveBase64Body(encode('user=ada&password=hunter2'))).toBe(
      'user=ada&password=[REDACTED]'
    );
  });

  it('replaces private-key material in a base64 JSON body', () => {
    const body = encode(
      JSON.stringify({ material: '-----BEGIN ENCRYPTED PRIVATE KEY-----MIIEfixtureBody' })
    );

    expect(redactSensitiveBase64Body(body)).toBe(
      JSON.stringify({ material: '[REDACTED]' }, null, 2)
    );
  });

  it('decodes a wrapped payload', () => {
    const encoded = encode('{"token":"t-1"}');

    expect(redactSensitiveBase64Body(`${encoded.slice(0, 4)}\n${encoded.slice(4)}`)).toBe(
      JSON.stringify({ token: '[REDACTED]' }, null, 2)
    );
  });

  it('returns undefined when the decoded body has nothing to replace', () => {
    expect(redactSensitiveBase64Body(encode('{"ok":true}'))).toBeUndefined();
  });

  it('returns undefined for a binary payload', () => {
    expect(redactSensitiveBase64Body(encode('\u0089PNG\r\n\u001A\n'))).toBeUndefined();
  });

  it('returns undefined for text that is not a JSON or form body', () => {
    expect(redactSensitiveBase64Body(encode('plain text body'))).toBeUndefined();
  });

  it('returns undefined for a payload above the decode bound', () => {
    const payload = encode(`{"token":"${'a'.repeat(100_000)}"}`);

    expect(payload.length).toBeGreaterThan(100_000);
    expect(redactSensitiveBase64Body(payload)).toBeUndefined();
  });
});

describe('response body rendering', () => {
  it('replaces fields in a plain body', () => {
    expect(renderResponseBody('{"token":"t-1"}', false)).toBe(
      JSON.stringify({ token: '[REDACTED]' }, null, 2)
    );
  });

  it('keeps the marker for a body that decodes to nothing to replace', () => {
    expect(renderResponseBody(encode('{"ok":true}'), true)).toBe(
      `(base64) ${encode('{"ok":true}')}`
    );
  });

  it('replaces a pem block in a plain body', () => {
    const block = '-----BEGIN EC PRIVATE KEY-----MIIEfixtureBody-----END EC PRIVATE KEY-----';

    expect(renderResponseBody(['material', block].join('\n'), false)).toBe(
      ['material', '[REDACTED]'].join('\n')
    );
  });

  it('marks a decoded body that carries a pem block', () => {
    const block = '-----BEGIN EC PRIVATE KEY-----MIIEfixtureBody-----END EC PRIVATE KEY-----';

    expect(renderResponseBody(encode(block), true)).toBe('(base64, decoded) [REDACTED]');
  });

  it('leaves out a base64 body too long to check', () => {
    const body = encode(JSON.stringify({ pad: 'x'.repeat(100_000), password: 'SYN_VALUE' }));
    const rendered = renderResponseBody(body, true);

    expect(rendered).toContain('too long to check for credentials');
    expect(rendered).not.toContain(body.slice(-40));
  });

  it('marks a decoded body', () => {
    expect(renderResponseBody(encode('{"token":"t-1"}'), true)).toBe(
      `(base64, decoded) ${JSON.stringify({ token: '[REDACTED]' }, null, 2)}`
    );
  });

  it('bounds an oversized JSON body before parsing and still redacts the prefix', () => {
    const body = `{"session":"fixture-value","pad":"${'x'.repeat(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 2
    )}"}`;
    const parseSpy = vi.spyOn(JSON, 'parse');
    let rendered = '';
    let parsedLengths: number[] = [];

    try {
      rendered = renderResponseBody(body, false);
      parsedLengths = parseSpy.mock.calls.map(([text]) => text.length);
    } finally {
      parseSpy.mockRestore();
    }

    expect(parsedLengths.length).toBeGreaterThan(0);
    expect(Math.max(...parsedLengths)).toBeLessThanOrEqual(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH);
    expect(rendered).toMatch(/"session":"\[REDACTED\]"[\s\S]*\.\.\. \(body truncated\)$/);
    expect(rendered).not.toContain('fixture-value');
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });

  it('bounds the text replacement work for an oversized plain body', () => {
    const body = 'x'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 100);
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');
    let rendered = '';
    let receiverLengths: number[] = [];

    try {
      rendered = renderResponseBody(body, false);
      receiverLengths = replaceAllSpy.mock.contexts.map(receiver => String(receiver).length);
    } finally {
      replaceAllSpy.mockRestore();
    }

    expect(receiverLengths.length).toBeGreaterThan(0);
    expect(Math.max(...receiverLengths)).toBeLessThanOrEqual(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH);
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });

  it('caps formatting expansion beyond the output length', () => {
    const entries = Array.from(
      { length: 900 },
      (_entry, index) => `"key${String(index)}":"value${String(index)}"`
    ).join(',');
    const body = `{${entries}}`;

    expect(body.length).toBeLessThanOrEqual(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH);

    const rendered = renderResponseBody(body, false);

    expect(rendered.endsWith('... (body truncated)')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });

  it('redacts an oversized private-key body and keeps the truncation marker', () => {
    const header = ['-----', 'BEGIN', ' RSA ', 'PRIVATE', ' KEY-----'].join('');
    const body = `${header}\n${'A'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 2)}`;

    expect(renderResponseBody(body, false)).toBe('[REDACTED]... (body truncated)');
  });

  it('redacts a private-key label split across the cutoff', () => {
    const header = ['-----', 'BEGIN', ' RSA ', 'PRIVATE', ' KEY-----'].join('');
    const prefix = 'a'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH - 8);
    const body = `${prefix}${header}${'A'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH)}`;
    const rendered = renderResponseBody(body, false);

    expect(rendered).not.toContain('-----');
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });

  it('caps oversized base64 renderings with the truncation marker', () => {
    const body = encode('a'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 2));
    const rendered = renderResponseBody(body, true);

    expect(rendered.startsWith('(base64) ')).toBe(true);
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });

  it('redacts a percent-encoded private key in an oversized JSON body', () => {
    const pem = `${pemHeader}${'A'.repeat(64)}`;
    const encoded = encodeURIComponent(pem);
    const body = JSON.stringify({
      material: encoded,
      pad: 'x'.repeat(MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 2),
    });
    const rendered = renderResponseBody(body, false);

    expect(rendered).toContain('"material":"[REDACTED]"');
    expect(rendered).not.toContain(encoded);
    expect(rendered).not.toContain('BEGIN');
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
  });

  it('redacts a unicode-escaped private key in an oversized JSON body', () => {
    const pem = `${pemHeader}MIIEfixtureBody`;
    const escaped = Array.from(pem, unicodeEscape).join('');
    const body = `{"material":"${escaped}","pad":"${'x'.repeat(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH * 2
    )}"}`;
    const rendered = renderResponseBody(body, false);

    expect(rendered).toContain('"material":"[REDACTED]"');
    expect(rendered).not.toContain('\\u002d');
    expect(rendered).not.toContain('PRIVATE');
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
  });

  it('redacts a percent-encoded private-key label split across the cutoff', () => {
    const pem = `${pemHeader}${'A'.repeat(64)}`;
    const encoded = encodeURIComponent(pem);
    const body = `material=${'a'.repeat(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH - 14 - 'material='.length
    )}${encoded}&pad=${'x'.repeat(100)}`;
    const rendered = renderResponseBody(body, false);

    expect(rendered).not.toContain('BEGIN');
    expect(rendered).not.toContain('PRIVATE');
    expect(rendered).not.toContain('%2');
    expect(rendered.endsWith('... (body truncated)')).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(
      MAX_BROWSER_TOOL_RESPONSE_BODY_LENGTH + '... (body truncated)'.length
    );
  });
});
