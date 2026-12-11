import { describe, expect, it } from 'vitest';
import {
  mapUpstreamStatus,
  readBoundedBody,
  readBoundedResponse,
  redactLiteralPreview,
  redactSensitive,
  redactSensitiveDeep,
} from '../../src/upstream';

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe('readBoundedResponse', () => {
  it('returns the whole body within the cap', async () => {
    const encoder = new TextEncoder();
    const res = new Response(streamOf([encoder.encode('{"ok":'), encoder.encode('true}')]));
    const read = await readBoundedResponse(res, 64, Date.now() + 5_000);
    expect(read.ok && new TextDecoder().decode(read.bytes)).toBe('{"ok":true}');
  });

  it('refuses a declared content-length over the cap without reading the body', async () => {
    const res = new Response('x'.repeat(10), { headers: { 'content-length': '1000000' } });
    expect(await readBoundedResponse(res, 100, Date.now() + 5_000)).toEqual({
      ok: false,
      kind: 'response_too_large',
    });
  });

  it('stops an undeclared stream as soon as it crosses the cap', async () => {
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    expect(await readBoundedResponse(new Response(endless), 4096, Date.now() + 5_000)).toEqual({
      ok: false,
      kind: 'response_too_large',
    });
    expect(pulls).toBeLessThan(10);
  });

  it('times out a stalled body at the deadline', async () => {
    const stalled = new ReadableStream<Uint8Array>({ start() {} });
    const started = Date.now();
    expect(await readBoundedResponse(new Response(stalled), 1024, started + 50)).toEqual({
      ok: false,
      kind: 'timeout',
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('maps a failing upstream stream to unavailable', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    expect(await readBoundedResponse(new Response(broken), 1024, Date.now() + 5_000)).toEqual({
      ok: false,
      kind: 'unavailable',
    });
  });

  it('reads a body whose stream is already locked as failed instead of throwing', async () => {
    const res = new Response('already being read');
    res.body?.getReader();
    expect(await readBoundedBody(res, 1024, Date.now() + 5_000)).toEqual({
      ok: false,
      kind: 'failed',
    });
  });
});

describe('redactSensitive', () => {
  it.each([
    [`kilo_irp_axiom_${'A'.repeat(43)}`, '[secret]'],
    ['xaat-0123abcd-4567-89ef', '[secret]'],
    ['xapt-0123abcd-4567-89ef', '[secret]'],
    ['sntrys_eyJpYXQiOjE3MDB9_abc=', '[secret]'],
    ['sntryu_0123456789abcdef', '[secret]'],
    ['sk-proj-0123456789abcdefABCD', '[secret]'],
    [`ghp_${'a'.repeat(36)}`, '[secret]'],
    [`github_pat_${'a'.repeat(40)}`, '[secret]'],
    [`eyJ${'a'.repeat(20)}.eyJ${'b'.repeat(20)}.${'c'.repeat(20)}`, '[secret]'],
    ['Authorization: Bearer abc.def-ghi', 'Authorization: Bearer [secret]'],
    ['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [secret]'],
    // Assembled from parts so secret scanners do not read a connection string here.
    [['postgresql', '://user:pass@db.internal:5432/app'].join(''), '[secret]'],
    ['dsn https://0123abcdef@o1.ingest.sentry.io/42 end', 'dsn [secret] end'],
    [
      'https://r2.example.com/obj?X-Amz-Signature=deadbeef&part=1&access_token=xyz',
      'https://r2.example.com/obj?X-Amz-Signature=[secret]&part=1&access_token=[secret]',
    ],
    [
      'https://app.example/cb#access_token=xyz&state=1',
      'https://app.example/cb#access_token=[secret]&state=1',
    ],
    ['https://x.example/y?token="abc def"&a=1', 'https://x.example/y?token=[secret]&a=1'],
    ["https://x.example/y?api_key='abc def'", 'https://x.example/y?api_key=[secret]'],
    ['client 203.0.113.7 connected', 'client [ip] connected'],
    ['from 2001:db8:85a3::8a2e:370:7334 ok', 'from [ip] ok'],
    ['fe80::1', '[ip]'],
  ])('redacts %s', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  it('leaves ordinary text, times, and code paths intact', () => {
    const text = 'status=500 at 12:30:45 in std::vector for user-1 (sk-short)';
    expect(redactSensitive(text)).toBe(text);
  });

  it('stays linear on adversarial JWT-like input and redacts long JWT payloads', () => {
    const started = performance.now();
    redactSensitive('eyJ'.repeat(100_000));
    redactSensitive(`eyJ${'.a'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(200);
    const longJwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(4096)}.sig_value`;
    expect(redactSensitive(`token ${longJwt}.`)).toBe('token [secret].');
    expect(redactSensitive(`file ${longJwt}.json`)).toBe('file [secret].json');
    expect(redactSensitive(`${longJwt}.${longJwt}.json`)).toBe('[secret].[secret].json');
    expect(redactSensitive(`jwt_${longJwt}`)).toBe('jwt_[secret]');
    expect(redactSensitive(`${longJwt}.jwt_${longJwt}.json`)).toBe('[secret].jwt_[secret].json');
    expect(redactSensitive('?password=part1;part2&next=1')).toBe('?password=[secret]&next=1');
    expect(redactSensitive('password="https://x?token=\\"secret\\"&tail"')).toBe(
      'password=[secret]'
    );
    expect(redactSensitive('access_token=abc&next=1;api_key="a\\"b";code="unterminated')).toBe(
      'access_token=[secret]&next=1;api_key=[secret];code=[secret]'
    );
    expect(redactSensitive('prefix access_token=abc123\napi_key=xyz')).toBe(
      'prefix access_token=[secret]\napi_key=[secret]'
    );
    expect(redactSensitiveDeep({ token: longJwt })).toEqual({ token: '[secret]' });
  });

  it('keeps a __proto__ key as an own property without changing the prototype', () => {
    const result = redactSensitiveDeep(JSON.parse('{"__proto__": {"note": "from 10.0.0.1"}}'));
    if (typeof result !== 'object' || result === null) throw new Error('expected an object');
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({
      note: 'from [ip]',
    });
  });

  it('redacts every string and key of nested JSON, and cuts off runaway depth', () => {
    expect(
      redactSensitiveDeep({
        message: 'retry from 10.0.0.1',
        tags: ['Bearer abc', 42, null, true],
        nested: { 'xaat-key-as-key': { dsn: 'https://abc123@sentry.io/7' } },
      })
    ).toEqual({
      message: 'retry from [ip]',
      tags: ['Bearer [secret]', 42, null, true],
      nested: { '[secret]': { dsn: '[secret]' } },
    });
    let deep: unknown = 'xaat-leaf';
    for (let i = 0; i < 40; i += 1) deep = [deep];
    expect(JSON.stringify(redactSensitiveDeep(deep))).not.toContain('xaat-leaf');
  });
});

describe('redactLiteralPreview', () => {
  it('replaces string and numeric literals, collapses whitespace, and keeps the structure', () => {
    expect(
      redactLiteralPreview(
        "['kilo-gateway']\n  | where user_email == 'a@b.c' and status >= 500\n  | take 10"
      )
    ).toBe('[?] | where user_email == ? and status >= ? | take ?');
    expect(redactLiteralPreview('x | where msg == @"C:\\path" or h"secret" or "q\\"x"')).toBe(
      'x | where msg == ? or ? or ?'
    );
    expect(redactLiteralPreview('x | where msg == "prose api_key=\\"secret\\" trailing"')).toBe(
      'x | where msg == ?'
    );
    expect(redactLiteralPreview("SELECT E'secret', can't, 'tail'")).toBe("SELECT ?, can't, ?");
  });

  it('replaces a literal left open or cut on a trailing backslash at the preview cutoff', () => {
    expect(redactLiteralPreview("x | where msg == 'unterminated secret value")).toBe(
      'x | where msg == ?'
    );
    expect(redactLiteralPreview('x | where msg == "unterminated')).toBe('x | where msg == ?');
    const prefix = "x | where msg == '";
    const body = `${'a'.repeat(512 * 4 - prefix.length - 1)}\\'secret'`;
    expect(redactLiteralPreview(`${prefix}${body}`)).toBe('x | where msg == ?');
    const dblPrefix = 'x | where msg == "';
    const dblBody = `${'b'.repeat(512 * 4 - dblPrefix.length - 1)}\\"secret"`;
    expect(redactLiteralPreview(`${dblPrefix}${dblBody}`)).toBe('x | where msg == ?');
  });

  it('redacts secrets before literals and truncates to the cap', () => {
    expect(redactLiteralPreview('auth xaat-abc123 from 10.1.2.3')).toBe('auth [secret] from [ip]');
    expect(redactLiteralPreview('a '.repeat(600))).toHaveLength(512);
    expect(redactLiteralPreview('abcdef', 3)).toBe('abc');
  });
});

const REJECTED = 'upstream rejected the request';
const UPSTREAM_DENIED = {
  status: 'query_error',
  code: 'upstream_denied',
  message: 'upstream refused the read credential',
};

describe('mapUpstreamStatus', () => {
  it.each([
    [400, { status: 'query_error', code: 'upstream_400', message: REJECTED }],
    [422, { status: 'query_error', code: 'upstream_422', message: REJECTED }],
    [401, UPSTREAM_DENIED],
    [403, UPSTREAM_DENIED],
    [404, { status: 'not_found' }],
    [302, { status: 'unavailable', retryAfterSeconds: 10 }],
    [429, { status: 'unavailable', retryAfterSeconds: 10 }],
    [502, { status: 'unavailable', retryAfterSeconds: 10 }],
  ])('maps %i', (status, expected) => {
    expect(mapUpstreamStatus(status)).toEqual(expected);
  });

  it('honours and clamps Retry-After', () => {
    expect(mapUpstreamStatus(429, '30')).toEqual({ status: 'unavailable', retryAfterSeconds: 30 });
    expect(mapUpstreamStatus(503, '0')).toEqual({ status: 'unavailable', retryAfterSeconds: 1 });
    expect(mapUpstreamStatus(503, '999999')).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 3600,
    });
    expect(mapUpstreamStatus(503, '9'.repeat(400))).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 3600,
    });
    expect(mapUpstreamStatus(503, 'not a date')).toEqual({
      status: 'unavailable',
      retryAfterSeconds: 10,
    });
    const inTwoMinutes = new Date(Date.now() + 120_000).toUTCString();
    const fromDate = mapUpstreamStatus(503, inTwoMinutes);
    expect(fromDate.status === 'unavailable' && fromDate.retryAfterSeconds).toBeGreaterThan(100);
  });

  it('redacts embedded URL userinfo credentials including @, /, and leading punctuation', () => {
    expect(redactSensitive('redis connect failed: http://svc:hunter2@redis:6379/0')).toBe(
      'redis connect failed: http://[secret]@redis:6379/0'
    );
    expect(redactSensitive('err -redis://svc:p@ss@redis:6379/0')).toBe(
      'err -redis://[secret]@redis:6379/0'
    );
    expect(redactSensitive('err amqp://user:pa/ss@mq:5672')).toBe('err amqp://[secret]@mq:5672');
    expect(redactSensitive("err redis://svc:pa'ss@redis:6379/0")).toBe(
      'err redis://[secret]@redis:6379/0'
    );
    expect(redactSensitive('err http://user:p://ss@host/')).toBe('err http://[secret]@host/');
    const longPass = 'x'.repeat(600);
    expect(redactSensitive(`err http://user:${longPass}@host/path`)).toBe(
      'err http://[secret]@host/path'
    );
  });

  it('redacts URL userinfo in linear time on repeated :// inputs without @', () => {
    const start = Date.now();
    const repeatedScheme = 'a://'.repeat(200_000);
    const repeatedColonSlash = 'h://x:1/'.repeat(100_000);
    expect(redactSensitive(repeatedScheme)).toBe(repeatedScheme);
    expect(redactSensitive(repeatedColonSlash)).toBe(repeatedColonSlash);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
