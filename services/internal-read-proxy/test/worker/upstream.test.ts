import type { BundleResult, MintRequest, MintResult } from '@kilocode/sts-contracts';
import { INTERNAL_READ_PROXY_TOKEN_PREFIX, StsTransportError } from '@kilocode/sts-contracts';
import type * as StsContractsModule from '@kilocode/sts-contracts';
import { BOT_KEY_PREFIX, PAT_PREFIX } from '@kilocode/verify';
import type * as VerifyModule from '@kilocode/verify';
import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { fetchWebEligibility } from '../../src/auth';
import type { Env, ProxyConfig } from '../../src/env';
import { parseTraceContext, runWithTraceContext } from '../../src/trace';
import {
  UPSTREAM_UNAVAILABLE,
  assignRedactedProperty,
  createMemoizedRedactor,
  fetchBoundedJson,
  fetchBoundedUpstream,
  hasCredentialPrefix,
  isSensitiveFieldKey,
  mapUpstreamStatus,
  readBoundedBody,
  readBoundedResponse,
  readRequiredProxySecret,
  readRequiredProxySecrets,
  redactEmailAddresses,
  redactLiteralPreview,
  redactSensitive,
  redactSensitiveDeep,
  utf8ByteLength,
} from '../../src/upstream';

const contractPrefixes = vi.hoisted(() => {
  const openaiPrefix = ['sk', '-'].join('');
  const githubClassicPrefix = ['ghp', '_'].join('');
  const githubFineGrainedPrefix = ['github', '_pat_'].join('');
  return {
    irp: 'zz_irp_',
    pat: 'zz_pat_',
    bot: 'zz_bot_',
    openaiPrefix,
    githubClassicPrefix,
    githubFineGrainedPrefix,
    openaiSource: `${openaiPrefix}(?:zz!|[A-Za-z0-9_-]{16,})`,
    githubClassicSource: `${githubClassicPrefix}(?:zz!|[A-Za-z0-9]{20,})`,
    githubFineGrainedSource: `${githubFineGrainedPrefix}(?:zz!|[A-Za-z0-9_]{20,})`,
    postgresPrefixSource: ['(?:postgres(?:ql)?|zzpg):\\/', '\\/'].join(''),
    sentryDsnSource: ['https?:\\/\\/[0-9a-f]+', '@[^/\\s]+\\/\\d+|zzdsn:\\/', '\\/probe\\/1'].join(
      ''
    ),
  };
});

vi.mock('@kilocode/sts-contracts', async () => {
  const actual = await vi.importActual<typeof StsContractsModule>('@kilocode/sts-contracts');
  return {
    ...actual,
    INTERNAL_READ_PROXY_TOKEN_PREFIX: contractPrefixes.irp,
    INTERNAL_READ_PROXY_PROVIDER_KEY_PATTERNS: {
      openai: { prefix: contractPrefixes.openaiPrefix, source: contractPrefixes.openaiSource },
      githubClassic: {
        prefix: contractPrefixes.githubClassicPrefix,
        source: contractPrefixes.githubClassicSource,
      },
      githubFineGrained: {
        prefix: contractPrefixes.githubFineGrainedPrefix,
        source: contractPrefixes.githubFineGrainedSource,
      },
    },
    INTERNAL_READ_PROXY_POSTGRES_URL_PREFIX_SOURCE: contractPrefixes.postgresPrefixSource,
    INTERNAL_READ_PROXY_SENTRY_DSN_PATTERN_SOURCE: contractPrefixes.sentryDsnSource,
  };
});

vi.mock('@kilocode/verify', async () => {
  const actual = await vi.importActual<typeof VerifyModule>('@kilocode/verify');
  return {
    ...actual,
    PAT_PREFIX: contractPrefixes.pat,
    BOT_KEY_PREFIX: contractPrefixes.bot,
  };
});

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

  it.each([
    { length: '1000000', remainingMs: 5_000, kind: 'response_too_large' },
    { length: '10', remainingMs: -1, kind: 'timeout' },
  ])('returns $kind without waiting for cancellation', async ({ length, remainingMs, kind }) => {
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const res = new Response(new ReadableStream({ cancel }), {
      headers: { 'content-length': length },
    });
    const settled = vi.fn();
    const read = readBoundedResponse(res, 100, Date.now() + remainingMs).then(settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith({ ok: false, kind }));
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      cleanup.resolve();
      await read;
    }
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

describe('hasCredentialPrefix', () => {
  it.each([
    'kilo_irp_x',
    'kilo_pat_x',
    'kilo_bot_x',
    'xaat-fixture',
    'xapt-fixture',
    'sntrys_fixture',
    'sntryu_fixture',
    'phx_fixture',
    ['postgres:', '//user:pass@db/app'].join(''),
    ['postgresql:', '//user:pass@db/app'].join(''),
    ['https://', '0123abcdef', '@o1.ingest.sentry.io/42'].join(''),
    'KILO_PAT_X',
  ])('matches canonical credential prefix %s', value => {
    expect(hasCredentialPrefix(value)).toBe(true);
  });

  it.each(['kilo_irp', 'path', 'pattern', 'https://example.test', 'postgres'])(
    'ignores non-credential text %s',
    value => {
      expect(hasCredentialPrefix(value)).toBe(false);
    }
  );
});

describe('isSensitiveFieldKey', () => {
  it.each([
    'session_key',
    'encryption_key',
    'master_key',
    'service_key',
    'signing_key',
    'hmac_key',
    'bearer',
    'pat',
    'x-bearer',
    'auth_pat',
  ])('treats %s as sensitive', key => {
    expect(isSensitiveFieldKey(key)).toBe(true);
  });

  it.each([
    'path',
    'pattern',
    'token_count',
    'prompt_tokens',
    'prompt-tokens',
    'authorization_mode',
    'token_mode',
    'connection_id',
    'connection_state',
    'connection_type',
    'connection_count',
    'connection_mode',
    'database_name',
    'database_type',
    'database_latency',
    'database_count',
    'database_mode',
    'disconnection',
    'inputTokens',
    'outputTokens',
    'usage.total_tokens',
    'total_input_tokens',
    'total_output_tokens',
    'cache_read_input_tokens',
    'cachedInputTokens',
    'uncachedInputTokens',
    'usageTokens',
  ])('keeps benign telemetry field %s visible', key => {
    expect(isSensitiveFieldKey(key)).toBe(false);
  });

  it.each([
    'passphrase_mode',
    'session_id_mode',
    'connection_string_mode',
    'database_url_mode',
    'auth_header_mode',
    'bearer_mode',
    'pat_mode',
    'apiKeyMode',
    'total_refresh_tokens',
    'api_key_total_tokens',
    'auth_input_tokens',
  ])('treats hard-secret key %s as sensitive', key => {
    expect(isSensitiveFieldKey(key)).toBe(true);
  });

  it('classifies bare session keys only when includeSession is requested', () => {
    expect(isSensitiveFieldKey('session')).toBe(false);
    expect(isSensitiveFieldKey('session', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('user_session', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('req.session', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('userSession', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('appSession', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('sessionValue', { includeSession: true })).toBe(true);
    expect(isSensitiveFieldKey('session_count', { includeSession: true })).toBe(false);
    expect(isSensitiveFieldKey('sessionTotal', { includeSession: true })).toBe(false);
    expect(isSensitiveFieldKey('session_key')).toBe(true);
  });

  it.each([
    'auth.bearer',
    'auth.pat',
    'req.session',
    'api.key',
    'private.key',
    'encryption.key',
    'auth.header',
    'set.cookie',
    'connection.string',
    'database.url',
  ])('treats dotted key %s as sensitive for Sentry projections', key => {
    expect(isSensitiveFieldKey(key, { includeSession: true })).toBe(true);
  });

  it.each([
    'passphraseCount',
    'apiKeyTotal',
    'APIKEYTotal',
    'api_key_total',
    'apikey_total',
    'APIKEY_TOTAL',
    'apikeyCount',
    'apikey.total',
    'privateKeySum',
    'privatekey_sum',
    'authHeaderCount',
    'authheader_count',
    'authheaderCount',
    'connectionStringTotal',
    'databaseUrlTotal',
    'sessionKeyTotal',
    'sessionkey_count',
    'secretCount',
    'sessionIdCount',
    'session_id_count',
    'sessionid_count',
    'pat_count',
    'bearer_total',
    'bearer_token_count',
  ])('does not exempt secret-bearing metric key %s', key => {
    expect(isSensitiveFieldKey(key)).toBe(true);
  });

  it.each(['tokenCount', 'sessionTotal'])('keeps benign camelCase metric key %s visible', key => {
    expect(isSensitiveFieldKey(key, { includeSession: true })).toBe(false);
  });
});

describe('redactSensitive', () => {
  it.each([
    [`${INTERNAL_READ_PROXY_TOKEN_PREFIX}axiom_${'A'.repeat(43)}`, '[secret]'],
    [`${PAT_PREFIX}${'a'.repeat(43)}abcdef`, '[secret]'],
    [`${BOT_KEY_PREFIX}${'a'.repeat(43)}abcdef`, '[secret]'],
    [`prefix ${INTERNAL_READ_PROXY_TOKEN_PREFIX}axiom_partial`, 'prefix [secret]'],
    [`prefix ${BOT_KEY_PREFIX}partial`, 'prefix [secret]'],
    ['xaat-0123abcd-4567-89ef', '[secret]'],
    ['xapt-0123abcd-4567-89ef', '[secret]'],
    ['sntrys_eyJpYXQiOjE3MDB9_abc=', '[secret]'],
    ['sntrys_eyJpYXQiOjE3MDB9_ab+c/def==', '[secret]'],
    ['sntryu_0123456789abcdef', '[secret]'],
    ['sntryu_0123456789ab+c/def', '[secret]'],
    ['phx_0123456789abcdef', '[secret]'],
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
    ['contact reader@example.test now', 'contact [email] now'],
    [
      'élise%40intranet 汉字@例子.公司 dev@localhost dev@build.local',
      '[email] [email] [email] [email]',
    ],
    ['release app@1.2.3 and web@2.0.0-beta.1 stay', 'release app@1.2.3 and web@2.0.0-beta.1 stay'],
    ['person@example.xn--p1ai', '[email]'],
    ['person@example.xn--p1ai-', '[email]-'],
    ['person@example.भारत', '[email]'],
    ['person@example.com-', '[email]-'],
    ['person@example.com-note', '[email]-note'],
    ['person@example.com-retry.2', '[email]-retry.2'],
    ['person@example.com123', '[email]123'],
    ['release app@1.2.3-rc1 stays', 'release app@1.2.3-rc1 stays'],
    ['person@1.2.3-beta.example.com', '[email]'],
    ['person@1.2.3-beta.example.com123', '[email]123'],
    ['person@v1.2.3-prod.example.com', '[email]'],
    ['bob@example.com-secret@evil.com', '[email]-[email]'],
    ['alice%40example.com@host', '[email]@host'],
    ['ops%40alerts%40123', '[email]%40123'],
    ['user@host@example.com', 'user@[email]'],
    ['a@b@c@example.com', 'a@b@[email]'],
    ['{"session_id":"abc-opaque"}', '{"session_id":"[secret]"}'],
    ['Cookie: a=1; session=abc-opaque; theme=dark', '[secret]'],
    ['set-cookie: sid=abc-opaque; Path=/; HttpOnly', '[secret]'],
    ['Authorization: Token abc-opaque-value', 'Authorization: [secret]'],
    ['Proxy-Authorization: Digest username=x response=abc', 'Proxy-Authorization: [secret]'],
  ])('redacts %s', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  it('leaves ordinary text, times, and code paths intact', () => {
    const text = 'status=500 at 12:30:45 in std::vector for user-1 (sk-short)';
    expect(redactSensitive(text)).toBe(text);
  });

  it.each([
    '',
    'plain ascii text 123',
    'café résumé naïve',
    '汉字漢字',
    '😀 emoji 🎉',
    'a😀é漢z',
    '\u{10ffff}',
    '\ud83d\ude00',
    '\ud800',
    '\udc00',
    '\ud800x',
    'x\udc00y',
    '\ud800\ud800',
    '\udc00\udc00',
    'nul\0byte',
    '\u0000\u007f\u0080\u07ff\u0800\uffff',
  ])('utf8ByteLength matches TextEncoder for %j', text => {
    expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).byteLength);
  });

  it('redacts combined fixed-prefix secrets in one pass shape', () => {
    expect(redactSensitive(`sk-${'a'.repeat(20)} ghp_${'b'.repeat(24)}`)).toBe('[secret] [secret]');
    expect(redactSensitive(`postgres${'ql://user:pass@db.internal/app'}`)).toBe('[secret]');
  });

  it('redacts UTS PAT and bot-key prefixes', () => {
    const pat = `${PAT_PREFIX}${'A'.repeat(43)}Bcdefg`;
    const bot = `${BOT_KEY_PREFIX}${'A'.repeat(43)}Bcdefg`;
    expect(redactSensitive(`leaked ${pat} and ${bot}`)).toBe('leaked [secret] and [secret]');
    expect(redactSensitiveDeep({ note: pat })).toEqual({ note: '[secret]' });
  });

  it.each([
    [`${INTERNAL_READ_PROXY_TOKEN_PREFIX.toUpperCase()}axiom_${'A'.repeat(43)}`, '[secret]'],
    [
      `${contractPrefixes.irp.slice(0, 3).toUpperCase()}${contractPrefixes.irp.slice(3)}Axiom_partial`,
      '[secret]',
    ],
    [`${PAT_PREFIX.toUpperCase()}${'a'.repeat(43)}Abcdef`, '[secret]'],
    [
      `${contractPrefixes.pat.slice(0, 3).toUpperCase()}${contractPrefixes.pat.slice(3)}Partial`,
      '[secret]',
    ],
    [`${BOT_KEY_PREFIX.toUpperCase()}${'a'.repeat(43)}Abcdef`, '[secret]'],
    [
      `${contractPrefixes.bot.slice(0, 3).toUpperCase()}${contractPrefixes.bot.slice(3)}Partial`,
      '[secret]',
    ],
    ['XAAT-0123abcd-4567-89ef', '[secret]'],
    ['XaPt-0123abcd-4567-89ef', '[secret]'],
    ['SNTRYS_eyJpYXQiOjE3MDB9_abc=', '[secret]'],
    ['snTryU_0123456789abcdef', '[secret]'],
    ['PHx_0123456789abcdef', '[secret]'],
  ])('redacts upper-cased and mixed-case credential %s', (input, expected) => {
    expect(redactSensitive(input)).toBe(expected);
  });

  it('keeps case-insensitive guards stateless across repeated redaction calls', () => {
    const upper = `${INTERNAL_READ_PROXY_TOKEN_PREFIX.toUpperCase()}axiom_${'A'.repeat(43)}`;
    const mixed = 'XaPt-0123abcd-4567-89ef';
    expect(redactSensitive(`${upper} ${mixed}`)).toBe('[secret] [secret]');
    expect(redactSensitive(`${upper} ${mixed}`)).toBe('[secret] [secret]');
    expect(redactSensitiveDeep({ note: upper, nested: { pat: 'SNTRYS_abc' } })).toEqual({
      note: '[secret]',
      nested: { pat: '[secret]' },
    });
    expect(redactLiteralPreview(`SELECT ${upper}`)).toBe('SELECT [secret]');
  });

  it('derives credential prefixes from the shared contract packages', () => {
    expect(INTERNAL_READ_PROXY_TOKEN_PREFIX).toBe(contractPrefixes.irp);
    expect(PAT_PREFIX).toBe(contractPrefixes.pat);
    expect(BOT_KEY_PREFIX).toBe(contractPrefixes.bot);
    expect(redactSensitive(`${INTERNAL_READ_PROXY_TOKEN_PREFIX}axiom_partial`)).toBe('[secret]');
    expect(redactSensitive(`${PAT_PREFIX}partial`)).toBe('[secret]');
    expect(redactSensitive(`${BOT_KEY_PREFIX}partial`)).toBe('[secret]');
    expect(redactSensitive('kilo_irp_axiom_partial')).toBe('kilo_irp_axiom_partial');
    expect(redactSensitive('kilo_pat_partial')).toBe('kilo_pat_partial');
    expect(redactSensitive('kilo_bot_partial')).toBe('kilo_bot_partial');
  });

  it('consumes provider key and URL redaction patterns from shared contract sources', () => {
    expect(redactSensitive(['sk', '-zz!'].join(''))).toBe('[secret]');
    expect(redactSensitive(['ghp', '_zz!'].join(''))).toBe('[secret]');
    expect(redactSensitive(['github', '_pat_zz!'].join(''))).toBe('[secret]');
    expect(redactSensitive(['zzpg', '://widget'].join(''))).toBe('[secret]');
    expect(redactSensitive(['zzdsn', '://probe/1'].join(''))).toContain('[secret]');
    expect(redactSensitive(['sk', '-short'].join(''))).toBe(['sk', '-short'].join(''));
    expect(redactSensitive(['x', 'sk', '-', 'a'.repeat(16)].join(''))).toBe('x[secret]');
    expect(redactSensitive(['x', 'ghp', '_', 'a'.repeat(20)].join(''))).toBe('x[secret]');
    expect(redactSensitive(['x', 'github', '_pat_', 'a'.repeat(20)].join(''))).toBe('x[secret]');
  });

  it('scrubs quoted, escaped, and bare JSON credential fields inside serialized strings', () => {
    expect(redactSensitive('{"note":"x","token":"hunter2-secret","n":1}')).toBe(
      '{"note":"x","token":"[secret]","n":1}'
    );
    expect(redactSensitive('\\"password\\":\\"hunter2\\"')).toBe('\\"password\\":\\"[secret]\\"');
    expect(redactSensitive('token: hunter2-secret next')).toBe('token:[secret]');
    expect(redactSensitive('token: hunter2-secret, next')).toBe('token:[secret], next');
    expect(redactSensitive('token: hunter2-secret\nnext')).toBe('token:[secret]\nnext');
    expect(redactSensitive('token: [secret]tail-value')).toBe('token:[secret]');
    expect(redactSensitive('token: [secret]+tail-value')).toBe('token:[secret]');
    expect(redactSensitive('token: [secret]/tail-value')).toBe('token:[secret]');
    expect(redactSensitiveDeep({ note: '{"api_key":"hunter2"}' })).toEqual({
      note: '{"api_key":"[secret]"}',
    });
    expect(redactSensitiveDeep({ auth_token: { nested: 'hunter2' } })).toEqual({
      auth_token: '[secret]',
    });
  });

  it('preserves placeholders and auth schemes while redacting bracketed values', () => {
    expect(redactSensitive('token: [secret]')).toBe('token: [secret]');
    expect(redactSensitive('token: [secret], next')).toBe('token: [secret], next');
    expect(redactSensitive('token: [secret]; next')).toBe('token: [secret]; next');
    expect(redactSensitive('{token:[secret]}')).toBe('{token:[secret]}');
    expect(redactSensitive('password=[secret]')).toBe('password=[secret]');
    expect(redactSensitive('password=[secret], next=ok')).toBe('password=[secret], next=ok');
    expect(redactSensitive('tokens: ["a", "b"]')).toBe('tokens:[secret]');
    expect(redactSensitive('tokens: [["a", "b"]]')).toBe('tokens:[secret]');
    expect(redactSensitive('token: [prefix]mid]secret-tail')).toBe('token:[secret]');
    expect(redactSensitive('token: [part1]]part2')).toBe('token:[secret]');
    expect(redactSensitive('token: [abc def')).toBe('token:[secret]');
    expect(redactSensitive('Authorization:   Bearer abc')).toBe('Authorization:   Bearer [secret]');
  });

  it('preserves standalone placeholders and redacts tails glued after closing brackets', () => {
    for (const intact of [
      'token: [secret]',
      'token: [secret], next',
      'token: [secret]; next',
      '{token:[secret]}',
      '[[token: [secret]]]',
    ]) {
      expect(redactSensitive(intact), intact).toBe(intact);
    }
    const syntheticKey = ['s', 'k', '-'].join('') + 'a'.repeat(20);
    for (const raw of [
      'token: [secret]]tail',
      'token: [secret]]]tail',
      'token: [secret]+tail',
      '"token":[secret]]]tail',
      '"token":[secret]+tail',
      'api_key=[secret]]]tail',
      'Authorization: Bearer [secret]]tail',
      `token: ${syntheticKey}]]]tail`,
      `token: ${']'.repeat(5000)}tail`,
    ]) {
      const scrubbed = redactSensitive(raw);
      expect(scrubbed, raw).not.toContain('tail');
      expect(scrubbed, raw).not.toContain('aaa');
    }
    expect(redactSensitive('token: [secret]]]tail, next=ok')).toBe('token:[secret], next=ok');
    expect(redactSensitive(' {"token":[secret]]]tail,"next":"ok"}')).toBe(
      ' {"token":"[secret]","next":"ok"}'
    );
  });

  it('unifies raw field redaction with SENSITIVE_FIELD_KEY_RE across JSON primitives, containers, and multi-word scalars', () => {
    expect(
      redactSensitive(
        '{"passphrase":"correct horse","encryption_key":["k1","k2"],"credentials":{"a":"x","b":[1,2]},"session_id":123456,"password":true,"dsn":null,"pat":"my-pat","token_count":42,"authorization_mode":"oauth","path":"/v1"}'
      )
    ).toBe(
      '{"passphrase":"[secret]","encryption_key":"[secret]","credentials":"[secret]","session_id":"[secret]","password":"[secret]","dsn":"[secret]","pat":"[secret]","token_count":42,"authorization_mode":"oauth","path":"/v1"}'
    );
    expect(
      redactSensitive(
        '{\\"credentials\\":{\\"a\\":\\"x\\\\\\"y\\",\\"b\\":[1,2]},\\"session_id\\":987654,\\"passphrase\\":\\"one two\\",\\"hmac_key\\":false,\\"ok\\":true}'
      )
    ).toBe(
      '{\\"credentials\\":\\"[secret]\\",\\"session_id\\":\\"[secret]\\",\\"passphrase\\":\\"[secret]\\",\\"hmac_key\\":\\"[secret]\\",\\"ok\\":true}'
    );
    expect(redactSensitive('{"note":"\\"session_id\\":99","ok":1}')).toBe(
      '{"note":"\\"session_id\\":\\"[secret]\\"","ok":1}'
    );
    expect(redactSensitive("{'passphrase': 'my secret phrase', 'ok': 1}")).toBe(
      "{'passphrase':'[secret]', 'ok': 1}"
    );
    expect(redactSensitive('password: correct horse battery staple')).toBe('password:[secret]');
    expect(redactSensitive('passphrase: alpha beta gamma, status: ok')).toBe(
      'passphrase:[secret], status: ok'
    );
    expect(redactSensitive('auth_header: part1 part2; ok=1')).toBe('auth_header:[secret]; ok=1');
    expect(redactSensitive('token: [secret] leaked-suffix')).toBe('token:[secret]');
    expect(redactSensitive('Authorization: Bearer tok1 tok2, next')).toBe(
      'Authorization: Bearer [secret], next'
    );
    expect(redactSensitive('Authorization: Basic dXNlcjpwYXNz extra')).toBe(
      'Authorization: Basic [secret]'
    );
    expect(redactSensitive('token_count: 42, prompt_tokens: 100, path: /api/v1')).toBe(
      'token_count: 42, prompt_tokens: 100, path: /api/v1'
    );
  });

  it('redacts key=value credentials preceded by comma, colon, and closing delimiters', () => {
    expect(redactSensitive('status=401,password=hunter2')).toBe('status=401,password=[secret]');
    expect(redactSensitive('err:token=hunter2')).toBe('err:token=[secret]');
    expect(redactSensitive('{a=1}api_key=hunter2')).toBe('{a=1}api_key=[secret]');
    expect(redactSensitive('[info]password=hunter2')).toBe('[info]password=[secret]');
    expect(redactSensitive('(warn)secret=hunter2')).toBe('(warn)secret=[secret]');
    expect(redactSensitive('status=401,password=hunter2;token=abc')).toBe(
      'status=401,password=[secret];token=[secret]'
    );
    expect(redactSensitive('{"error":"msg,password=hunter2"}')).toBe(
      '{"error":"msg,password=[secret]"}'
    );
    expect(redactSensitive('https://example.com/?a=1,password=hunter2&b=2')).toBe(
      'https://example.com/?a=1,password=[secret]&b=2'
    );
  });

  it('does not let a bare key ending an innocent string desynchronize subsequent credential fields', () => {
    const cases = [
      ['{"error":"invalid token:","password":"hunter2"}', 'hunter2'],
      ['{"error":"missing api_key=","token":"my-secret-token"}', 'my-secret-token'],
      ['{"note":"{\\"msg\\":\\"bad token:\\",\\"password\\":\\"hunter2\\"}"}', 'hunter2'],
      ['note="bad token:" password="hunter2"', 'hunter2'],
      ['note="missing api_key=" password="hunter2"', 'hunter2'],
    ] as const;
    for (const [raw, secret] of cases) {
      const scrubbed = redactSensitive(raw);
      expect(scrubbed, `${raw} leaked ${secret}`).not.toContain(secret);
    }
    expect(redactSensitive('{"error":"invalid token:","password":"hunter2"}')).toBe(
      '{"error":"invalid token:","password":"[secret]"}'
    );
    expect(redactSensitive('{"error":"missing api_key=","token":"my-secret-token"}')).toBe(
      '{"error":"missing api_key=","token":"[secret]"}'
    );
    expect(
      redactSensitive('{"note":"{\\"msg\\":\\"bad token:\\",\\"password\\":\\"hunter2\\"}"}')
    ).toBe('{"note":"{\\"msg\\":\\"bad token:\\",\\"password\\":\\"[secret]\\"}"}');
    expect(redactSensitive('note="bad token:" password="hunter2"')).toBe(
      'note="bad token:" password=[secret]'
    );
    expect(redactSensitive('note="bad token:" password=";s3cr3t!"')).toBe(
      'note="bad token:" password=[secret]'
    );
    expect(redactSensitive('password=";s3cr3t!"')).toBe('password=[secret]');
    expect(redactSensitive('password: ",s3cr3t"')).toBe('password:[secret]');
    expect(redactSensitive('api_key=")live-key"')).toBe('api_key=[secret]');
    expect(redactSensitive('secret: "\nmy-secret"')).toBe('secret:[secret]');
    expect(redactSensitive('secret: "\nmy-secret" password: ";s3cr3t!"')).toBe(
      'secret:[secret] password:[secret]'
    );
    for (const [raw, secret] of [
      ['msg="token: foo", note="bad token:" password="hunter2"', 'hunter2'],
      ["msg='token: foo', note='bad token:' password='hunter2'", 'hunter2'],
      ['msg="bad api_key=foo", note="missing api_key=" password="hunter2"', 'hunter2'],
      ['{"error":"invalid \\"token\\":","password":"hunter2"}', 'hunter2'],
      ['{"error":"invalid \'token\':","password":"hunter2"}', 'hunter2'],
      ['{"error":"invalid \\\\\\"token\\\\\\":","password":"hunter2"}', 'hunter2'],
      ['{"note":"{\\"error\\":\\"invalid \'token\':\\",\\"password\\":\\"hunter2\\"}"}', 'hunter2'],
      ['{\\"error\\":\\"bad password=\\\\\\"hunter2\\\\\\"\\"}', 'hunter2'],
      ['{"error":"password=\\"hunter2\\""}', 'hunter2'],
      ['passphrase=correct horse battery staple', 'staple'],
      ['credential=alpha beta; ok=1', 'beta'],
      ['session_id=part1 part2, ok=1', 'part2'],
      ["Can't auth: password: ';s3cr3t!'", 's3cr3t'],
      ["Can't sign in: password=';s3cr3t!'", 's3cr3t'],
      ['token: \\"a,b\\"', 'a,b'],
      ['Authorization: "Bearer abc,def"', 'abc,def'],
      ['Authorization: Bearer "abc,def"', 'abc,def'],
      ['Authorization: Bearer\nmy-secret-token', 'my-secret-token'],
      ['\\\\\\"password\\\\\\":\\\\\\"hunter2\\\\\\"', 'hunter2'],
      ["\\'password\\':\\'hunter2\\'", 'hunter2'],
      ['password:\nvalue', 'value'],
      ['password\n: value', 'value'],
      ["users' password: ';s3cr3t!'", 's3cr3t'],
      ["users' password=';s3cr3t!'", 's3cr3t'],
      ['He said "unterminated password: " hunter2"', 'hunter2'],
      ['He said "unterminated password: " hunter2', 'hunter2'],
      ['He said "unterminated password: " a=b', 'a=b'],
      ['He said: "unterminated password: " a=b', 'a=b'],
      ['msg="unterminated password: " a=b', 'a=b'],
      ['msg="unterminated password: " a=b\n', 'a=b'],
      [`msg="unterminated password: " a=b ${'x'.repeat(260)}`, 'a=b'],
      ['y=\\\\" password: " a=b', 'a=b'],
      ['He said "unterminated password: " hunter2 token=" user="alice"', 'hunter2'],
      ['He said "unterminated password: " aGVsbG8jwt=" user="alice"', 'aGVsbG8jwt'],
      ['msg="unterminated password: " aGVsbG8=" user="alice"', 'aGVsbG8='],
      ['He said: "unterminated password: " aGVsbG8=" user="alice"', 'aGVsbG8='],
      ['msg="unterminated password: " aGVsbG8="\n', 'aGVsbG8='],
      ['msg="unterminated password=" aGVsbG8=" user="alice"', 'aGVsbG8='],
      [
        `He said "unterminated password: " aGVsbG8=" user="alice" padding=${'x'.repeat(5000)}`,
        'aGVsbG8=',
      ],
      ['He said "unterminated password: " aGVsbG8=', 'aGVsbG8='],
      ['He said "unterminated password: " aGVsbG8="', 'aGVsbG8='],
      ['He said "unterminated password: " aGVsbG8=" user="alice"', 'aGVsbG8='],
      ['He said "unterminated password: " aGVsbG8=" user="a \' b"', 'aGVsbG8='],
      ["He said 'unterminated password: ' aGVsbG8=' users'", 'aGVsbG8='],
      ['He said "unterminated password: " aGVsbG8="\nlevel=info msg="ok"', 'aGVsbG8='],
      ['He said "unterminated password: " aGVsbG8="\nlevel=info msg="oops', 'aGVsbG8='],
      ['He said "unterminated password: ";s3cr3t!"', 's3cr3t'],
      ['He said "unterminated password: ";s3cr3t!', 's3cr3t'],
      ['He said "unterminated password=";s3cr3t!"', 's3cr3t'],
      ['note="bad token:" password="aGVsbG8="', 'aGVsbG8='],
      ['note="bad token:" password="aGVsbG8=" user="alice"', 'aGVsbG8='],
      ['note="bad token:" password="abc\\\\"', 'abc\\\\'],
      ['note="bad token:" password="hunter2" dir="C:\\\\"', 'hunter2'],
      ["note='bad token:' password='hunter2' msg=\"don't\"", 'hunter2'],
      ["note='bad token:' password='hunter2' info=can't", 'hunter2'],
      [`note='can't token:' status=ok ${'a'.repeat(260)} password='hunter2'`, 'hunter2'],
      ["note='bad token:' password='my-pass'", 'my-pass'],
      ["note='bad token:' password='hunter2' status='success'", 'hunter2'],
      ['note="bad token:" password="hunter2" status=\'success\' note2="\'"', 'hunter2'],
      ["note='bad token:' password='hunter2' err=\"got \\\"'\\\" \"", 'hunter2'],
      ['note="bad token:" password="hunter2" err=\'got \\\'"\\\' \'', 'hunter2'],
      [`note="bad token:" password="hunter2" body="${'a'.repeat(5000)}"`, 'hunter2'],
      [`note="bad token:" password="${'z'.repeat(4200)}"`, 'z'.repeat(4200)],
      [`note="bad token:" password="${'z'.repeat(4096)}\nbar"`, 'z'.repeat(4096)],
      [`note="bad token:" password="\n${'z'.repeat(4095)}\nbar"`, 'z'.repeat(4095)],
      ['note="bad token:" password="foo\nbar"\nHe said "unterminated', 'foo\nbar'],
      ['note="bad token:" password="foo\nbar" msg="line1\nline2"', 'foo\nbar'],
      ['note="bad token:" password="foo\nbar"', 'foo\nbar'],
      ['note="bad token:" password=" foo\nbar"', 'foo\nbar'],
      ['note="bad token:" password="\nbar"', '\nbar'],
      [`note="bad token:" password="${'z'.repeat(280)}"`, 'z'.repeat(280)],
      [`note="bad token:" password=" ${'z'.repeat(280)}"`, 'z'.repeat(280)],
      ['level=warn msg="invalid token:" status=401\nlevel=info password="hunter2"', 'hunter2'],
      ['msg: "invalid token:" status=401\npassword="hunter2"', 'hunter2'],
      ['msg: "invalid token:", status: 401\npassword: "hunter2"', 'hunter2'],
      ['msg: "invalid token:", status: 401, password: "hunter2"', 'hunter2'],
      ['{note="bad token:" status=401} password="hunter2"', 'hunter2'],
      ['He said "unterminated password: " aGVsbG8== password="hunter2"', 'aGVsbG8=='],
      ['note="bad token:" signature="hunter2"', 'hunter2'],
      ['note="bad token:" code="hunter2"', 'hunter2'],
      ['note="bad token:" key="hunter2"', 'hunter2'],
      ['note="bad token:" session_id="hunter2"', 'hunter2'],
      ['note="bad token:" database_url="hunter2"', 'hunter2'],
      ['note="bad token:" dsnUrl="hunter2"', 'hunter2'],
      ['note="bad token:" dsnURL="hunter2"', 'hunter2'],
      ['note="bad token:" dsn2="hunter2"', 'hunter2'],
      ['note="bad token:" dsn2fa="hunter2"', 'hunter2'],
      ['note="bad token:" sentryDSN2="hunter2"', 'hunter2'],
      ['note="bad token:" jwtID="hunter2"', 'hunter2'],
      ['note="bad token:" sentryDSN="hunter2"', 'hunter2'],
      ['note="bad token:" userJWT="hunter2"', 'hunter2'],
      ['note="bad token:" path=/api/users/{id} password="hunter2"', 'hunter2'],
      ['note="bad token:" err=Error(401) password="hunter2"', 'hunter2'],
      ['note="bad token:" tags=[prod] password="hunter2"', 'hunter2'],
      ['note="bad token:" meta={a=1} password="hunter2"', 'hunter2'],
      [`[{note="bad token:"}] , [${'0,'.repeat(140)}0], password="hunter2"`, 'hunter2'],
      ['[{note="bad token:"}, {password="hunter2"}]', 'hunter2'],
      ['[{note="bad token:"}] , status=401\npassword="hunter2"', 'hunter2'],
      ['msg="bad token:" status=401\n{password="hunter2"}', 'hunter2'],
      [
        `level=warn msg="invalid token:" status=401\n${'x'.repeat(4200)}\nlevel=info password="hunter2"`,
        'hunter2',
      ],
      [`note="bad token:" status=401 ${'x'.repeat(4200)} password="hunter2"`, 'hunter2'],
      ["msg='unterminated password: ' a=b\ninfo=can't password='hunter2'", 'a=b'],
      ['"invalid token:" password="hunter2"', 'hunter2'],
      ["msg='pass', note='bad token:' password='hunter2'", 'hunter2'],
    ] as const) {
      expect(redactSensitive(raw), `${raw} leaked ${secret}`).not.toContain(secret);
    }
    expect(redactSensitive('note="bad token:" userSession="hunter2"')).toBe(
      'note="bad token:" userSession="hunter2"'
    );
    expect(redactSensitive(`msg="bad token:" ${'a=1'.repeat(80)} ! k="x"`)).toContain('[secret]');
    expect(redactSensitive(`msg="bad token:" ${'a='.repeat(60)} ! token="x"`)).toContain(
      '[secret]'
    );
    expect(redactSensitive('password:\nvalue')).toBe('password:[secret]');
    expect(redactSensitive('password\n: value')).toBe('password:[secret]');
    expect(redactSensitive("users' password: ';s3cr3t!'")).toBe("users' password:[secret]");
    expect(redactSensitive('He said "unterminated password: " hunter2"')).toBe(
      'He said "unterminated password:[secret]'
    );
    expect(redactSensitive('{"error":"invalid \\"token\\":","password":"hunter2"}')).toBe(
      '{"error":"invalid \\"token\\":","password":"[secret]"}'
    );
    expect(redactSensitive('{"error":"invalid \'token\':","password":"hunter2"}')).toBe(
      '{"error":"invalid \'token\':","password":"[secret]"}'
    );
    expect(redactSensitive('passphrase=correct horse battery staple')).toBe('passphrase=[secret]');
    expect(redactSensitive('credential=alpha beta; ok=1')).toBe('credential=[secret]; ok=1');
    expect(redactSensitive('Authorization: Bearer\nmy-secret-token')).toBe(
      'Authorization: Bearer [secret]'
    );
    expect(redactSensitive('\\\\\\"password\\\\\\":\\\\\\"hunter2\\\\\\"')).toBe(
      '\\\\\\"password\\\\\\":\\\\\\"[secret]\\\\\\"'
    );
    expect(redactSensitive("\\'password\\':\\'hunter2\\'")).toBe("\\'password\\':\\'[secret]\\'");
    expect(redactSensitive("foo='\\'token\\':hunter2' next=1")).toBe(
      "foo='\\'token\\':\\'[secret]\\'' next=1"
    );
    expect(redactSensitive("foo='\\'token\\':a\\'b' next=1")).toBe(
      "foo='\\'token\\':\\'[secret]\\'' next=1"
    );
    expect(redactSensitive("\\'token\\':{a:\\'}\\'}")).toBe("\\'token\\':\\'[secret]\\'");
  });

  it('redacts IPs embedded against word characters and terminal-compressed IPv6', () => {
    expect(redactSensitive('x10.0.0.1y')).toBe('x[ip]y');
    expect(redactSensitive('addr 2001:db8:1:2:3:4:5:: end')).toBe('addr [ip] end');
    expect(redactSensitive('addr 1:2:3:4:5:6:7:: end')).toBe('addr [ip] end');
    expect(redactSensitive('time 12:30:45 stays')).toBe('time 12:30:45 stays');
  });

  it('redacts quoted and punctuation-led email local parts', () => {
    expect(redactSensitive('"user name"@example.com')).toBe('[email]');
    expect(redactSensitive('"user@inner"@example.com')).toBe('[email]');
    expect(redactSensitive('!#$user@example.com')).toBe('[email]');
  });

  it('bounds unquoted email local-part scanning to 64 characters', () => {
    expect(redactSensitive(`${'a'.repeat(64)}@example.com`)).toBe('[email]');
    expect(redactSensitive(`${'a'.repeat(65)}@example.com`)).toBe('a[email]');
    expect(redactSensitive(`${'a'.repeat(200)}@example.com`)).toBe(`${'a'.repeat(136)}[email]`);
  });

  it('keeps Unicode and surrogate-aware email local-part scanning', () => {
    expect(redactSensitive('汉字@example.com')).toBe('[email]');
    expect(redactSensitive('a\u0301@example.com')).toBe('[email]');
    expect(redactSensitive('😀x@example.com')).toBe('😀[email]');
  });

  it('scans ASCII email local parts without per-character slices or Unicode regex tests', () => {
    const localCharSource = /^[\p{L}\p{N}\p{M}._%+\-!#$%&'*+/?^_`{|}~]$/u.source;
    const input = '!#$user@example.com';
    let localCharTests = 0;
    let singleCharSlices = 0;
    const originalTest = RegExp.prototype.test;
    const originalSlice = String.prototype.slice;
    const testSpy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (
      this: RegExp,
      value: string
    ) {
      if (this.source === localCharSource) localCharTests += 1;
      return Reflect.apply(originalTest, this, [value]) as boolean;
    } as typeof RegExp.prototype.test);
    const sliceSpy = vi.spyOn(String.prototype, 'slice').mockImplementation(function (
      this: string,
      start?: number,
      end?: number
    ) {
      if (this === input && end !== undefined && end - (start ?? 0) === 1) singleCharSlices += 1;
      return Reflect.apply(originalSlice, this, [start, end]) as string;
    } as typeof String.prototype.slice);
    let result: string;
    try {
      result = redactSensitive(input);
    } finally {
      testSpy.mockRestore();
      sliceSpy.mockRestore();
    }
    expect(result).toBe('[email]');
    expect(localCharTests).toBe(0);
    expect(singleCharSlices).toBe(0);
  });

  it('runs one credential prefilter pass for innocent distinct strings', () => {
    const inputs = [
      'ordinary response value',
      'another harmless payload text',
      'status ready alpha',
    ];
    let regexTests = 0;
    const originalTest = RegExp.prototype.test;
    const testSpy = vi.spyOn(RegExp.prototype, 'test').mockImplementation(function (
      this: RegExp,
      value: string
    ) {
      regexTests += 1;
      return Reflect.apply(originalTest, this, [value]) as boolean;
    } as typeof RegExp.prototype.test);
    let results: string[];
    try {
      results = inputs.map(text => redactSensitive(text));
    } finally {
      testSpy.mockRestore();
    }
    expect(results).toEqual(inputs);
    expect(regexTests).toBe(inputs.length);
  });

  it('keeps colon-only redaction tiers active when the credential prefilter misses', () => {
    expect(redactSensitive('token: hunter2, plain')).toBe('token:[secret], plain');
    expect(redactSensitive('{"token":"hunter2"}')).toBe('{"token":"[secret]"}');
    expect(redactSensitive('from 2001:db8::1 ok')).toBe('from [ip] ok');
    expect(redactSensitive('time 12:30:45 stays')).toBe('time 12:30:45 stays');
  });

  it('stays linear on adversarial JWT-like and hyphen-run inputs and redacts long JWT payloads', () => {
    const adversarialInputs = (scale: number) => [
      'eyJ'.repeat(25_000 * scale),
      `eyJ${'.a'.repeat(25_000 * scale)}`,
      `user@${'-'.repeat(25_000 * scale)}x`,
      'a@example.com-'.repeat(5_000 * scale),
      'a%40b '.repeat(5_000 * scale),
    ];
    const measureOnce = (inputs: string[]) => {
      const started = performance.now();
      for (const input of inputs) redactSensitive(input);
      return performance.now() - started;
    };
    const small = adversarialInputs(1);
    const large = adversarialInputs(8);
    // Timing on a shared CI runner is noisy. Samples of both sizes alternate, so a busy moment
    // slows both, and the minimum of many samples drops the slow ones.
    measureOnce(small);
    measureOnce(large);
    let baseline = Number.POSITIVE_INFINITY;
    let scaled = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      baseline = Math.min(baseline, measureOnce(small));
      scaled = Math.min(scaled, measureOnce(large));
    }
    // Linear work grows 8x for an 8x input; quadratic backtracking grows ~64x.
    // The bound sits between the two, with a small constant for timer resolution.
    expect(scaled).toBeLessThan(baseline * 24 + 25);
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

  it('redacts numeric and boolean values under sensitive keys in deep redaction', () => {
    expect(redactSensitiveDeep({ session_id: 123456, token_count: 42, password: true })).toEqual({
      session_id: '[secret]',
      token_count: 42,
      password: '[secret]',
    });
  });

  it('stays linear on crafted bare-key, quoted-email, and APL-comment shaped runs', () => {
    const started = performance.now();
    redactSensitive(`${'a-'.repeat(40_000)}: value token: x`);
    redactSensitive(`"${'\\\\"'.repeat(20_000)}"@example.com `);
    redactEmailAddresses(`"${'x\\"'.repeat(20_000)}"@example.com`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('stays linear on repeated secret-key, whitespace, and unclosed-bracket inputs', () => {
    const started = performance.now();
    redactSensitive(`"${'token'.repeat(10_000)}":1`);
    redactSensitive(`\\"${'token'.repeat(10_000)}\\":1`);
    redactSensitive(`${'token'.repeat(10_000)} x:y`);
    redactSensitive(`token:${' '.repeat(50_000)}Bearer x`);
    redactSensitive(`Authorization:${' '.repeat(50_000)}Bearer x`);
    redactSensitive('token: ['.repeat(10_000));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('keeps a __proto__ key as an own property without changing the prototype', () => {
    const result = redactSensitiveDeep(JSON.parse('{"__proto__": {"note": "from 10.0.0.1"}}'));
    if (typeof result !== 'object' || result === null) throw new Error('expected an object');
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual({
      note: 'from [ip]',
    });
  });

  it('assigns ordinary and colliding keys without Object.defineProperty', () => {
    const out: Record<string, unknown> = {};
    const suffix = new Map<string, number>();
    const defineProperty = vi.spyOn(Object, 'defineProperty');
    try {
      assignRedactedProperty(out, 'constructor', 1, suffix);
      assignRedactedProperty(out, 'toString', 2, suffix);
      assignRedactedProperty(out, 'hasOwnProperty', 3, suffix);
      assignRedactedProperty(out, '[email]', 4, suffix);
      assignRedactedProperty(out, '[email]', 5, suffix);
      expect(defineProperty).not.toHaveBeenCalled();
    } finally {
      defineProperty.mockRestore();
    }
    expect(out).toEqual({
      constructor: 1,
      toString: 2,
      hasOwnProperty: 3,
      '[email]': 4,
      '[email]#2': 5,
    });
    for (const key of Object.keys(out)) {
      expect(Object.getOwnPropertyDescriptor(out, key)).toEqual({
        value: out[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  });

  it('uses Object.defineProperty for __proto__ to keep it an own property', () => {
    const out: Record<string, unknown> = {};
    const defineProperty = vi.spyOn(Object, 'defineProperty');
    try {
      assignRedactedProperty(out, '__proto__', { note: 'value' }, new Map());
      expect(defineProperty).toHaveBeenCalledOnce();
    } finally {
      defineProperty.mockRestore();
    }
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')).toEqual({
      value: { note: 'value' },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });

  it('preserves colliding redacted keys in linear time without overwriting', () => {
    expect(redactSensitiveDeep({ '[email]#2': 0, 'a@example.com': 1, 'b@example.com': 2 })).toEqual(
      {
        '[email]#2': 0,
        '[email]': 1,
        '[email]#3': 2,
      }
    );
    const makeColliding = (count: number) => {
      const many: Record<string, number> = {};
      for (let i = 0; i < count; i += 1) many[`user${i}@example.com`] = i;
      return many;
    };
    const measureOnce = (count: number) => {
      const input = makeColliding(count);
      const started = performance.now();
      redactSensitiveDeep(input);
      return performance.now() - started;
    };
    // Timing on a shared CI runner is noisy: three samples of each size, taken one size after
    // the other, let one busy moment slow only the large input and fail the comparison.
    // Samples of both sizes alternate, so a busy moment slows both, and the minimum of many
    // samples drops the slow ones.
    measureOnce(1000);
    measureOnce(8000);
    let baseline = Number.POSITIVE_INFINITY;
    let scaled = Number.POSITIVE_INFINITY;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      baseline = Math.min(baseline, measureOnce(1000));
      scaled = Math.min(scaled, measureOnce(8000));
    }
    // Linear work grows 8x for an 8x input; quadratic collision resolution grows ~64x.
    // The bound sits between the two, with a small constant for timer resolution.
    expect(scaled).toBeLessThan(baseline * 24 + 25);
    const redacted = redactSensitiveDeep(makeColliding(4000));
    if (typeof redacted !== 'object' || redacted === null) throw new Error('expected an object');
    expect(Object.keys(redacted)).toHaveLength(4000);
    expect(redacted).toMatchObject({ '[email]': 0, '[email]#4000': 3999 });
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

/**
 * Runs a secret-bundle read that is expected to fail, advancing virtual time through the STS
 * client's retry backoff and first-load window instead of waiting out ~15s of real timers.
 */
async function settleSecretBundleFailure<T>(start: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    let settled = false;
    let failed = false;
    let value: T | undefined;
    let failure: unknown;
    start().then(
      result => {
        value = result;
        settled = true;
      },
      error => {
        failure = error;
        failed = true;
        settled = true;
      }
    );
    for (let elapsed = 0; !settled && elapsed < 120_000; elapsed += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    if (!settled) throw new Error('secret bundle read did not settle under fake timers');
    if (failed) throw failure;
    return value as T;
  } finally {
    vi.useRealTimers();
  }
}

function bundleWith(secret: string | null): BundleResult {
  return {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets: secret === null ? {} : { IRP_AXIOM_QUERY_TOKEN: { value: secret, version: 1 } },
    missing: secret === null ? ['IRP_AXIOM_QUERY_TOKEN'] : [],
  };
}

describe('readRequiredProxySecret', () => {
  it('returns the value, not_configured, and unavailable for present, missing, and failing bundles', async () => {
    const withBundle = (getBundle: () => Promise<BundleResult>): Env => ({
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: {
        mintTokens: vi.fn(async () => {
          throw new Error('no mint expected');
        }),
        getBundle,
      },
    });
    expect(
      await readRequiredProxySecret(
        withBundle(async () => bundleWith('axiom-secret')),
        'IRP_AXIOM_QUERY_TOKEN'
      )
    ).toEqual({ ok: true, value: 'axiom-secret' });
    expect(
      await readRequiredProxySecret(
        withBundle(async () => bundleWith(null)),
        'IRP_AXIOM_QUERY_TOKEN'
      )
    ).toEqual({ ok: false, refusal: { status: 'not_configured' } });
    expect(
      await settleSecretBundleFailure(() =>
        readRequiredProxySecret(
          withBundle(async () => {
            throw new Error('bundle transport down');
          }),
          'IRP_AXIOM_QUERY_TOKEN'
        )
      )
    ).toEqual({ ok: false, refusal: UPSTREAM_UNAVAILABLE });
  });
});

describe('secret-bundle read failure logs', () => {
  const withBundle = (getBundle: () => Promise<BundleResult>): Env => ({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      mintTokens: vi.fn(async () => {
        throw new Error('no mint expected');
      }),
      getBundle,
    },
  });

  const captureErrors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

  it('logs one structured record when readRequiredProxySecret fails, without the raw error message', async () => {
    const errorSpy = captureErrors();
    try {
      const result = await settleSecretBundleFailure(() =>
        readRequiredProxySecret(
          withBundle(async () => {
            throw new Error('bundle transport down for axiom-secret-value');
          }),
          'IRP_AXIOM_QUERY_TOKEN'
        )
      );
      expect(result).toEqual({ ok: false, refusal: UPSTREAM_UNAVAILABLE });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(errorSpy.mock.calls[0]?.[0]));
      expect(logged).toEqual({
        event: 'irp.secret_bundle.read_failed',
        secrets: ['IRP_AXIOM_QUERY_TOKEN'],
        error: 'SecretUnavailableError',
        reason: 'unavailable',
        code: 'upstream_unavailable',
        retryable: true,
      });
      expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('axiom-secret-value');
      expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('bundle transport down');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs bounded SecretUnavailableError attribution for readRequiredProxySecrets', async () => {
    const errorSpy = captureErrors();
    try {
      const result = await settleSecretBundleFailure(() =>
        readRequiredProxySecrets(
          withBundle(async () => {
            throw new StsTransportError('timeout', 'bundle transport timed out', {
              retryAfterSeconds: 7,
            });
          }),
          ['IRP_AXIOM_QUERY_TOKEN', 'IRP_SENTRY_READ_TOKEN']
        )
      );
      expect(result).toEqual([
        { ok: false, refusal: UPSTREAM_UNAVAILABLE },
        { ok: false, refusal: UPSTREAM_UNAVAILABLE },
      ]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
        event: 'irp.secret_bundle.read_failed',
        secrets: ['IRP_AXIOM_QUERY_TOKEN', 'IRP_SENTRY_READ_TOKEN'],
        error: 'SecretUnavailableError',
        reason: 'unavailable',
        code: 'timeout',
        retryable: true,
        retryAfterSeconds: 7,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('does not log for present or not_configured outcomes', async () => {
    const errorSpy = captureErrors();
    try {
      await readRequiredProxySecret(
        withBundle(async () => bundleWith('axiom-secret')),
        'IRP_AXIOM_QUERY_TOKEN'
      );
      await readRequiredProxySecret(
        withBundle(async () => bundleWith(null)),
        'IRP_AXIOM_QUERY_TOKEN'
      );
      await readRequiredProxySecrets(
        withBundle(async () => bundleWith('axiom-secret')),
        ['IRP_AXIOM_QUERY_TOKEN']
      );
      expect(
        await readRequiredProxySecrets({ ...env, STS: undefined }, ['IRP_AXIOM_QUERY_TOKEN'])
      ).toEqual([{ ok: false, refusal: { status: 'not_configured' } }]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('fetchWebEligibility', () => {
  const config: ProxyConfig = {
    environment: 'development',
    doJurisdiction: 'eu',
    stsIssuer: 'https://sts.test',
    webOrigin: 'https://web.test',
    r2GrantsV2Enabled: false,
  };
  const waitUntil = (_promise: Promise<unknown>): void => undefined;

  it('caches the STS token across reads through readStsToken', async () => {
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'eligibility-token',
        jti: 'jti-eligibility',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const testEnv: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: {
        mintTokens,
        getBundle: vi.fn(async () => {
          throw new Error('no bundle expected');
        }),
      },
    };
    const webFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'eligible', permissionGeneration: 1 })
    );
    expect(await fetchWebEligibility(testEnv, config, 'subject-1', waitUntil, webFetch)).toEqual({
      ok: true,
      response: { status: 'eligible', permissionGeneration: 1 },
    });
    expect(await fetchWebEligibility(testEnv, config, 'subject-1', waitUntil, webFetch)).toEqual({
      ok: true,
      response: { status: 'eligible', permissionGeneration: 1 },
    });
    expect(mintTokens).toHaveBeenCalledTimes(1);
    expect(webFetch).toHaveBeenCalledTimes(2);
    const [, init] = webFetch.mock.calls[0] ?? [];
    expect(init?.headers).toMatchObject({ authorization: 'Bearer eligibility-token' });
  });

  it('forwards validated W3C trace context on the eligibility POST and drops malformed values', async () => {
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'eligibility-token',
        jti: 'jti-eligibility',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const testEnv: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: {
        mintTokens,
        getBundle: vi.fn(async () => {
          throw new Error('no bundle expected');
        }),
      },
    };
    const webFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'eligible', permissionGeneration: 1 })
    );
    const traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const tracestate = 'vendor=value';
    const expectedBase = {
      authorization: 'Bearer eligibility-token',
      'content-type': 'application/json',
    };
    const captureHeaders = async (inbound?: Record<string, string>) => {
      const result = await runWithTraceContext(parseTraceContext(new Headers(inbound)), () =>
        fetchWebEligibility(testEnv, config, 'subject-1', waitUntil, webFetch)
      );
      expect(result).toEqual({
        ok: true,
        response: { status: 'eligible', permissionGeneration: 1 },
      });
      const [, init] = webFetch.mock.calls.at(-1) ?? [];
      return init?.headers;
    };

    expect(await captureHeaders({ traceparent, tracestate })).toEqual({
      traceparent,
      tracestate,
      ...expectedBase,
    });
    expect(await captureHeaders({ traceparent })).toEqual({
      traceparent,
      ...expectedBase,
    });
    expect(await captureHeaders({ traceparent: 'not-valid', tracestate })).toEqual(expectedBase);
    expect(await captureHeaders({ traceparent, tracestate: 'bad\u00e9value' })).toEqual({
      traceparent,
      ...expectedBase,
    });
    expect(await captureHeaders({ traceparent, tracestate: 'a'.repeat(513) })).toEqual({
      traceparent,
      ...expectedBase,
    });
    expect(await captureHeaders()).toEqual(expectedBase);
    expect(mintTokens).toHaveBeenCalledTimes(1);
  });

  it('fails closed with retryAfterSeconds 30 when the STS binding or signal is missing', async () => {
    const webFetch = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'eligible', permissionGeneration: 1 })
    );
    expect(
      await fetchWebEligibility(
        { ...env, STS: undefined },
        config,
        'subject-1',
        waitUntil,
        webFetch
      )
    ).toEqual({ ok: false, retryAfterSeconds: 30 });
    const mintTokens = vi.fn(async () => {
      throw new Error('aborted signal must not mint');
    });
    expect(
      await fetchWebEligibility(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ...env,
          STS: { mintTokens, getBundle: vi.fn(async () => bundleWith(null)) },
        },
        config,
        'subject-1',
        waitUntil,
        webFetch,
        AbortSignal.abort()
      )
    ).toEqual({ ok: false, retryAfterSeconds: 30 });
    expect(mintTokens).not.toHaveBeenCalled();
    expect(webFetch).not.toHaveBeenCalled();
  });

  it('cancels an unread non-OK response body without a native timeout signal', async () => {
    const mintTokens = vi.fn(async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'eligibility-token',
        jti: 'jti-eligibility',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    }));
    const testEnv: Env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      ...env,
      STS: {
        mintTokens,
        getBundle: vi.fn(async () => {
          throw new Error('no bundle expected');
        }),
      },
    };
    const cancel = vi.fn();
    const unavailable = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('unavailable'));
        },
        cancel,
      }),
      { status: 503 }
    );
    const webFetch = vi.fn<typeof fetch>(async () => unavailable);
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      expect(await fetchWebEligibility(testEnv, config, 'subject-1', waitUntil, webFetch)).toEqual({
        ok: false,
        retryAfterSeconds: 10,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(timeout).not.toHaveBeenCalledWith(5_000);
    } finally {
      timeout.mockRestore();
    }
  });

  it('redacts Bearer and Basic credentials separated by non-ASCII or form-feed whitespace', () => {
    expect(redactSensitive('Bearer\u00a0secretToken123')).toBe('Bearer [secret]');
    expect(redactSensitive('Bearer\fsecretToken123')).toBe('Bearer [secret]');
    expect(redactSensitive('Basic\vYWxpY2U6c2VjcmV0')).toBe('Basic [secret]');
    expect(redactSensitive('Basic\u3000YWxpY2U6c2VjcmV0')).toBe('Basic [secret]');
  });
});

describe('fetchBoundedUpstream', () => {
  const baseOptions = {
    url: 'https://example.invalid/upstream',
    init: {},
    maxBytes: 1024,
  };
  const options = () => ({ ...baseOptions, deadlineMs: Date.now() + 5_000 });

  it('classifies a fetch rejection after abort as timeout', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new TypeError('aborted');
    });
    await expect(
      fetchBoundedUpstream({ ...options(), fetchImpl, signal: controller.signal })
    ).resolves.toEqual({ ok: false, error: { status: 'timeout' } });
  });

  it('classifies a bounded read failure after abort as timeout', async () => {
    const controller = new AbortController();
    controller.abort();
    const broken = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.error(new Error('stream broken'));
      },
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(broken));
    await expect(
      fetchBoundedUpstream({ ...options(), fetchImpl, signal: controller.signal })
    ).resolves.toEqual({ ok: false, error: { status: 'timeout' } });
  });

  it('propagates valid W3C trace context on bounded upstream fetches', async () => {
    const traceparent = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`;
    const tracestate = 'vendor=value';
    const capture = async (inbound?: Record<string, string>, init: RequestInit = {}) => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response('{"ok":true}', { status: 200 })
      );
      const context = parseTraceContext(new Headers(inbound));
      const signal = new AbortController().signal;
      const result = await runWithTraceContext(context, () =>
        fetchBoundedJson({ ...options(), init, fetchImpl, signal }, value => value as unknown)
      );
      expect(result).toEqual({ ok: true, data: { ok: true } });
      const [, outboundInit] = fetchImpl.mock.calls.at(-1) ?? [];
      return { outboundInit, fetchImpl };
    };

    expect((await capture({ traceparent, tracestate })).outboundInit?.headers).toEqual(
      new Headers({ traceparent, tracestate })
    );
    expect((await capture({ traceparent })).outboundInit?.headers).toEqual(
      new Headers({ traceparent })
    );
    expect(
      (await capture({ traceparent: 'not-valid', tracestate })).outboundInit?.headers
    ).toBeUndefined();
    expect(
      (await capture({ traceparent, tracestate: 'bad\u00e9value' })).outboundInit?.headers
    ).toEqual(new Headers({ traceparent }));
    expect(
      (await capture({ traceparent, tracestate: 'a'.repeat(513) })).outboundInit?.headers
    ).toEqual(new Headers({ traceparent }));
    expect((await capture()).outboundInit?.headers).toBeUndefined();

    const signedHeaders = new Headers({ authorization: 'signed', 'x-custom': 'kept' });
    const { outboundInit, fetchImpl } = await capture(
      { traceparent, tracestate },
      { headers: signedHeaders, method: 'POST' }
    );
    expect(outboundInit).toMatchObject({ redirect: 'manual', method: 'POST' });
    expect(outboundInit?.headers).toEqual(
      new Headers({
        authorization: 'signed',
        'x-custom': 'kept',
        traceparent,
        tracestate,
      })
    );
    expect(signedHeaders.has('traceparent')).toBe(false);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it('isolates trace context across concurrent scopes', async () => {
    const first = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
    const second = `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`;
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
      const headers = new Headers(init?.headers);
      return new Response(headers.get('traceparent') ?? '', { status: 200 });
    });
    const run = (outbound: string) =>
      runWithTraceContext(parseTraceContext(new Headers({ traceparent: outbound })), async () => {
        await Promise.resolve();
        const result = await fetchBoundedUpstream({
          ...options(),
          fetchImpl,
          signal: new AbortController().signal,
        });
        return result.ok ? new TextDecoder().decode(result.bytes) : undefined;
      });
    const [a, b] = await Promise.all([run(first), run(second)]);
    expect(a).toBe(first);
    expect(b).toBe(second);
  });

  it('maps non-2xx responses with the fallback retry-after header', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response('limited', {
          status: 429,
          headers: { 'x-querylimit-retry-after': '42' },
        })
    );
    await expect(
      fetchBoundedUpstream({
        ...options(),
        fetchImpl,
        signal: new AbortController().signal,
        retryAfterFallbackHeader: 'x-querylimit-retry-after',
      })
    ).resolves.toEqual({
      ok: false,
      error: { status: 'unavailable', retryAfterSeconds: 42 },
    });
  });

  it('parses JSON and reports contract mismatches as unavailable', async () => {
    const encode = (body: string) =>
      vi.fn<typeof fetch>(async () => new Response(body, { status: 200 }));
    await expect(
      fetchBoundedJson(
        { ...options(), fetchImpl: encode('{"ok":true}'), signal: new AbortController().signal },
        value => (typeof value === 'object' && value !== null ? value : null)
      )
    ).resolves.toEqual({ ok: true, data: { ok: true } });
    await expect(
      fetchBoundedJson(
        { ...options(), fetchImpl: encode('not-json'), signal: new AbortController().signal },
        value => value as { ok: boolean }
      )
    ).resolves.toEqual({ ok: false, error: UPSTREAM_UNAVAILABLE });
    await expect(
      fetchBoundedJson(
        { ...options(), fetchImpl: encode('{"ok":true}'), signal: new AbortController().signal },
        () => null
      )
    ).resolves.toEqual({ ok: false, error: UPSTREAM_UNAVAILABLE });
  });

  it('applies a memoized redactor to deep redaction with identical collision handling', () => {
    expect(
      redactSensitiveDeep(
        { 'a@example.com': ['a@example.com'], token: { nested: 'Bearer abc' } },
        0,
        createMemoizedRedactor()
      )
    ).toEqual({
      '[email]': ['[email]'],
      token: '[secret]',
    });
  });
});
