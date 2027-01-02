import {
  INTERNAL_READ_PROXY_PATHS as PATHS,
  InternalReadProxyPylonResultSchema,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  type BundleResult,
} from '@kilocode/sts-contracts';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi, type Mock } from 'vitest';
import type { AuthDeps } from '../../src/auth';
import { readConfig, type Env } from '../../src/env';
import { handleRequest } from '../../src/index';
import { htmlToText, projectPylonHtml, scrubPylonText } from '../../src/pylon/project';
import { queryAuditEvents } from './audit-events';
import { fakeAuthDeps } from './fake-auth';
import { createStsVerifier } from './workload-harness';

const CONFIG = readConfig(env);
const PYLON_TOKEN_NAME = 'IRP_PYLON_READ_TOKEN';
const UPSTREAM_PYLON_TOKEN = ['pylon', 'synthetic', 'only'].join('-');
const STS_BEARER = 'sts-kwf-scanner-jwt';
const SEARCH_BODY = {
  startTime: '2026-11-17T20:00:00.000Z',
  endTime: '2026-12-17T20:00:00.000Z',
};
const ISSUE_UUID = '1e0b3c9a-1111-4222-8333-444455556666';
const FAKE_KEY = ['synthetic', 'key', 'value', '0123456789'].join('');
const PEM_LABEL = ['PRIVATE', 'KEY'].join(' ');
const FAKE_PEM = `-----BEGIN ${PEM_LABEL}-----\nMIIsyntheticOnly\n-----END ${PEM_LABEL}-----`;
// Synthetic credentials are assembled at run time so secret scanners never see a literal.
const part = (...parts: string[]) => parts.join('');
const FAKE_POSTGRES_URL = part('postgres', '://', 'u', ':', 'p', '@db.example.com/x');
const FAKE_PROVIDER_KEYS = {
  google: part('AI', 'za', 'Sy', 'A'.repeat(33)),
  groq: part('gs', 'k_', 'a'.repeat(24)),
  xai: part('xa', 'i-', 'b'.repeat(24)),
  huggingFace: part('h', 'f_', 'c'.repeat(24)),
  awsAccess: part('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  awsSession: part('AS', 'IA', 'QRSTUVWXYZ234567'),
  stripeSecret: part('sk', '_live_', 'd'.repeat(24)),
  stripeRestricted: part('rk', '_test_', 'e'.repeat(24)),
  slack: part('xo', 'xb-', '1234567890-abcdefghij'),
  gitlab: part('gl', 'pat-', 'f'.repeat(20)),
  githubOauth: part('gh', 'o_', 'g'.repeat(36)),
  githubUser: part('gh', 'u_', 'h'.repeat(36)),
  githubServer: part('gh', 's_', 'i'.repeat(36)),
  githubRefresh: part('gh', 'r_', 'j'.repeat(36)),
  awsAbia: part('AB', 'IA', 'ABCDEFGHIJKLMNOP'),
  awsAida: part('AI', 'DA', 'QRSTUVWXYZ234567'),
  slackCookie: part('xo', 'xc-', '1234567890-abcdefghij'),
  googleOAuth: part('ya', '29.', 'k'.repeat(30)),
  googleAuth: part('A', 'Q.', 'l'.repeat(30)),
  githubFinePat: part('github', '_pat_', 'm'.repeat(30)),
  openai: part('s', 'k-', 'n'.repeat(24)),
  stripeWebhook: part('wh', 'sec_', 'o'.repeat(24)),
  npm: part('np', 'm_', 'p'.repeat(36)),
  sentryUser: part('snt', 'ryu_', 'a'.repeat(64)),
  jwt: part(
    'ey',
    'J',
    'hbGciOiJIUzI1NiJ9',
    '.',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    '.',
    'q'.repeat(32)
  ),
} as const;

let currentJti = crypto.randomUUID();

async function setup(
  fetchUpstream: typeof fetch,
  options: { verifier?: AuthDeps['verifier']; withSecret?: boolean } = {}
) {
  currentJti = crypto.randomUUID();
  const bundle: BundleResult = {
    status: 'ok',
    workload: 'internal-read-proxy',
    environment: 'development',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: new Date().toISOString(),
    secrets:
      options.withSecret === false
        ? {}
        : { [PYLON_TOKEN_NAME]: { value: UPSTREAM_PYLON_TOKEN, version: 1 } },
    missing: options.withSecret === false ? [PYLON_TOKEN_NAME] : [],
  };
  const testEnv: Env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    ...env,
    STS: {
      getBundle: vi.fn(async () => bundle),
      async mintTokens() {
        throw new Error('unexpected STS mint');
      },
    },
  };
  const verifier =
    options.verifier ??
    createStsVerifier({
      workload: 'kwf-scanner',
      tokenScope: STS_INTERNAL_READ_PROXY_PYLON_READ.scope,
      jti: () => currentJti,
    });
  const authDeps = fakeAuthDeps({ verifier });
  return {
    verifier,
    jti: currentJti,
    async post(path: string, body: unknown) {
      const ctx = createExecutionContext();
      const response = await handleRequest(
        new Request(`https://read-proxy.test${path}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${STS_BEARER}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
        testEnv,
        ctx,
        { authDeps: () => authDeps, fetch: fetchUpstream }
      );
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
    },
  };
}

function upstreamUrl(fetchUpstream: Mock<typeof fetch>, call = 0): URL {
  const input = fetchUpstream.mock.calls[call]?.[0];
  return new URL(
    input instanceof URL ? input.href : typeof input === 'string' ? input : (input?.url ?? '')
  );
}

function rawIssue(overrides: Record<string, unknown> = {}) {
  return {
    id: ISSUE_UUID,
    number: 4321,
    created_at: '2026-12-10T10:00:00Z',
    updated_at: '2026-12-11T10:00:00Z',
    latest_message_time: '2026-12-11T09:00:00Z',
    state: 'waiting_on_you',
    source: 'email',
    type: 'conversation',
    title: 'Top-up <b>failed</b>',
    body_html: '<p>My card was charged but credits are missing.</p><p>Please help!</p>',
    tags: ['billing', 'kilo-pass'],
    custom_fields: {
      question_type: { slug: 'question_type', value: 'billing' },
      priority: { slug: 'priority', value: 'high' },
      account_email: { slug: 'account_email', value: 'jane@customer.example.com' },
      internal_notes: { slug: 'internal_notes', value: 'VIP do not churn' },
    },
    number_of_touches: 3,
    requester: { id: 'r1', email: 'jane@customer.example.com', name: 'Jane Doe' },
    assignee: { id: 'a1', email: 'agent@kilo.ai' },
    account: { id: 'acc1', name: 'Customer Corp' },
    workspace_email: 'workspace@customer.example.com',
    email_info: { from_email: 'jane@customer.example.com' },
    link: 'https://app.usepylon.com/issues?issueNumber=4321',
    file_urls: ['https://assets.usepylon.com/file.png'],
    team: { id: 't1', name: 'Support' },
    customer_portal_title: 'Jane Doe at Customer Corp',
    ...overrides,
  };
}

function rawMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg_1',
    timestamp: '2026-12-11T09:00:00Z',
    is_private: false,
    message_html: '<div>Hello,<br>it broke</div>',
    author: { name: 'Jane Doe', avatar_url: 'https://x', contact: { id: 'c1', email: 'j@x.io' } },
    file_urls: [],
    email_info: { from_email: 'jane@customer.example.com', to_emails: ['support@kilo.ai'] },
    thread_id: 'thread-1',
    ...overrides,
  };
}

/** Counts RegExp-replacement work deterministically for structural hot-path assertions. */
function measureRegexReplaceWork<T>(run: () => T): { result: T; calls: number; chars: number } {
  const original = RegExp.prototype[Symbol.replace] as (
    this: RegExp,
    input: string,
    replacement: unknown
  ) => string;
  let calls = 0;
  let chars = 0;
  const patched = function (this: RegExp, input: string, replacement: unknown): string {
    calls += 1;
    chars += input.length;
    return original.call(this, input, replacement);
  };
  Reflect.set(RegExp.prototype, Symbol.replace, patched);
  try {
    return { result: run(), calls, chars };
  } finally {
    Reflect.set(RegExp.prototype, Symbol.replace, original);
  }
}

describe('Pylon HTML-to-text projection', () => {
  it('turns block tags into newlines, drops scripts and styles, decodes entities', () => {
    expect(
      htmlToText(
        '<style>p{color:red}</style><p>Hello&nbsp;&amp; welcome</p><div>a&lt;b&gt;c</div><ul><li>one</li><li>two</li></ul>line<br/>break<script>alert(1)</script> &quot;q&quot; &#39;s&#39; &#x41;&#66;'
      )
    ).toBe('Hello & welcome\na<b>c\none\ntwo\n\nline\nbreak "q" \'s\' AB');
    expect(htmlToText('Top-up <b>failed</b>, <i>again</i>')).toBe('Top-up failed, again');
    expect(htmlToText('<SCRIPT type="x">steal()</SCRIPT >kept')).toBe('kept');
    expect(htmlToText('unclosed <script>everything after is dropped')).toBe('unclosed');
    expect(htmlToText('a < b and no close')).toBe('a < b and no close');
    expect(htmlToText('  many \n\n\n\n spaces\t\there  ')).toBe('many\n\nspaces here');
    expect(htmlToText('&#0;&#27;[31m&#xD800;')).toBe('[31m');
  });

  it('keeps indices aligned after length-expanding Unicode before a script block', () => {
    expect(htmlToText('\u0130\u0130\u0130<script>steal()</script>kept')).toBe(
      '\u0130\u0130\u0130 kept'
    );
    expect(htmlToText('\u0130<STYLE>x{}</STYLE><p>kept</p>')).toBe('\u0130 kept');
  });

  it('skips quoted `>` in attributes and drops comments', () => {
    expect(htmlToText('<div title="a > Secret">hello</div>')).toBe('hello');
    expect(htmlToText('<div title = "a > b">ok</div>')).toBe('ok');
    expect(htmlToText("<span data-x='1 > 2'>ok</span>")).toBe('ok');
    expect(htmlToText('<!-- a > b Secret -->visible')).toBe('visible');
    expect(htmlToText('shown <!-- unclosed Secret')).toBe('shown');
    expect(htmlToText('<b>bold</b> < 3')).toBe('bold < 3');
  });

  it('keeps bare quotes in tags literal and closes declarations at the first `>`', () => {
    expect(htmlToText("<img alt=Jane's>hello")).toBe('hello');
    expect(htmlToText('<img alt=1"2>hello')).toBe('hello');
    expect(htmlToText("<span 'data-x=1>hello")).toBe('hello');
    expect(htmlToText('<a data-x="1" "title=2>hello')).toBe('hello');
    expect(htmlToText('<!DOCTYPE html "a>kept')).toBe('kept');
    expect(htmlToText('<!DOCTYPE html "a>b>kept')).toBe('b>kept');
    expect(htmlToText('<![CDATA["unterminated>kept')).toBe('kept');
    expect(htmlToText('<?php "unterminated>kept')).toBe('kept');
    expect(htmlToText('</3 "unterminated>kept')).toBe('kept');
  });

  it('fails closed on unclosed tags and unclosed quoted attribute values', () => {
    expect(htmlToText('before <span class=x')).toBe('before');
    expect(htmlToText('before <img alt=Jane')).toBe('before');
    expect(htmlToText('before <span title="Secret > still open')).toBe('before');
    expect(htmlToText("before <span title='Secret > still open")).toBe('before');
  });

  it('strips tags with bare quotes and scrubs PII once the tag closes', () => {
    expect(projectPylonHtml("<span title=Jane's>jane@customer.example.com</span>", 3_000)).toBe(
      '[email]'
    );
    expect(projectPylonHtml('<b data-x=1"2>card 4111111111111111</b>', 3_000)).toBe('card [card]');
    expect(projectPylonHtml('before <span title="Secret >jane@customer.example.com', 3_000)).toBe(
      'before'
    );
  });

  it('separates table cells so labels never glue to card numbers or IBANs', () => {
    expect(projectPylonHtml('<td>Card</td><td>4242424242424242</td>', 3_000)).toBe('Card [card]');
    expect(projectPylonHtml('<td>IBAN</td><td>DE89370400440532013000</td>', 3_000)).toBe(
      'IBAN [iban]'
    );
  });

  it.each([
    ['zero-width space entity', 'john&#8203;@corp.com'],
    ['word joiner', 'john\u2060@corp.com'],
    ['soft hyphen', 'jo\u00adhn@corp.com'],
    ['HTML5 named entities', 'john&commat;corp&period;com'],
    ['numeric entity without semicolon', 'john&#64corp.com'],
    ['soft hyphen entity', 'jane&shy;@corp.com'],
    ['mixed-case zero-width entity', 'jane&ZeroWidthSpace;@corp.com'],
    ['left-to-right mark', 'jane\u200e@corp.com'],
  ])('scrubs an email hidden by %s', (_label, html) => {
    const text = projectPylonHtml(html, 3_000);
    expect(text).toBe('[email]');
  });

  it('keeps boundary tokens complete before truncating to the projection cap', () => {
    const max = 300;
    // Leave room for the scrubbed placeholder so redaction is actually observable in the prefix.
    const prefix = 'z'.repeat(max - 60);
    const tokens: { value: string; forbidden: string; placeholder?: string }[] = [
      { value: 'jane.doe@customer.example.com', forbidden: 'jane.doe' },
      { value: '4242 4242 4242 4242', forbidden: '4242' },
      { value: 'DE89 3704 0044 0532 0130 00', forbidden: 'DE89' },
      {
        value: `api_key=${'a'.repeat(10)}.${'b'.repeat(10)}.${'c'.repeat(10)}`,
        forbidden: 'a'.repeat(10),
        placeholder: '[redacted-header]=[secret]',
      },
    ];
    for (const token of tokens) {
      const out = projectPylonHtml(`${prefix} ${token.value} ${'tail '.repeat(400)}`, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).not.toContain(token.forbidden);
      if (token.placeholder !== undefined) {
        expect(out).toContain(token.placeholder);
      }
    }
  });

  it('skips heavy leading style, comment, and format-character prefixes without truncating visible text', () => {
    const visible = 'Visible support reply stays intact';
    const html = [
      '<style>' + 'body{color:red}'.repeat(5_000) + '</style>',
      '<!--' + 'hidden '.repeat(4_000) + '-->',
      '&#8203;'.repeat(2_000),
      '\u2060'.repeat(2_000),
      `<p>${visible}</p>`,
      '<p>' + 'tail '.repeat(12_000) + '</p>',
    ].join('');
    expect(projectPylonHtml(html, visible.length)).toBe(visible);
    expect(projectPylonHtml(`<SCRIPT>alert(1)</SCRIPT>${visible}`, 100)).toBe(visible);
  });

  it('fills the projection after large redacted prefixes shrink below the cap', () => {
    const secret = `api_key=${'A'.repeat(5_000)}`;
    const visible = Array.from({ length: 120 }, (_, index) => `visible${index}`).join(' ');
    const input = `${secret}\n${visible}`;
    const expected = scrubPylonText(input).slice(0, 300);
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const out = projectPylonHtml(input, 300, observed => {
      work = observed;
    });
    expect(out).toBe(expected);
    expect(out.length).toBe(300);
    expect(out).toContain('visible0');
    expect(out).not.toContain('A'.repeat(20));
    // `scrubbedChars` reports the scrubber input, not the shrunken scrubber output.
    expect(work?.scrubbedChars).toBe(input.length);
  });

  it('handles spaceless long inputs and zero or small projection caps', () => {
    expect(projectPylonHtml('a'.repeat(20_000), 4_000)).toBe('a'.repeat(4_000));
    expect(projectPylonHtml('hello world', 0)).toBe('');
    expect(projectPylonHtml('hello world', 1)).toBe('h');
    expect(projectPylonHtml('hello world', 5)).toBe('hello');
    expect(projectPylonHtml('<div> </div><!-- hidden -->', 100)).toBe('');
  });

  it('bounds structural conversion and scrubbing work to the projection cap', () => {
    const long = 'customer message with ordinary words and numbers 12345 '.repeat(2_000);
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const out = projectPylonHtml(long, 300, observed => {
      work = observed;
    });
    expect(out.length).toBe(300);
    expect(work).toBeDefined();
    expect(work?.scannedHtmlChars).toBeLessThan(300 + 2_048);
    expect(work?.scrubbedChars).toBeLessThan(300 + 2_048);
  });

  it('measures continuation in emitted characters and reuses progress when widening', () => {
    const max = 10;
    const hidden = 'hidden '.repeat(500);
    const tail = 'word '.repeat(2_000);
    const html = `${'a'.repeat(600)}<!--${hidden}-->${'b'.repeat(10)} ${tail}`;
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const out = projectPylonHtml(html, max, observed => {
      work = observed;
    });
    expect(out).toBe('a'.repeat(max));
    expect(work?.scrubbedChars).toBe(610);
    expect(work?.scannedHtmlChars).toBeLessThan(6_000);
  });

  it('does not rescan a hidden prefix when redaction shrinkage widens the budget', () => {
    const style = `<style>${'body{color:red}'.repeat(2_000)}</style>`;
    const secret = `api_key=${'A'.repeat(5_000)}`;
    const visible = Array.from({ length: 120 }, (_, index) => `visible${index}`).join(' ');
    const html = `${style}${secret}\n${visible}`;
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const out = projectPylonHtml(html, 300, observed => {
      work = observed;
    });
    expect(out.length).toBe(300);
    expect(out).toContain('visible0');
    expect(work?.scannedHtmlChars).toBeLessThanOrEqual(html.length);
  });

  it('removes astral format characters split by zero-output markup or empty entities', () => {
    for (const gap of ['<b></b>', '<!-- gap -->', '&shy;', '&#8203;']) {
      const html = `john\uDB40${gap}\uDC01@customer.example.com`;
      expect(htmlToText(html)).toBe('john@customer.example.com');
      expect(projectPylonHtml(html, 3_000)).toBe('[email]');
    }
    // A buffered high surrogate at a budget stop or EOF must not swallow the pending space.
    expect(htmlToText('hello \uDB40')).toBe('hello \uDB40');
  });

  it('retries raw-block stripping when a nested raw block breaks tag parsing', () => {
    const html = `<div title="<script>" a='</script>" >kept`;
    expect(htmlToText(html)).toBe('kept');
    expect(projectPylonHtml(html, 100)).toBe('kept');
  });

  it('strips nested raw-block fallback input without rescanning the tail', () => {
    const html = `<!--<script>x</script>-->${'<script>x</script>'.repeat(20_000)}kept`;
    expect(htmlToText(html)).toBe('kept');
  });

  it('never returns a severed or incomplete scrub token at the raw cap', () => {
    const max = 300;
    const hugeToken = `jane.doe${'a'.repeat(70_000)}@customer.example.com`;
    expect(projectPylonHtml(hugeToken, max)).toBe('');
    expect(projectPylonHtml(`visible note ${hugeToken}`, max)).toBe('visible note');

    const secretPrefix = `api_key=${'A'.repeat(64 * 1024 - 8 - 1 - 4)}`;
    const spacedCard = `${secretPrefix}\n${'4242 '.repeat(20)}`;
    const out = projectPylonHtml(spacedCard, max);
    expect(out).not.toContain('4242');
    expect(out).not.toContain('A'.repeat(20));
  });

  it('trims label-prefixed scrub tokens cut across the raw cap', () => {
    const max = 300;
    const cap = 64 * 1024;
    // A long URL redacts to `[pylon-url]` without swallowing the following space-delimited
    // tokens, so any kept scrub fragment would surface in the returned projection. Its long
    // uppercase path must also survive the boundary trim while labeled fragments are dropped.
    const prefix = 'https://usepylon.com/';
    const cases = [
      {
        labeled: 'card:424242424242',
        tail: '4242 '.repeat(20),
        forbidden: ['card:', '4242'],
      },
      {
        labeled: 'card:(424242424242)',
        tail: '4242 '.repeat(20),
        forbidden: ['card:', '4242'],
      },
      {
        labeled: 'IBAN:DE89',
        tail: '3704 0044 0532 0130 00 '.repeat(5),
        forbidden: ['IBAN:', 'DE89'],
      },
      {
        labeled: 'IBAN:DE893704ABCD',
        tail: '0044 0532 0130 00 '.repeat(5),
        forbidden: ['IBAN:', 'DE89', 'ABCD'],
      },
      {
        labeled: `IBAN:${'X'.repeat(31)}DE893704ABCD`,
        tail: '0044 0532 0130 00 '.repeat(5),
        forbidden: ['IBAN:', 'DE893704ABCD'],
      },
      {
        labeled: 'phone:+1415',
        tail: '555 0100 '.repeat(20),
        forbidden: ['phone:', '+1415'],
      },
    ];
    for (const item of cases) {
      // The raw cap lands inside the second spaced token after the labeled head, so the trim
      // loop removes that run and must also drop the labeled head instead of returning it.
      const prefixLength = cap - 8 - item.labeled.length;
      const input = `${prefix}${'A'.repeat(prefixLength - prefix.length)} ${item.labeled} ${item.tail}`;
      const out = projectPylonHtml(input, max);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).toBe('[pylon-url]');
      for (const fragment of item.forbidden) {
        expect(out).not.toContain(fragment);
      }
    }
  });

  it('drops an unlabeled numeric run at the raw cap without leaving a leading fragment', () => {
    const max = 300;
    const cap = 64 * 1024;
    const prefix = 'https://usepylon.com/';
    const payload = `424242424242 ${'4242 '.repeat(4)}${'5555 '.repeat(3)}5555`;
    const prefixLength = cap - payload.length;
    const input = `${prefix}${'A'.repeat(prefixLength - prefix.length)} ${payload} 9999`;
    const out = projectPylonHtml(input, max);
    expect(out).toBe('[pylon-url]');
  });

  it('keeps ordinary tokens before a labeled scrub head at the raw cap', () => {
    const max = 300;
    const cap = 64 * 1024;
    const prefix = 'https://usepylon.com/';
    const payload = 'MY ID IS card:4242 4242 5555 5555';
    const prefixLength = cap - payload.length;
    const input = `${prefix}${'A'.repeat(prefixLength - prefix.length)} ${payload} 9999`;
    const out = projectPylonHtml(input, max);
    expect(out).toBe('[pylon-url] MY ID IS');
  });

  it('keeps the opening of ordinary uppercase messages at the raw cap', () => {
    const out = projectPylonHtml('ERROR '.repeat(12_000), 300);
    expect(out).toBe('ERROR '.repeat(50));
    const shortGroups = projectPylonHtml('OK '.repeat(30_000), 300);
    expect(shortGroups.startsWith('OK OK OK')).toBe(true);
  });

  it('preserves normalization, entities, and astral format characters across markup', () => {
    expect(htmlToText('a\r\n\r\nb\r\n')).toBe('a\n\nb');
    expect(htmlToText('<p>one</p><p>two</p><!--x--><script>y</script>three')).toBe(
      'one\ntwo\nthree'
    );
    expect(htmlToText('x&nbsp;&amp;&#65;&#x42;&#8203;y')).toBe('x &ABy');
    for (const gap of ['<b></b>', '<!-- gap -->', '&shy;', '&#8203;']) {
      expect(htmlToText(`a\uDB40${gap}\uDC01b`)).toBe('ab');
    }
    expect(htmlToText('<b>word</b> &unknown; < 3')).toBe('word &unknown; < 3');
  });

  it('widens by observed redaction shrinkage without changing multiline secret projection', () => {
    const emails = 'jane.doe@customer.example.com '.repeat(30);
    const input = `${emails}\napi_key="line one\nsecret${'X'.repeat(40)}"\n${'tail '.repeat(800)}`;
    const expected = scrubPylonText(htmlToText(input)).slice(0, 300);
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const out = projectPylonHtml(input, 300, observed => {
      work = observed;
    });
    expect(out).toBe(expected);
    expect(out).not.toContain('X'.repeat(20));
    expect(work?.scrubbedChars).toBeLessThan(input.length);
  });

  it('skips wasted scrub passes while widening across a token-truncated prefix', () => {
    const input = 'a'.repeat(20_000);
    let work: { scannedHtmlChars: number; scrubbedChars: number } | undefined;
    const measured = measureRegexReplaceWork(() =>
      projectPylonHtml(input, 300, observed => {
        work = observed;
      })
    );
    expect(measured.result).toBe('a'.repeat(300));
    expect(work?.scrubbedChars).toBe(20_000);
    // Intermediate budget-doubling passes are token-truncated, so only the final scrub runs.
    expect(measured.calls).toBe(1);
    expect(measured.chars).toBe(20_000);
  });

  it('stays linear on adversarial tag and entity runs', () => {
    const started = Date.now();
    htmlToText('<'.repeat(200_000));
    htmlToText('<script'.repeat(30_000));
    htmlToText('&#'.repeat(100_000));
    htmlToText('<style>x</style>'.repeat(30_000));
    htmlToText(`${'\u0130'.repeat(10_000)}${'<script>x</script>'.repeat(20_000)}`);
    htmlToText(`<a ${"'".repeat(100_000)}`);
    htmlToText(`<a title=${'"'.repeat(100_000)}`);
    htmlToText(`<a b=${'x'.repeat(100_000)}`);
    scrubPylonText(`${'1-'.repeat(30_000)}${'usepylon.com '.repeat(5_000)}${'in_'.repeat(20_000)}`);
    scrubPylonText('eyJ_'.repeat(30_000));
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('Pylon PII and secret scrubber', () => {
  it.each([
    ['email', 'reach me at jane.doe@customer.example.com today', 'jane.doe@'],
    ['IPv4', 'my IP is 203.0.113.42', '203.0.113.42'],
    ['Stripe customer', 'customer cus_Nf0aBcD1234xyz', 'cus_Nf0aBcD1234xyz'],
    ['Stripe subscription', 'sub_1PqRsTuVwXyZ00', 'sub_1PqRsTuVwXyZ00'],
    ['Stripe payment intent', 'pi_3NabCDEfgh12345', 'pi_3NabCDEfgh12345'],
    ['Stripe invoice', 'in_1Abcdefgh2345678', 'in_1Abcdefgh2345678'],
    ['Stripe charge', 'ch_3Abcdefgh2345678', 'ch_3Abcdefgh2345678'],
    ['Stripe payment method', 'pm_1Abcdefgh2345678', 'pm_1Abcdefgh2345678'],
    ['Stripe setup intent', 'seti_1Abcdefgh234567', 'seti_1Abcdefgh234567'],
    ['Stripe checkout', 'cs_live_a1B2c3D4e5F6g7', 'cs_live_a1B2c3D4e5F6g7'],
    ['Stripe event', 'evt_1Abcdefgh2345678', 'evt_1Abcdefgh2345678'],
    ['Stripe account', 'acct_1Abcdefgh234567', 'acct_1Abcdefgh234567'],
    ['receipt number', 'receipt #2481-9930 attached', '2481-9930'],
    ['invoice reference', 'see invoice #INV-20391 please', 'INV-20391'],
    ['UUID', `org ${ISSUE_UUID} broken`, ISSUE_UUID],
    ['Kilo session', 'session ses_4fA9kd02LmQx failed', 'ses_4fA9kd02LmQx'],
    ['dollar amount', 'I was charged $49.99 twice', '49.99'],
    ['currency code amount', 'refund 120 USD please', '120 USD'],
    ['euro amount', 'paid €1,200.00', '1,200.00'],
    ['phone', 'call +1 415 555 0100 now', '555 0100'],
    ['dashed phone', 'call 415-555-0100', '415-555-0100'],
    ['international phone', 'whatsapp +381641234567', '+381641234567'],
    ['Pylon URL', 'see https://app.usepylon.com/issues/views?id=9 here', 'usepylon.com'],
    ['Pylon host', 'files on assets.usepylon.com/x.png', 'usepylon.com'],
    ['Kilo IRP token', `token kilo_irp_db_${'A'.repeat(43)}`, 'kilo_irp_db_'],
    ['OpenAI key', part('my key ', 'sk', '-', 'abcdefghijklmnopqrstuvwx'), 'abcdefghijklmnop'],
    ['GitHub PAT', part('gh', 'p_', 'a'.repeat(36)), 'aaaaaaaaaaaaaaaa'],
    ['Bearer header', 'Authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
    ['password pair', 'password: hunter2hunter2', 'hunter2hunter2'],
    ['api key pair', `api_key=${FAKE_KEY}`, FAKE_KEY],
    ['Postgres URL', FAKE_POSTGRES_URL, 'u:p@db'],
    [
      'Pylon URL after length-expanding Unicode',
      '\u0130\u0130 https://app.usepylon.com/x',
      'usepylon',
    ],
    ['contiguous card number', 'card 4111111111111111 declined', '4111111111111111'],
    ['spaced card number', 'card 4111 1111 1111 1111 declined', '4111 1111'],
    ['Amex card number', 'amex 3782 822463 10005 declined', '822463'],
    ['spaced IBAN', 'wire to GB82 WEST 1234 5698 7654 32 today', 'WEST 1234'],
    ['contiguous IBAN', 'wire to DE89370400440532013000 today', 'DE89370400440532013000'],
    ['PEM key', FAKE_PEM, 'MIIsyntheticOnly'],
  ])('redacts %s', (_label, input, leaked) => {
    expect(scrubPylonText(input)).not.toContain(leaked);
  });

  it('skips irrelevant regex passes while preserving every scrub pattern', () => {
    const plain = 'plain support reply with ordinary lowercase words and no digits';
    const measured = measureRegexReplaceWork(() => scrubPylonText(plain));
    expect(measured.result).toBe(plain);
    // Only the provider-key pass runs when no digit, currency marker, or keyword is present.
    expect(measured.calls).toBe(1);
    expect(measured.chars).toBe(plain.length);

    expect(scrubPylonText('invoice 12345')).toBe('invoice [invoice-id]');
    expect(scrubPylonText('charge 120 usd')).toBe('charge [amount]');
    expect(scrubPylonText('pay 5 dollars')).toBe('pay [amount]');
    expect(scrubPylonText('call 415-555-0100')).toBe('call [phone]');
    expect(scrubPylonText('wire DE89370400440532013000')).toBe('wire [iban]');
    expect(scrubPylonText('WEST ERROR')).toBe('WEST ERROR');
  });

  it('keeps ordinary support prose readable', () => {
    const text =
      'The in_progress task on v1.2.3 failed at 2026-12-17 10:30 after 3 retries; status 429.';
    expect(scrubPylonText(text)).toBe(text);
    // A long number that fails the Luhn check is not a card.
    expect(scrubPylonText('build ref 4111111111111112 ok')).toBe('build ref 4111111111111112 ok');
    expect(scrubPylonText('\u0130\u0130 card 4111111111111111 ok')).toBe(
      '\u0130\u0130 card [card] ok'
    );
  });

  it.each([
    ['4242424242424242 12/26 123', '[card] 12/26 123'],
    ['#1 4242424242424242', '#1 [card]'],
    ['Card4242424242424242', 'Card[card]'],
    ['4242 4242 4242 4242 12/26', '[card] 12/26'],
    ['1234 5676 4111 1111 1111 1111', '[card]'],
  ])('redacts only the card span inside adjacent digits: %s', (input, expected) => {
    expect(scrubPylonText(input)).toBe(expected);
  });
});

describe('Pylon read routes (kwf-scanner workload)', () => {
  it('searches issues with the exact upstream filter and projects only safe fields', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [rawIssue()],
        pagination: { cursor: 'eyJwYWdlIjoyfQ==', has_next_page: true },
        request_id: 'req-1',
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesSearch, {
      ...SEARCH_BODY,
      timeField: 'created_at',
      cursor: 'eyJwYWdlIjoxfQ==',
      limit: 50,
    });
    expect(res.status).toBe(200);
    expect(InternalReadProxyPylonResultSchema.safeParse(res.body).success).toBe(true);
    expect(res.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      nextCursor: 'eyJwYWdlIjoyfQ==',
      issues: [
        {
          id: ISSUE_UUID,
          number: 4321,
          createdAt: '2026-12-10T10:00:00Z',
          updatedAt: '2026-12-11T10:00:00Z',
          latestMessageTime: '2026-12-11T09:00:00Z',
          state: 'waiting_on_you',
          source: 'email',
          type: 'conversation',
          tags: ['billing', 'kilo-pass'],
          customFields: { question_type: 'billing', priority: 'high' },
          numberOfTouches: 3,
          title: 'Top-up failed',
          bodyText: 'My card was charged but credits are missing.\nPlease help!',
        },
      ],
    });
    for (const leaked of [
      'jane@',
      'Jane Doe',
      'Customer Corp',
      'usepylon.com',
      'VIP',
      'account_email',
      'Support',
    ]) {
      expect(res.text).not.toContain(leaked);
    }

    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const url = upstreamUrl(fetchUpstream);
    expect(url.href).toBe('https://api.usepylon.com/issues/search');
    const init = fetchUpstream.mock.calls[0]?.[1];
    expect(init?.method).toBe('POST');
    expect(init?.redirect).toBe('manual');
    expect(init?.headers).toMatchObject({
      Authorization: `Bearer ${UPSTREAM_PYLON_TOKEN}`,
      'User-Agent': 'kilo-internal-read-proxy/1.0',
      Accept: 'application/json',
    });
    expect(JSON.parse(typeof init?.body === 'string' ? init.body : '')).toEqual({
      filter: {
        operator: 'and',
        subfilters: [
          { field: 'created_at', operator: 'time_is_after', value: SEARCH_BODY.startTime },
          { field: 'created_at', operator: 'time_is_before', value: SEARCH_BODY.endTime },
        ],
      },
      limit: 50,
      cursor: 'eyJwYWdlIjoxfQ==',
    });

    expect(proxy.verifier.verify).toHaveBeenCalledWith(
      `Bearer ${STS_BEARER}`,
      { issuer: 'sts', scope: STS_INTERNAL_READ_PROXY_PYLON_READ.scope },
      expect.anything()
    );
    const events = await queryAuditEvents(env, CONFIG, 'pylon', proxy.jti);
    expect(events.map(e => e.type)).toEqual([
      'ai.kilo.internal_read_proxy.query.admitted',
      'ai.kilo.internal_read_proxy.query.executed',
    ]);
    for (const event of events) {
      expect(event.data.actor).toEqual({ kind: 'workload', id: 'kwf-scanner' });
      expect(event.data.attributes).toMatchObject({
        service: 'pylon',
        operation: 'issues.search',
        requestPreview: 'issues.search timeField=created_at limit=50 cursor=?',
        target: 'pylon',
      });
      expect(event.data.attributes.requestSha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(events[1]?.data.attributes.rowCount).toBe(1);
  });

  it('defaults to updated_at with limit 100, omits the cursor, and ends paging without has_next_page', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({ data: [], pagination: { cursor: 'next', has_next_page: false } })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesSearch, SEARCH_BODY);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'ok',
      durationMs: expect.any(Number),
      nextCursor: null,
      issues: [],
    });
    const rawBody = fetchUpstream.mock.calls[0]?.[1]?.body;
    const sent = JSON.parse(typeof rawBody === 'string' ? rawBody : '');
    expect(sent.limit).toBe(100);
    expect(sent.filter.subfilters[0].field).toBe('updated_at');
    expect('cursor' in sent).toBe(false);
  });

  it('caps the page at the requested limit, tags at 50, and text at the contract lengths', async () => {
    const issues = Array.from({ length: 5 }, (_, index) =>
      rawIssue({
        id: `issue-${index}`,
        number: index,
        title: 'T'.repeat(1_000),
        body_html: `<p>${'word '.repeat(5_000)}</p>`,
        tags: Array.from({ length: 80 }, (_unused, tag) => `tag-${tag}`),
      })
    );
    const fetchUpstream = vi.fn<typeof fetch>(async () => Response.json({ data: issues }));
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesSearch, { ...SEARCH_BODY, limit: 2 });
    expect(res.status).toBe(200);
    expect(res.body.issues).toHaveLength(2);
    expect(res.body.issues[0].tags).toHaveLength(50);
    expect(res.body.issues[0].title).toHaveLength(300);
    expect(res.body.issues[0].bodyText.length).toBeLessThanOrEqual(4_000);
    expect(InternalReadProxyPylonResultSchema.safeParse(res.body).success).toBe(true);
  });

  it('reads messages with author roles, private notes, attachments flags, and dropped identities', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [
          rawMessage(),
          rawMessage({
            id: 'msg_2',
            is_private: true,
            message_html:
              '<p>Refunded $20 to cus_Nf0aBcD1234xyz, ping jane@customer.example.com</p>',
            author: { name: 'Agent Smith', user: { id: 'u1', email: 'agent@kilo.ai' } },
            file_urls: ['https://assets.usepylon.com/a.png'],
          }),
          rawMessage({ id: 'msg_3', author: { name: 'SupportBot' } }),
          rawMessage({ id: 'msg_4', author: { name: 'Someone' } }),
          rawMessage({ id: 'msg_5', author: null }),
        ],
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesMessages, { issueId: ISSUE_UUID, limit: 10 });
    expect(res.status).toBe(200);
    expect(InternalReadProxyPylonResultSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.messages).toEqual([
      {
        id: 'msg_1',
        timestamp: '2026-12-11T09:00:00Z',
        isPrivate: false,
        authorRole: 'customer',
        hasAttachments: false,
        text: 'Hello,\nit broke',
      },
      {
        id: 'msg_2',
        timestamp: '2026-12-11T09:00:00Z',
        isPrivate: true,
        authorRole: 'agent',
        hasAttachments: true,
        text: 'Refunded [amount] to [stripe-id], ping [email]',
      },
      expect.objectContaining({ id: 'msg_3', authorRole: 'bot' }),
      expect.objectContaining({ id: 'msg_4', authorRole: 'unknown' }),
      expect.objectContaining({ id: 'msg_5', authorRole: 'unknown' }),
    ]);
    expect(res.body.nextCursor).toBeNull();
    for (const leaked of ['Jane Doe', 'Agent Smith', 'agent@kilo.ai', 'thread-1', 'usepylon.com']) {
      expect(res.text).not.toContain(leaked);
    }
    const url = upstreamUrl(fetchUpstream);
    expect(url.href).toBe(`https://api.usepylon.com/issues/${ISSUE_UUID}/messages?limit=10`);
    expect(fetchUpstream.mock.calls[0]?.[1]?.method).toBe('GET');
    const events = await queryAuditEvents(env, CONFIG, 'pylon', proxy.jti);
    expect(events.map(e => e.data.attributes.requestPreview)).toEqual([
      `issues.messages issueId=${ISSUE_UUID} limit=10`,
      `issues.messages issueId=${ISSUE_UUID} limit=10`,
    ]);
  });

  it('scrubs every third-party provider key format from message text', async () => {
    const entries = Object.entries(FAKE_PROVIDER_KEYS);
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: entries.map(([name, key], index) =>
          rawMessage({
            id: `msg_${index}`,
            message_html: `<p>my ${name} credential ${key} fails</p>`,
          })
        ),
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesMessages, { issueId: '4321', limit: 50 });
    expect(res.status).toBe(200);
    expect(res.body.messages).toHaveLength(entries.length);
    entries.forEach(([name, key], index) => {
      expect(res.text, name).not.toContain(key);
      expect(res.body.messages[index].text, name).toBe(`my ${name} credential [secret] fails`);
    });
  });

  it('fetches a single issue by number or UUID, projects it, and drops identifying fields', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: rawIssue({
          id: ISSUE_UUID,
          number: 29604,
          title: 'Billing issue for jane@customer.example.com',
          body_html: '<p>See https://app.usepylon.com/issues/29604 and cus_Nf0aBcD1234xyz</p>',
        }),
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesGet, { issueId: '29604' });
    expect(res.status).toBe(200);
    expect(InternalReadProxyPylonResultSchema.safeParse(res.body).success).toBe(true);
    expect(res.body.issue).toMatchObject({
      id: ISSUE_UUID,
      number: 29604,
      title: 'Billing issue for [email]',
      bodyText: 'See [pylon-url] and [stripe-id]',
    });
    for (const leaked of ['jane@', 'usepylon.com', 'cus_Nf0aBcD1234xyz', 'requester', 'account']) {
      expect(res.text).not.toContain(leaked);
    }
    const url = upstreamUrl(fetchUpstream);
    expect(url.href).toBe('https://api.usepylon.com/issues/29604');
    expect(fetchUpstream.mock.calls[0]?.[1]?.method).toBe('GET');

    const uuidRes = await proxy.post(PATHS.pylonIssuesGet, { issueId: ISSUE_UUID });
    expect(uuidRes.status).toBe(200);
    expect(InternalReadProxyPylonResultSchema.safeParse(uuidRes.body).success).toBe(true);
    expect(upstreamUrl(fetchUpstream, 1).href).toBe(
      `https://api.usepylon.com/issues/${ISSUE_UUID}`
    );

    const events = await queryAuditEvents(env, CONFIG, 'pylon', proxy.jti);
    expect(events.map(e => e.data.attributes.requestPreview)).toEqual([
      'issues.get issueId=29604',
      'issues.get issueId=29604',
      `issues.get issueId=${ISSUE_UUID}`,
      `issues.get issueId=${ISSUE_UUID}`,
    ]);
  });

  it('pages messages: forwards the cursor and returns the next one', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [rawMessage()],
        pagination: { cursor: 'page~3.a%3D', has_next_page: true },
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesMessages, {
      issueId: '4321',
      limit: 5,
      cursor: 'page~2.a%3D',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', nextCursor: 'page~3.a%3D' });
    expect(InternalReadProxyPylonResultSchema.safeParse(res.body).success).toBe(true);
    const url = upstreamUrl(fetchUpstream);
    expect(url.pathname).toBe('/issues/4321/messages');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('cursor')).toBe('page~2.a%3D');
    const events = await queryAuditEvents(env, CONFIG, 'pylon', proxy.jti);
    expect(events.map(e => e.data.attributes.requestPreview)).toEqual([
      'issues.messages issueId=4321 limit=5 cursor=?',
      'issues.messages issueId=4321 limit=5 cursor=?',
    ]);
  });

  it.each([
    [PATHS.pylonIssuesSearch, SEARCH_BODY, 'bad cursor'],
    [PATHS.pylonIssuesSearch, SEARCH_BODY, null],
    [PATHS.pylonIssuesMessages, { issueId: '4321' }, 'x'.repeat(1025)],
    [PATHS.pylonIssuesMessages, { issueId: '4321' }, null],
  ] as const)(
    'fails closed when %s promises another page with an unusable cursor (%#)',
    async (path, body, cursor) => {
      const fetchUpstream = vi.fn<typeof fetch>(async () =>
        Response.json({ data: [], pagination: { cursor, has_next_page: true } })
      );
      const proxy = await setup(fetchUpstream);
      const res = await proxy.post(path, body);
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'unavailable' });
    }
  );

  it.each([PATHS.pylonIssuesSearch, PATHS.pylonIssuesMessages])(
    'fails closed when %s returns a cursor without has_next_page',
    async path => {
      const fetchUpstream = vi.fn<typeof fetch>(async () =>
        Response.json({ data: [], pagination: { cursor: 'next-page' } })
      );
      const proxy = await setup(fetchUpstream);
      const res = await proxy.post(
        path,
        path === PATHS.pylonIssuesSearch ? SEARCH_BODY : { issueId: '4321' }
      );
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'unavailable' });
    }
  );

  it('scrubs entity- and format-character-obfuscated emails from tags and custom fields', async () => {
    const fetchUpstream = vi.fn<typeof fetch>(async () =>
      Response.json({
        data: [
          rawIssue({
            tags: ['jane&#8203;@corp.com', 'jo\u200bhn&commat;corp&period;com'],
            custom_fields: {
              question_type: { value: 'ja\u2060ne&shy;@corp.com' },
              campaign: { value: 'jane&ZeroWidthSpace;@corp.com' },
            },
          }),
        ],
      })
    );
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(PATHS.pylonIssuesSearch, SEARCH_BODY);
    expect(res.status).toBe(200);
    expect(res.body.issues[0].tags).toEqual(['[email]', '[email]']);
    expect(res.body.issues[0].customFields).toEqual({
      campaign: '[email]',
      question_type: '[email]',
    });
    expect(res.text).not.toContain('corp');
  });

  it.each([
    [PATHS.pylonIssuesSearch, { startTime: SEARCH_BODY.startTime }],
    [PATHS.pylonIssuesSearch, { startTime: '2026-11-01T00:00:00Z', endTime: SEARCH_BODY.endTime }],
    [PATHS.pylonIssuesSearch, { ...SEARCH_BODY, limit: 201 }],
    [PATHS.pylonIssuesSearch, { ...SEARCH_BODY, cursor: 'not a cursor' }],
    [PATHS.pylonIssuesSearch, { ...SEARCH_BODY, filter: { field: 'requester' } }],
    [PATHS.pylonIssuesGet, { issueId: '../accounts' }],
    [PATHS.pylonIssuesGet, { issueId: '42', extra: true }],
    [PATHS.pylonIssuesMessages, { issueId: '../accounts' }],
    [PATHS.pylonIssuesMessages, { issueId: '42', limit: 101 }],
  ])('refuses an invalid body before any upstream call: %s %j', async (path, body) => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream);
    const res = await proxy.post(path, body);
    expect(res.status).toBe(400);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each([
    [429, { 'Retry-After': '42' }, 503, { status: 'unavailable', retryAfterSeconds: 42 }],
    [401, {}, 400, { status: 'query_error', code: 'upstream_denied' }],
    [404, {}, 404, { status: 'not_found' }],
    [500, {}, 503, { status: 'unavailable' }],
    [302, { Location: 'https://evil.example.com' }, 503, { status: 'unavailable' }],
  ] as const)(
    'maps upstream %i to a refusal',
    async (upstreamStatus, headers, httpStatus, expected) => {
      const fetchUpstream = vi.fn<typeof fetch>(
        async () =>
          new Response('{"error":"jane@customer.example.com"}', { status: upstreamStatus, headers })
      );
      const proxy = await setup(fetchUpstream);
      const res = await proxy.post(PATHS.pylonIssuesMessages, { issueId: '4321' });
      expect(res.body).toMatchObject(expected);
      expect(res.status).toBe(httpStatus);
      expect(res.text).not.toContain('jane@');
    }
  );

  it('answers unavailable on a malformed upstream payload and timeout on an aborted fetch', async () => {
    const malformed = await setup(
      vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'x', title: 'no number' }] }))
    );
    const bad = await malformed.post(PATHS.pylonIssuesSearch, SEARCH_BODY);
    expect(bad.body).toMatchObject({ status: 'unavailable' });

    const malformedGet = await setup(
      vi.fn<typeof fetch>(async () => Response.json({ data: { id: 'x', title: 'no number' } }))
    );
    expect((await malformedGet.post(PATHS.pylonIssuesGet, { issueId: '4321' })).body).toMatchObject(
      {
        status: 'unavailable',
      }
    );

    const notJson = await setup(vi.fn<typeof fetch>(async () => new Response('<html>')));
    expect((await notJson.post(PATHS.pylonIssuesSearch, SEARCH_BODY)).body).toMatchObject({
      status: 'unavailable',
    });

    const started = Promise.withResolvers<void>();
    const hanging = await setup(
      vi.fn<typeof fetch>((_input, init) => {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        started.resolve();
        return promise;
      })
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = hanging.post(PATHS.pylonIssuesMessages, { issueId: '4321' });
      await started.promise;
      await vi.advanceTimersByTimeAsync(16_000);
      const res = await pending;
      expect(res.status).toBe(408);
      expect(res.body).toEqual({ status: 'timeout' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers not_configured when the Pylon credential is not published', async () => {
    const fetchUpstream = vi.fn<typeof fetch>();
    const proxy = await setup(fetchUpstream, { withSecret: false });
    const res = await proxy.post(PATHS.pylonIssuesSearch, SEARCH_BODY);
    expect(res.body).toEqual({ status: 'not_configured' });
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('refuses other workloads and tokens minted for another scope', async () => {
    for (const options of [
      { workload: 'kwf-fixer' },
      { workload: 'web' },
      { tokenScope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope },
    ]) {
      const fetchUpstream = vi.fn<typeof fetch>();
      const proxy = await setup(fetchUpstream, {
        verifier: createStsVerifier({
          workload: options.workload ?? 'kwf-scanner',
          tokenScope: options.tokenScope ?? STS_INTERNAL_READ_PROXY_PYLON_READ.scope,
          jti: () => currentJti,
        }),
      });
      for (const [path, body] of [
        [PATHS.pylonIssuesSearch, SEARCH_BODY],
        [PATHS.pylonIssuesGet, { issueId: '4321' }],
        [PATHS.pylonIssuesMessages, { issueId: '4321' }],
      ] as const) {
        const res = await proxy.post(path, body);
        expect(res.status, JSON.stringify(options)).toBe(401);
        expect(res.body).toEqual({ status: 'unauthorized' });
      }
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });
});
