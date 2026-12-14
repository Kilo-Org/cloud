import {
  UTS_ENDPOINTS,
  UtsOAuthProviderSchema,
  utsProviderCallbackPath,
  type UtsOAuthProvider,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { cookieHeaderBinder, flowCookieName } from '../src/signin/flows';
import { PROVIDER_SPECS, usesPkce } from '../src/signin/providers/specs';
import { sha256 } from '../src/token/credentials';

/**
 * The checks of `scripts/provider-signin-proof.ts`, on what a deployed issuer answers without
 * credentials: the providers its sign-in page offers, and the redirect each provider start sends.
 */

/** The issuers the proof runs against. */
export const PROOF_ISSUERS = [UTS_ENDPOINTS.production.issuer] as const;

const ClientIdSchema = z.string().regex(/^[A-Za-z0-9._-]+$/, 'a client id');
const ExpectationSchema = z.tuple([UtsOAuthProviderSchema, ClientIdSchema]);

/**
 * `UTS_PROOF_PROVIDERS`: comma-separated `<provider>=<client id>` pairs, every provider the issuer
 * must offer and no other; empty for an issuer that offers none.
 */
export function parseExpectedProviders(value: string): ReadonlyMap<UtsOAuthProvider, string> {
  const entries = value
    .split(',')
    .map(entry => entry.trim())
    .filter(entry => entry !== '')
    .map(entry => ExpectationSchema.parse(entry.split('=')));
  const expected = new Map(entries);
  if (expected.size !== entries.length) {
    throw new Error('UTS_PROOF_PROVIDERS names a provider twice');
  }
  return expected;
}

const START_HREF = /href="\/signin\/oauth\/([^/"]+)\/start[?"]/g;

/**
 * One response field as it may appear in CI diagnostics: control characters escaped (so a
 * hostile or broken issuer cannot inject log lines), backslashes escaped, and the result
 * bounded. Raw response text never reaches a log line unbounded.
 */
const MAX_DIAGNOSTIC_FIELD = 120;
export function diagnosticField(value: string, maximum = MAX_DIAGNOSTIC_FIELD): string {
  let out = '';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '\\') out += '\\\\';
    else if (code <= 0x1f || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += character;
    if (out.length > maximum) break;
  }
  return out.length > maximum ? `${out.slice(0, maximum)}[truncated]` : out;
}

/** The most page HTML the proof reads: the sign-in page is a few kilobytes when healthy. */
export const MAX_PROOF_PAGE_BYTES = 64 * 1024;

/**
 * The response body as text, streamed under a byte cap: `null` when the body exceeds it (the
 * reader is cancelled, so an unbounded issuer cannot stream forever into CI memory).
 */
export async function readBoundedText(response: Response): Promise<string | null> {
  const body = response.body;
  if (body === null) {
    const text = await response.text();
    return new TextEncoder().encode(text).byteLength > MAX_PROOF_PAGE_BYTES ? null : text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const step = await reader.read();
    if (step.done) break;
    const chunk: unknown = step.value;
    if (!(chunk instanceof Uint8Array)) continue;
    total += chunk.byteLength;
    if (total > MAX_PROOF_PAGE_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** The providers whose start the sign-in page links to, each once, in page order. */
export function providersOnPage(html: string): string[] {
  return [...new Set(Array.from(html.matchAll(START_HREF), ([, provider]) => provider))];
}

/** The listed providers as one bounded diagnostics field, or `no provider` when none. */
export function offersSummary(listed: readonly string[]): string {
  return listed.map(provider => diagnosticField(provider)).join(', ') || 'no provider';
}

/** The page offers exactly the expected providers. */
export function pageProblems(
  listed: readonly string[],
  expected: ReadonlyMap<UtsOAuthProvider, string>
): string[] {
  const expectedNames = new Set<string>(expected.keys());
  const missing = [...expectedNames].filter(provider => !listed.includes(provider));
  const unexpected = listed.filter(provider => !expectedNames.has(provider));
  return [
    ...(missing.length > 0
      ? [`does not offer ${missing.map(provider => diagnosticField(provider)).join(', ')}`]
      : []),
    ...(unexpected.length > 0
      ? [
          `offers ${unexpected.map(provider => diagnosticField(provider)).join(', ')} beyond the expected`,
        ]
      : []),
  ];
}

/** What a provider start answered, read without following the redirect. */
export type StartAnswer = {
  status: number;
  location: string | null;
  setCookies: readonly string[];
};

/** An RFC 7636 S256 challenge: a SHA-256 digest in base64url without padding. */
const S256_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** Strips the cookie whitespace browsers strip: ASCII space and horizontal tab, no other spaces. */
const trimCookieSpace = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, '');

/** Whether `text` holds a control character (U+0000 to U+001F or U+007F); browsers refuse such a cookie. */
const hasControlCharacter = (text: string) =>
  Array.from(text).some(character => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });

/**
 * The name-value pair of a `Set-Cookie` header as browsers read it: the name before the first `=`
 * and the value after it, each trimmed of spaces and tabs. A pair without `=` has no name (`null`):
 * browsers store it as a value with an empty name.
 */
function cookiePair(cookie: string): { name: string | null; value: string } {
  const [pair = ''] = cookie.split(';', 1);
  const separator = pair.indexOf('=');
  return separator === -1
    ? { name: null, value: trimCookieSpace(pair) }
    : {
        name: trimCookieSpace(pair.slice(0, separator)),
        value: trimCookieSpace(pair.slice(separator + 1)),
      };
}

/**
 * The flow's binder cookie (`src/signin/flows.ts`): the cookie the callback reads as its binder,
 * never readable by script, sent in clear or sent to another host, sent with Apple's cross-site
 * `form_post` callback (`SameSite=None`) and not already expired. The pair is read as browsers
 * read it (`cookiePair`), and browsers refuse it when its trimmed name or value still holds a
 * control character, such as a tab that a no-break space keeps from the trim. The `Cookie` header
 * a browser sends back, `name=value` (the value alone for a pair without a name), goes through the
 * callback's own reader (`cookieHeaderBinder`), which must return a binder. The attributes are
 * read as browsers read them: names trimmed the same way and compared without case, values
 * trimmed the same way, and `Max-Age` as a decimal number that may carry leading zeros. Browsers
 * refuse a `__Host-` cookie without `Path=/` or with a `Domain`; every `Path` must be `/`, because
 * a browser keeps the last one.
 */
function isBinderCookie(cookie: string, name: string): boolean {
  const [, ...parts] = cookie.split(';');
  const pair = cookiePair(cookie);
  if (hasControlCharacter(pair.name ?? '') || hasControlCharacter(pair.value)) return false;
  const sentBack = pair.name === null ? pair.value : `${pair.name}=${pair.value}`;
  const attributes = parts.map(part => {
    const separator = part.indexOf('=');
    return separator === -1
      ? { key: trimCookieSpace(part).toLowerCase(), value: null }
      : {
          key: trimCookieSpace(part.slice(0, separator)).toLowerCase(),
          value: trimCookieSpace(part.slice(separator + 1)),
        };
  });
  const values = (key: string) =>
    attributes.filter(attribute => attribute.key === key).map(attribute => attribute.value);
  const isFlag = (key: string) => {
    const found = values(key);
    return found.length > 0 && found.every(value => value === null);
  };
  const allEqual = (key: string, accepts: (value: string) => boolean) => {
    const found = values(key);
    return found.length > 0 && found.every(value => value !== null && accepts(value));
  };
  const maxAges = values('max-age');
  return (
    cookieHeaderBinder(sentBack, name) !== null &&
    isFlag('secure') &&
    isFlag('httponly') &&
    values('domain').length === 0 &&
    allEqual('path', value => value === '/') &&
    allEqual('samesite', value => value.toLowerCase() === 'none') &&
    maxAges.every(value => value !== null && /^[0-9]*[1-9][0-9]*$/.test(value))
  );
}

/**
 * The start answers 303 to the provider's fixed authorization endpoint (`src/signin/providers/
 * specs.ts`) with the expected client id, the issuer's callback as `redirect_uri`, the provider's
 * scope, a `state`, PKCE S256 where the provider offers it and a `nonce` for OpenID Connect, and
 * sets the flow's binder cookie for that state: the last `Set-Cookie` of the binder's name, the one
 * a browser keeps, must be the binder. Problems name values only for public parameters; a state,
 * challenge, nonce or cookie value is never part of one.
 */
export async function startProblems(
  issuer: string,
  provider: UtsOAuthProvider,
  clientId: string,
  answer: StartAnswer
): Promise<string[]> {
  if (answer.status !== 303) return [`answers ${answer.status}; expected 303`];
  const target = z.url().safeParse(answer.location);
  if (!target.success) return ['answers 303 without a valid Location'];
  const url = new URL(target.data);
  const spec = PROVIDER_SPECS[provider];
  const problems: string[] = [];
  const endpoint = `${url.origin}${url.pathname}`;
  if (endpoint !== spec.endpoints.authorization) {
    problems.push(
      `redirects to ${diagnosticField(endpoint)}; expected ${spec.endpoints.authorization}`
    );
  }
  const params = url.searchParams;
  const expectValue = (name: string, value: string) => {
    const values = params.getAll(name);
    if (values.length === 0) {
      problems.push(`${name} is absent; expected ${diagnosticField(value)}`);
    } else if (values.length !== 1) {
      problems.push(`${name} is repeated; expected ${diagnosticField(value)}`);
    } else if (values[0] !== value) {
      problems.push(
        `${name} is ${diagnosticField(values[0] ?? '')}; expected ${diagnosticField(value)}`
      );
    }
  };
  const expectSecretValue = (name: string, pattern: RegExp) => {
    const values = params.getAll(name);
    if (values.length !== 1 || !values.every(value => pattern.test(value))) {
      problems.push(`${name} is absent, repeated or malformed`);
    }
  };
  expectValue('response_type', 'code');
  expectValue('client_id', clientId);
  expectValue('redirect_uri', `${issuer}${utsProviderCallbackPath(provider)}`);
  expectValue('scope', spec.scope);
  expectSecretValue('state', /^\S+$/);
  if (usesPkce(spec)) {
    expectSecretValue('code_challenge', S256_CHALLENGE);
    expectValue('code_challenge_method', 'S256');
  } else if (params.has('code_challenge')) {
    problems.push('sends a code_challenge to a provider that offers no PKCE');
  }
  if (spec.protocol === 'oidc') {
    expectSecretValue('nonce', /^\S+$/);
    if (spec.resource !== null) expectValue('resource', spec.resource);
  }
  const [state, ...repeated] = params.getAll('state');
  const cookieName =
    state !== undefined && repeated.length === 0 ? flowCookieName(await sha256(state)) : null;
  // A browser keeps only the last cookie of a name, so that one must be the binder.
  const kept =
    cookieName === null
      ? undefined
      : answer.setCookies.findLast(cookie => cookiePair(cookie).name === cookieName);
  const binder = cookieName !== null && kept !== undefined && isBinderCookie(kept, cookieName);
  if (!binder) {
    problems.push(
      'sets no unexpired Secure, HttpOnly, SameSite=None, Path=/, host-only binder cookie named for the state'
    );
  }
  return problems;
}

/**
 * The start of a provider the issuer must not offer answers 404: the provider is off, with no
 * client id set. The sign-in page also hides a provider whose start answers 500 or 503, so only the
 * start tells those apart from off; a problem names such a status by its HTTP meaning only.
 */
export function offStartProblems(status: number): string[] {
  if (status === 404) return [];
  const known = new Map([
    [303, 'offered'],
    [500, 'server error, for example a provider configured but its secret missing'],
    [503, 'temporarily unavailable, for example the secret bundle or the database'],
  ]).get(status);
  return [`answers ${status}${known === undefined ? '' : ` (${known})`}; expected 404 (off)`];
}

/** The public facts of a start that passed, for the proof's output. */
export function startSummary(answer: StartAnswer): string {
  const url = new URL(answer.location ?? '');
  const params = url.searchParams;
  const pkce = params.has('code_challenge') ? 'PKCE S256' : 'no PKCE (provider offers none)';
  return [
    `303 to ${diagnosticField(`${url.origin}${url.pathname}`)}`,
    `client_id ${diagnosticField(params.get('client_id') ?? '')}`,
    `redirect_uri ${diagnosticField(params.get('redirect_uri') ?? '')}`,
    pkce,
    params.has('nonce') ? 'nonce' : null,
    'binder cookie',
  ]
    .filter(part => part !== null)
    .join(', ');
}
