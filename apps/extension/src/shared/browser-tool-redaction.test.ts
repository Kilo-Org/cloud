/* eslint-disable max-lines -- one suite per replacement rule; the expected strings keep the input key order */
/* eslint-disable sort-keys -- the expected string preserves the input JSON key order */
import { describe, expect, it, vi } from 'vitest';
import {
  redactSensitiveBase64Body,
  redactSensitiveBody,
  redactSensitiveHeaders,
  redactSensitiveUrl,
  renderResponseBody,
} from './browser-tool-redaction';

const encode = (text: string): string => btoa(text);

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
    expect(redactSensitiveBody('{"a":"b"c","token":"a1"')).toBe('{"a":"b"c","token":"[REDACTED]"');
  });

  it.each([
    [String.raw`{\"password":"a1","n":1}`, String.raw`{\"password":"[REDACTED]","n":1}`],
    [String.raw`{\"password\":\"a1\",\"n\":1}`, String.raw`{\"password\":"[REDACTED]",\"n\":1}`],
    [String.raw`{"token\"x":"a1","n":1,}`, String.raw`{"token\"x":"[REDACTED]","n":1,}`],
    ['{"password"\f:\u00A0"a1"}', '{"password"\f:\u00A0"[REDACTED]"}'],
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
    [String.raw`{\"token\\\"x\":\"a1\"}`, String.raw`{\"token\\\"x\":"[REDACTED]"}`],
    [String.raw`{"token\"x\\":"a1",}`, String.raw`{"token\"x\\":"[REDACTED]",}`],
    // The escaped letter of such a key was escaped once more too.
    [String.raw`{\"to\\u006ben\":\"a1\"}`, String.raw`{\"to\\u006ben\":"[REDACTED]"}`],
  ])('finds the sensitive key of malformed %s', (body, printed) => {
    expect(redactSensitiveBody(body)).toBe(printed);
  });

  it('replaces listed keys in JSON text that does not parse', () => {
    expect(redactSensitiveBody('{"token":"a1","n":1}\n{"token":"b1"}')).toBe(
      '{"token":"[REDACTED]","n":1}\n{"token":"[REDACTED]"}'
    );
    expect(redactSensitiveBody(String.raw`{"to\u006ben": "c1`)).toBe(
      String.raw`{"to\u006ben": "[REDACTED]"`
    );
    // Where a listed key holds a container, nothing after it is trusted.
    expect(redactSensitiveBody('{"session":{"id":"SYN_ID"},')).toBe('{"session":"[REDACTED]"');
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

  it('replaces an entire urlencoded value that contains a semicolon', () => {
    expect(redactSensitiveBody('password=a;b=c&user=ada')).toBe('password=[REDACTED]&user=ada');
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

  it('redacts structured credentials inside JSON array and object string values', () => {
    const body = JSON.stringify({
      items: [JSON.stringify({ password: 'n1' })],
      form: 'user=ada&password=f1',
      encoded: JSON.stringify(JSON.stringify({ token: 'd1' })),
      url: 'https://a.example/cb?token=u1',
    });
    const result = redactSensitiveBody(body);

    expect(result).toBeDefined();
    expect(result).not.toMatch(/n1|f1|d1|u1/u);
    expect(parseJsonObject(result!)).toStrictEqual({
      items: ['{"password":"[REDACTED]"}'],
      form: 'user=ada&password=[REDACTED]',
      encoded: JSON.stringify(JSON.stringify({ token: '[REDACTED]' })),
      url: 'https://a.example/cb?token=[REDACTED]',
    });
  });

  it('redacts nested credentials in JSON string values past the depth bound', () => {
    let nested = JSON.stringify({ password: 'p1' });
    for (let layer = 0; layer < 8; layer += 1) {
      nested = JSON.stringify(nested);
    }

    const result = redactSensitiveBody(JSON.stringify({ data: nested }));

    expect(result).toBeDefined();
    expect(result).not.toContain('p1');
  });

  it('redacts encoded form field names and structured form field values', () => {
    expect(
      redactSensitiveBody(
        'state=%7B%22password%22%3A%22j1%22%7D&pass%77ord=m1&next=https%3A%2F%2Fa.example%2F%3Ftoken%3Du1'
      )
    ).toBe('state=[REDACTED]&pass%77ord=[REDACTED]&next=[REDACTED]');
    expect(redactSensitiveBody('data={"password":"r1"}&password=m1')).toBe(
      'data={"password":"[REDACTED]"}&password=[REDACTED]'
    );
  });

  it('replaces a named multipart part beside parts carrying form and data lines', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="password"',
      '',
      'plainvalue',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="payload"',
      '',
      'user=ada&token=t1',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="events"',
      '',
      'data: {"password":"d1"}',
      '--BOUNDARY--',
      '',
    ].join('\n');

    const result = redactSensitiveBody(body);

    expect(result).toContain(
      ['Content-Disposition: form-data; name="password"', '', '[REDACTED]'].join('\n')
    );
    expect(result).toContain(
      ['Content-Disposition: form-data; name="payload"', '', 'user=ada&token=[REDACTED]'].join('\n')
    );
    expect(result).not.toContain('plainvalue');
    expect(result).not.toContain('t1');
    expect(result).not.toContain('d1');
  });

  it('redacts structured multipart part bodies even when the body has no equals sign', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data',
      'Content-Type: application/json',
      '',
      '{"password":"j1"}',
      '--BOUNDARY--',
      '',
    ].join('\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data',
        'Content-Type: application/json',
        '',
        '{"password":"[REDACTED]"}',
        '--BOUNDARY--',
        '',
      ].join('\n')
    );
  });

  it('redacts structured and URL values in non-sensitive LF multipart parts', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="payload"',
      '',
      'user=ada&password=f1',
      '--BOUNDARY',
      'Content-Disposition: form-data; name="target"',
      '',
      'https://a.example/cb?token=u1',
      '--BOUNDARY--',
      '',
    ].join('\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="payload"',
        '',
        'user=ada&password=[REDACTED]',
        '--BOUNDARY',
        'Content-Disposition: form-data; name="target"',
        '',
        'https://a.example/cb?token=[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\n')
    );
  });

  it('redacts values inside prefixed, callback, event-stream, and assigned JSON bodies', () => {
    const prettyPassword = JSON.stringify({ password: '[REDACTED]' }, null, 2);
    const prettyToken = JSON.stringify({ token: '[REDACTED]' }, null, 2);

    expect(redactSensitiveBody(')]}\',\n{"password":"x1"}')).toBe(`)]}',\n${prettyPassword}`);
    expect(redactSensitiveBody('callback({"password":"q1"});')).toBe(
      `callback(${prettyPassword});`
    );

    const sse = 'data: {"password":"s1"}\n\n';
    expect(redactSensitiveBody(sse)).toBe(
      `data: ${prettyPassword.split('\n').join('\ndata: ')}\n\n`
    );
    expect(redactSensitiveBody('data: {"password":"c1')).toBe('data: {"password":"[REDACTED]"');

    expect(redactSensitiveBody('var a = {"password":"a1"};\nwindow.b = {"token":"b1"};')).toBe(
      `var a = ${prettyPassword};\nwindow.b = ${prettyToken};`
    );
  });

  it('keeps urlencoded form bodies carrying JSON values on the form path', () => {
    expect(redactSensitiveBody('state={"ok":true}&password=f1')).toBe(
      'state={"ok":true}&password=[REDACTED]'
    );
  });

  it('redacts credentials inside BOM-prefixed JSON bodies and string values', () => {
    const body = `\uFEFF${JSON.stringify({ items: ['{"password":"b1"}'] })}`;

    expect(redactSensitiveBody(body)).toBe(
      `\uFEFF${JSON.stringify({ items: ['{"password":"[REDACTED]"}'] }, null, 2)}`
    );
    expect(redactSensitiveBody(JSON.stringify({ data: '\uFEFF{"token":"b2"}' }))).toBe(
      JSON.stringify({ data: '\uFEFF{"token":"[REDACTED]"}' }, null, 2)
    );
  });

  it('redacts non-JSON structured values that start with JSON punctuation', () => {
    const body = JSON.stringify({ quoted: '"user=ada&password=f1"', broken: '{bad?token=u1' });

    expect(redactSensitiveBody(body)).toBe(
      JSON.stringify(
        { quoted: '"user=ada&password=[REDACTED]"', broken: '{bad?token=[REDACTED]' },
        null,
        2
      )
    );
  });

  it('redacts truncated assignments and mixed assigned lines', () => {
    const prettyPassword = JSON.stringify({ password: '[REDACTED]' }, null, 2);

    expect(redactSensitiveBody('export default {"password":"p1')).toBe(
      'export default {"password":"[REDACTED]"'
    );
    expect(redactSensitiveBody('var a = {"password":"a1"};\nuser=ada&password=f1')).toBe(
      `var a = ${prettyPassword};\nuser=ada&password=[REDACTED]`
    );
  });

  it('redacts mixed-line-ending multipart bodies', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="payload"',
      '',
      'line1\r\nuser=ada&password=f1',
      '--BOUNDARY--',
      '',
    ].join('\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="payload"',
        '',
        'line1\r\nuser=ada&password=[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\n')
    );
  });

  it('scans unclosed assignments once', () => {
    const startedAt = performance.now();

    redactSensitiveBody('a={;\n'.repeat(20_000));

    expect(performance.now() - startedAt).toBeLessThan(1500);
  });

  it('redacts URL and form values in the same string value', () => {
    expect(
      redactSensitiveBody(
        JSON.stringify({
          value: 'user=ada&password=v1&next=https://a.example/?token=u1',
        })
      )
    ).toBe(
      JSON.stringify(
        { value: 'user=ada&password=[REDACTED]&next=https://a.example/?token=[REDACTED]' },
        null,
        2
      )
    );
    expect(
      redactSensitiveBody(
        JSON.stringify({ value: 'user=ada password=v1 https://a.example/?token=u1' })
      )
    ).toBe(JSON.stringify({ value: 'user=ada password=[REDACTED]' }, null, 2));
  });

  it('redacts encoded and URL values in the same string value', () => {
    const result = redactSensitiveBody(
      JSON.stringify({
        value: 'next=https%3A%2F%2Fa.example%2F%3Ftoken%3De1&url=https://a.example/?token=u2',
      })
    );

    expect(result).toBeDefined();
    expect(result).not.toMatch(/e1|u2/u);
  });

  it('redacts valid escapes around a malformed escape in form and JSON values', () => {
    const encoded = 'https%3A%2F%2Fa.example%2F%3Ftoken%3Du1%ZZ';

    expect(redactSensitiveBody(`next=${encoded}`)).toBe('next=[REDACTED]');
    expect(redactSensitiveBody(JSON.stringify({ next: encoded }))).toBe(
      JSON.stringify({ next: '[REDACTED]' }, null, 2)
    );
  });

  it('continues redaction after malformed nested JSON in string and event-stream values', () => {
    expect(redactSensitiveBody(JSON.stringify({ value: '{"token":"t1"} password=s1' }))).toBe(
      JSON.stringify({ value: '{"token":"[REDACTED]"} password=[REDACTED]' }, null, 2)
    );
    expect(redactSensitiveBody('data: {"token":"t2"} password=s2\n\n')).toBe(
      'data: {"token":"[REDACTED]"} password=[REDACTED]\n\n'
    );
    expect(redactSensitiveBody('data: {"ok":true} password=s3\n\n')).toBe(
      'data: {"ok":true} password=[REDACTED]\n\n'
    );
  });

  it('redacts prefixed, callback, and assigned objects inside string values', () => {
    const xssi = `)]}',\n{"password":"x1"}`;
    const values = ['callback({"password":"q1"})', xssi, 'export default {"password":"a1"}'];

    for (const value of values) {
      const result = redactSensitiveBody(JSON.stringify({ value }));

      expect(result).toBeDefined();
      expect(result).toContain('[REDACTED]');
      expect(result).not.toMatch(/[qxa]1/u);
    }
  });

  it('redacts trailing credentials after wrapped and assigned JSON in string values', () => {
    const prettyToken = JSON.stringify({ token: '[REDACTED]' }, null, 2);

    expect(
      redactSensitiveBody(JSON.stringify({ value: 'callback({"token":"t1"}) password=s1' }))
    ).toBe(JSON.stringify({ value: `callback(${prettyToken}) password=[REDACTED]` }, null, 2));
    expect(
      redactSensitiveBody(JSON.stringify({ value: 'const x = {"token":"t2"}; password=s2' }))
    ).toBe(JSON.stringify({ value: `const x = ${prettyToken}; password=[REDACTED]` }, null, 2));
    expect(redactSensitiveBody('callback({"token":"t3"}) password=s3')).toBe(
      `callback(${prettyToken}) password=[REDACTED]`
    );
    expect(redactSensitiveBody('const x = {"token":"t4"}; password=s4')).toBe(
      `const x = ${prettyToken}; password=[REDACTED]`
    );
  });

  it('redacts prefixed objects in multipart parts and event-stream data', () => {
    const multipart = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="note"',
      '',
      'callback({"password":"m1"})',
      '--BOUNDARY--',
      '',
    ].join('\n');
    const multipartResult = redactSensitiveBody(multipart);
    const sseResult = redactSensitiveBody('data: callback({"password":"s1"})\n\n');

    expect(multipartResult).toContain('[REDACTED]');
    expect(multipartResult).not.toContain('m1');
    expect(sseResult).toContain('[REDACTED]');
    expect(sseResult).not.toContain('s1');
  });

  it('decodes multipart field names before matching', () => {
    const body = [
      '--BOUNDARY',
      'Content-Disposition: form-data; name="pass%77ord"',
      '',
      'hunter2',
      '--BOUNDARY--',
      '',
    ].join('\n');

    expect(redactSensitiveBody(body)).toBe(
      [
        '--BOUNDARY',
        'Content-Disposition: form-data; name="pass%77ord"',
        '',
        '[REDACTED]',
        '--BOUNDARY--',
        '',
      ].join('\n')
    );
  });

  it('redacts many expanding event-stream events in one pass', () => {
    const event = 'data: {"password":"p1"}\n\n';
    const startedAt = performance.now();
    const result = redactSensitiveBody(event.repeat(20_000));

    expect(performance.now() - startedAt).toBeLessThan(1500);
    expect(result).toBeDefined();
    expect(result).not.toContain('p1');
  });

  it('redacts a single event-stream value that expands to many lines', () => {
    const data = JSON.stringify(Array.from({ length: 70_000 }, () => ({ password: 'p1' })));
    const result = redactSensitiveBody(`data: ${data}\n\n`);

    expect(result).toBeDefined();
    expect(result).not.toContain('p1');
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
});
