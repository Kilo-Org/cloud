import { z } from 'zod';
import { UTS_GRANT_TYPES } from '@kilocode/uts-contracts';
import { readBoundedBody, withTimeoutSignal } from '@kilocode/worker-utils';
import { UTS_CLIENT_ID_TOKEN_ALGS, type ClientIdTokenAlg } from '../keys/ed25519';
import * as limits from './limits';
export * from './limits';

/**
 * Client ID Metadata Documents (design 5.9; MCP 2026-07-28 client registration,
 * draft-ietf-oauth-client-id-metadata-document). A third-party client's id is the HTTPS URL of a
 * JSON document that names the client and its redirect URIs. UTS fetches the document itself,
 * checks that it names the same URL, and caches it in the identity store per its HTTP cache
 * headers. Loopback-only public dynamic client registration (`POST /register`, `register.ts`) is
 * also available for local clients without a hosted metadata document.
 *
 * The fetch is a request UTS makes to a URL anyone can choose, so it is guarded:
 * - the URL is HTTPS on the default port, with a path, without credentials, a query or a
 *   fragment, in its canonical form, and its host is a domain name: never an IP literal, a
 *   single label, `localhost` or a name of a private name space (`.local`, `.internal`,
 *   `.localhost`, `.home.arpa`), or a Kilo-owned zone; deployment also requires public fetches;
 * - no redirect is followed: a 3xx answer refuses the client;
 * - the answer must be `200` (or `304` for a revalidation) with a JSON content type and at most
 *   8 KiB of body, read as a stream that stops at the limit, within 5 seconds in all;
 * - the cache time comes from `Cache-Control: max-age`, bounded to 5 minutes to 24 hours, 1 hour
 *   when the answer names none; `no-store` and unqualified `private` refuse the answer, while
 *   `no-cache` and `max-age=0` clamp to the 5-minute floor.
 */

/** The whole fetch, headers and body, ends by then. */
export const CLIENT_METADATA_TIMEOUT_MS = 5_000;
export const CLIENT_METADATA_MIN_CACHE_SECONDS = limits.CACHE_MIN;
export const CLIENT_METADATA_MAX_CACHE_SECONDS = limits.CACHE_MAX;
export const CLIENT_METADATA_DEFAULT_CACHE_SECONDS = 60 * 60;
export const THIRD_PARTY_REDIRECT_URI_MAX_LENGTH = 2048;

/**
 * The most CIMD fetches one isolate starts in one window, across every client id and source
 * address. A caller that rotates addresses still reaches this ceiling, so UTS cannot be turned
 * into an outbound HTTP beacon by a distributed set of requests. Production starts a handful of
 * fetches a minute (each answer is cached for its document's cache time), so the ceiling is
 * reached only by abuse.
 */
export const CLIENT_METADATA_FETCH_BUDGET = 120;
/** The window the budget counts over. */
export const CLIENT_METADATA_FETCH_BUDGET_WINDOW_MS = 60_000;

/**
 * Per isolate: the outbound fetch budget of the CIMD resolver. `peek` reports whether one fetch
 * fits now without counting it, so a caller can order its other refusals first; `take` either
 * starts one fetch or names the seconds until the window resets.
 */
type SpentBudget = { status: 'spent'; retryAfterSeconds: number };
type BudgetAdmission = { status: 'available' } | SpentBudget;
export type ClientMetadataFetchBudget = {
  peek(now: number, known: boolean): BudgetAdmission;
  take(now: number, known: boolean): { status: 'taken' } | SpentBudget;
};

/** The isolate's budget counter, over `limit` fetches in any `windowMs` milliseconds. */
export function clientMetadataFetchBudget(
  limit = CLIENT_METADATA_FETCH_BUDGET,
  windowMs = CLIENT_METADATA_FETCH_BUDGET_WINDOW_MS
): ClientMetadataFetchBudget {
  const newClientLimit = limit - Math.floor(limit / 4);
  let windowStart: number | null = null;
  let used = 0;
  let usedByNewClients = 0;

  function peek(now: number, known: boolean): BudgetAdmission {
    if (windowStart === null || now - windowStart >= windowMs) return { status: 'available' };
    if (used < limit && (known || usedByNewClients < newClientLimit)) {
      return { status: 'available' };
    }
    return {
      status: 'spent',
      retryAfterSeconds: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000)),
    };
  }

  return {
    peek,
    take(now, known) {
      const admission = peek(now, known);
      if (admission.status === 'spent') return admission;
      if (windowStart === null || now - windowStart >= windowMs) {
        windowStart = now;
        used = 0;
        usedByNewClients = 0;
      }
      used += 1;
      if (!known) usedByNewClients += 1;
      return { status: 'taken' };
    },
  };
}

/** Host names of private name spaces, which never name a public client. */
const PRIVATE_NAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];
const KILO_ZONES = ['kiloapps.io', 'kilo.ai', 'kilocode.ai', 'kilosessions.ai', 'kilo-sts.dev'];
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;
/** A DNS name of at least two labels, each 1 to 63 letters, digits or hyphens, no edge hyphen. */
const DOMAIN_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Why `clientId` cannot be a Client ID Metadata Document URL that UTS fetches, or null when it
 * can. The identity store's own check (`uts.third_party_clients.client_id`) is the shape
 * `https://<host>/<path>` with no query or fragment; this adds the guards above.
 */
export function clientIdUrlProblem(clientId: string): limits.ClientIdProblem | null {
  if (clientId.length > limits.THIRD_PARTY_CLIENT_ID_MAX_LENGTH) return 'too long';
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'not HTTPS';
  if (url.href !== clientId) return 'not in canonical form';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  if (url.port !== '') return 'names a port';
  // `URL` reports an empty trailing `?` or `#` as no query or fragment, yet keeps it in `href`.
  if (clientId.includes('?') || clientId.includes('#')) return 'has a query or fragment';
  if (url.pathname === '/' || url.pathname === '') return 'has no path';
  return publicHostProblem(url.hostname);
}

/**
 * Why `host` (a WHATWG `URL` hostname) is not a public domain UTS may send a request to, or null
 * when it is: never an IP literal, a single label, `localhost`, a name of a private name space, or
 * a Kilo-owned zone.
 */
export function publicHostProblem(host: string): limits.ClientIdProblem | null {
  if (host.startsWith('[') || IPV4_LITERAL.test(host)) return 'names an IP address';
  if (!DOMAIN_NAME.test(host)) return 'does not name a domain';
  if (host === 'localhost' || PRIVATE_NAME_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    return 'names a private host';
  }
  if (KILO_ZONES.some(zone => host === zone || host.endsWith(`.${zone}`))) {
    return 'names a Kilo host';
  }
  return null;
}

/**
 * Schemes a redirect URI never uses: they run code, read local data or leave the browser. Any
 * other private-use scheme is allowed, short ones included: RFC 8252 section 7.1 asks for a
 * reverse-domain scheme (a SHOULD), but real MCP clients register `cursor://` and `vscode://`. The
 * consent and confirm pages show the whole redirect URI, so the user sees which app gets the code.
 */
const REFUSED_SCHEMES = new Set([
  'javascript:',
  'data:',
  'file:',
  'blob:',
  'about:',
  'vbscript:',
  'filesystem:',
  'ftp:',
  'ws:',
  'wss:',
  'mailto:',
]);
/**
 * Loopback hosts allowed by RFC 8252 section 7.3: IPv4 (`127.0.0.1`), IPv6 (`[::1]`), and
 * `localhost`. Confirm/consent POST responses returning to `[::1]` use a dedicated bounce page
 * (`ipv6LoopbackRedirectPage`) so CSP `form-action 'self'` stays strict without needing IPv6
 * host-source syntax.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * Whether `uri` is `url` as written: its canonical form, or for an HTTP loopback URL that form
 * with the explicit default port `:80`, which WHATWG `URL` drops but RFC 8252 section 7.3 lets a
 * native app name like any other port.
 */
function isWrittenCanonically(url: URL, uri: string): boolean {
  if (url.href === uri) return true;
  if (url.protocol !== 'http:' || url.port !== '' || !LOOPBACK_HOSTS.has(url.hostname)) {
    return false;
  }
  const origin = `http://${url.hostname}`;
  return uri === `${origin}:80${url.href.slice(origin.length)}`;
}

/**
 * A redirect URI allowed for loopback-only dynamic client registration (RFC 7591 + RFC 8252
 * section 7.3): a canonical `http:` URL on `127.0.0.1`, `[::1]`, or `localhost`, without a
 * fragment or credentials.
 */
export function isLoopbackThirdPartyRedirect(uri: string): boolean {
  if (uri.length > THIRD_PARTY_REDIRECT_URI_MAX_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    isWrittenCanonically(url, uri) &&
    !uri.includes('#') &&
    url.username === '' &&
    url.password === ''
  );
}

/**
 * A redirect URI a third-party client may register: an exact HTTPS URL, an HTTP loopback URL on
 * `127.0.0.1`, `[::1]`, or `localhost` (RFC 8252 section 7.3), or a private-use scheme of a native
 * app (section 7.1) that `REFUSED_SCHEMES` does not name; never a fragment or credentials.
 */
export function isAllowedThirdPartyRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (
    !isWrittenCanonically(url, uri) ||
    uri.includes('#') ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !REFUSED_SCHEMES.has(url.protocol);
}

/**
 * Checks whether `redirectUri` matches one of `registeredUris` for a CIMD third-party client.
 * HTTPS and private-use schemes require exact string equality; HTTP loopback redirects allow any
 * ephemeral port (RFC 8252 section 7.3, OAuth 2.1 section 2.3.1) while requiring exact scheme,
 * host, pathname, and query.
 */
export function matchesRegisteredThirdPartyRedirect(
  registeredUris: readonly string[],
  redirectUri: string
): boolean {
  if (!isAllowedThirdPartyRedirect(redirectUri)) return false;
  if (registeredUris.includes(redirectUri)) return true;
  const requested = new URL(redirectUri);
  if (requested.protocol !== 'http:' || !LOOPBACK_HOSTS.has(requested.hostname)) return false;
  return registeredUris.some(registered => {
    if (!isAllowedThirdPartyRedirect(registered)) return false;
    const candidate = new URL(registered);
    return (
      candidate.protocol === 'http:' &&
      candidate.hostname === requested.hostname &&
      candidate.pathname === requested.pathname &&
      candidate.search === requested.search
    );
  });
}

/** How a registered third-party redirect URI receives the code. */
export type ThirdPartyRedirectKind = 'https' | 'loopback' | 'private_use_scheme';

/** The kind of a redirect URI that `isAllowedThirdPartyRedirect` accepted. */
export function thirdPartyRedirectKind(uri: string): ThirdPartyRedirectKind {
  const { protocol } = new URL(uri);
  if (protocol === 'https:') return 'https';
  return protocol === 'http:' ? 'loopback' : 'private_use_scheme';
}

/** A display name: plain text without control characters, which the consent page shows escaped. */
export const ClientNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(limits.THIRD_PARTY_CLIENT_NAME_MAX_LENGTH)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);

/** The grant types UTS serves a third-party client; a document's other grant types are dropped. */
const SUPPORTED_GRANT_TYPES: ReadonlySet<string> = new Set([
  UTS_GRANT_TYPES.authorizationCode,
  UTS_GRANT_TYPES.refreshToken,
  UTS_GRANT_TYPES.deviceCode,
]);
type SupportedGrantType =
  | typeof UTS_GRANT_TYPES.authorizationCode
  | typeof UTS_GRANT_TYPES.refreshToken
  | typeof UTS_GRANT_TYPES.deviceCode;

function isSupportedGrantType(type: string): type is SupportedGrantType {
  return SUPPORTED_GRANT_TYPES.has(type);
}

function isCodeResponseType(type: string): type is 'code' {
  return type === 'code';
}

/** Token endpoint authentication methods that rest on a secret shared with the client. */
const SHARED_SECRET_AUTH_METHODS = new Set([
  'client_secret_basic',
  'client_secret_post',
  'client_secret_jwt',
]);

/**
 * JWK members that carry private or symmetric key material (RFC 7518 sections 6.2.2, 6.3.2 and
 * 6.4.1); a published key set holds public keys only.
 */
const PRIVATE_JWK_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'];

/** The redirect URIs a document registers, for the authorization response or after a logout. */
const RegisteredRedirectUrisSchema = z
  .array(
    z
      .string()
      .max(THIRD_PARTY_REDIRECT_URI_MAX_LENGTH)
      .refine(isAllowedThirdPartyRedirect, 'redirect URI not allowed')
  )
  .max(limits.THIRD_PARTY_REDIRECT_URIS_MAX_COUNT);

/**
 * The members UTS reads. Other members are allowed and kept (a reader ignores what it does not
 * know). A document for a confidential client is refused: UTS serves third-party clients as public
 * clients with PKCE, and a metadata document must never carry a shared secret, list a
 * shared-secret authentication method, or publish private key material. `grant_types` and
 * `response_types` keep only the values UTS serves (RFC 7591 section 2 lets a client list more);
 * the document is refused when none is left. `token_endpoint_auth_methods_supported`, when
 * present, must list `none`, the one method UTS serves a third-party client, and must contain the
 * singular `token_endpoint_auth_method` when that is present too; UTS then selects `none`
 * (CIMD sections 5.3, 5.4 and 5.8). Without the list, the singular method can only be `none`.
 */
export const ClientMetadataSchema = z
  .looseObject({
    client_id: z.string(),
    client_name: ClientNameSchema,
    redirect_uris: RegisteredRedirectUrisSchema.default([]),
    /**
     * OIDC RP-Initiated Logout 1.0 section 3.1: where `/logout` may return. A document without it
     * returns to its `redirect_uris`. Kept as sent, so an unusable value never locks out a client
     * that needs no logout return; `postLogoutRedirectUrisOfDocument` then registers none.
     */
    post_logout_redirect_uris: z.unknown().optional(),
    /**
     * OIDC Dynamic Client Registration 1.0 section 2: the algorithm of the client's ID and Logout
     * Tokens. UTS signs with `ML-DSA-87` unless the document asks for `ES384`. Kept as sent, so any
     * other algorithm refuses only the requests that ask for an ID Token (`servesIdTokenAlg`).
     */
    id_token_signed_response_alg: z.unknown().optional(),
    token_endpoint_auth_method: z.string().optional(),
    token_endpoint_auth_methods_supported: z
      .array(z.string())
      .refine(
        methods => !methods.some(method => SHARED_SECRET_AUTH_METHODS.has(method)),
        'a metadata document lists no shared-secret authentication method'
      )
      .refine(methods => methods.includes('none'), 'none is required')
      .optional(),
    jwks: z
      .looseObject({
        keys: z.array(
          z
            .looseObject({})
            .refine(
              key => !PRIVATE_JWK_MEMBERS.some(member => member in key),
              'a published key carries no private key material'
            )
        ),
      })
      .optional(),
    /**
     * OIDC Back-Channel Logout 1.0 §2.2: optional RP logout endpoint and session requirement.
     * Parsed leniently so an unexpected value never fails client registration; outbound dispatch
     * validates strictly through `backchannelLogoutUrlProblem`.
     */
    backchannel_logout_uri: z.string().optional().catch(undefined),
    backchannel_logout_session_required: z.boolean().optional().catch(undefined),
    grant_types: z
      .array(z.string())
      .transform(types => types.filter(isSupportedGrantType))
      .refine(
        types =>
          types.includes(UTS_GRANT_TYPES.authorizationCode) ||
          types.includes(UTS_GRANT_TYPES.deviceCode),
        'an interactive grant is required'
      )
      .optional(),
    response_types: z
      .array(z.string())
      .transform(types => types.filter(isCodeResponseType))
      .refine(types => types.length > 0, 'code is required')
      .optional(),
  })
  .refine(
    document =>
      document.token_endpoint_auth_method === undefined ||
      (document.token_endpoint_auth_methods_supported === undefined
        ? document.token_endpoint_auth_method === 'none'
        : document.token_endpoint_auth_methods_supported.includes(
            document.token_endpoint_auth_method
          )),
    'token_endpoint_auth_method is none or listed in token_endpoint_auth_methods_supported'
  )
  .refine(
    document => !('jwks' in document && 'jwks_uri' in document),
    'a metadata document names jwks or jwks_uri, never both'
  )
  .refine(
    document =>
      (document.grant_types !== undefined &&
        !document.grant_types.includes(UTS_GRANT_TYPES.authorizationCode)) ||
      document.redirect_uris.length > 0,
    'authorization_code requires a redirect URI'
  )
  .refine(
    document => !('client_secret' in document) && !('client_secret_expires_at' in document),
    'a metadata document carries no client secret'
  );
export type ClientMetadata = z.infer<typeof ClientMetadataSchema>;

/**
 * OIDC Back-Channel Logout 1.0 §2.2 URL guard: public HTTPS URL without userinfo or fragment,
 * passing `publicHostProblem` (anti-SSRF: rejects IP literals, localhost, private namespaces, and
 * Kilo-owned zones). Unlike `clientIdUrlProblem`, allows root paths, ports, and query parameters
 * explicitly permitted by Back-Channel Logout 1.0 §2.2.
 */
export function backchannelLogoutUrlProblem(uri: string): limits.ClientIdProblem | null {
  if (uri.length > limits.THIRD_PARTY_CLIENT_ID_MAX_LENGTH) return 'too long';
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return 'not a URL';
  }
  // Percent-encoding can lengthen the canonical form past the bound the raw one passed.
  if (url.href.length > limits.THIRD_PARTY_CLIENT_ID_MAX_LENGTH) return 'too long';
  if (url.protocol !== 'https:') return 'not HTTPS';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  if (uri.includes('#')) return 'has a query or fragment';
  return publicHostProblem(url.hostname);
}

/**
 * Extracts and re-validates `backchannel_logout_uri` from a stored third-party client metadata
 * document, failing closed (`null`) if absent or unsafe. The answer is the URL parser's canonical
 * form (lower-case scheme and host, no backslashes or percent-encoded host), so the outbox groups
 * receivers by the host `fetch` connects to.
 */
export function backchannelLogoutUriOfDocument(document: unknown): string | null {
  if (
    typeof document !== 'object' ||
    document === null ||
    !('backchannel_logout_uri' in document)
  ) {
    return null;
  }
  const uri = (document as { backchannel_logout_uri?: unknown }).backchannel_logout_uri;
  if (typeof uri !== 'string' || backchannelLogoutUrlProblem(uri) !== null) return null;
  return new URL(uri).href;
}

const ServedIdTokenAlgSchema = z.enum(UTS_CLIENT_ID_TOKEN_ALGS).nullish();

/**
 * Whether UTS signs ID Tokens with a document's `id_token_signed_response_alg`, or the document
 * names none. A client that names another algorithm would refuse every ID Token UTS signs.
 */
export function servesIdTokenAlg(value: unknown): boolean {
  return ServedIdTokenAlgSchema.safeParse(value).success;
}

const IdTokenAlgDocumentSchema = z.looseObject({
  id_token_signed_response_alg: z.unknown().optional(),
});

/**
 * Whether a stored client metadata document asks for an algorithm UTS does not serve: such a client
 * would refuse any ID or Logout Token, so it gets none.
 */
export function asksUnservedIdTokenAlg(document: unknown): boolean {
  const parsed = IdTokenAlgDocumentSchema.safeParse(document);
  return parsed.success && !servesIdTokenAlg(parsed.data.id_token_signed_response_alg);
}

const SignedResponseAlgDocumentSchema = z.looseObject({
  id_token_signed_response_alg: z.enum(UTS_CLIENT_ID_TOKEN_ALGS),
});

/**
 * The algorithm a stored client metadata document asks for, else undefined: the signer's current
 * token key, whatever its algorithm. A document that names an algorithm UTS does not serve also
 * gives undefined; it gets no ID Token.
 */
export function signedResponseAlgOfDocument(document: unknown): ClientIdTokenAlg | undefined {
  return SignedResponseAlgDocumentSchema.safeParse(document).data?.id_token_signed_response_alg;
}

/**
 * The `post_logout_redirect_uris` of a stored client metadata document, or undefined when `value`
 * is null or undefined: the document has no such member. A stored value that does not validate
 * registers no return at all; a caller passes an explicit JSON `null` as `false`.
 */
export function postLogoutRedirectUrisOfDocument(value: unknown): string[] | undefined {
  if (value === null || value === undefined) return undefined;
  return RegisteredRedirectUrisSchema.safeParse(value).data ?? [];
}

/** `fetch` as the deployed Worker calls it; the development entry routes test hosts locally. */
export type MetadataFetcher = (url: string, init: RequestInit) => Promise<Response>;

export type MetadataFetchOutcome =
  | {
      kind: 'document';
      metadata: ClientMetadata;
      etag: string | null;
      cacheSeconds: number;
    }
  /**
   * A revalidation whose cached copy stands, for another `cacheSeconds`; a qualified `private`
   * that names `etag` clears the stored ETag.
   */
  | { kind: 'not_modified'; cacheSeconds: number; omitEtag: boolean }
  /** The document is missing or not acceptable; no retry soon will change that. */
  | { kind: 'refused'; reason: limits.ClientRefusalReason | `status ${number}` }
  /** The host did not answer in time or failed; a retry can succeed. */
  | { kind: 'unavailable'; reason: string };

type CacheDirective = { name: string; value: string | undefined };

/** Splits a Cache-Control value on commas outside quoted strings (RFC 9111 section 5.2). */
function splitCacheControl(value: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (escaped) {
      escaped = false;
    } else if (quoted && character === '\\') {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (character === ',' && !quoted) {
      parts.push(value.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function parseCacheControl(cacheControl: string | null): CacheDirective[] {
  const directives: CacheDirective[] = [];
  for (const part of splitCacheControl(cacheControl ?? '')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const separator = trimmed.indexOf('=');
    if (separator === -1) {
      directives.push({ name: trimmed.toLowerCase(), value: undefined });
      continue;
    }
    const name = trimmed.slice(0, separator).trim().toLowerCase();
    let value = trimmed.slice(separator + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    directives.push({ name, value });
  }
  return directives;
}

type CachePolicy = { seconds: number | null; omitEtag: boolean };

function cachePolicyOf(cacheControl: string | null): CachePolicy {
  const directives = parseCacheControl(cacheControl);
  const omitEtag = directives.some(
    directive =>
      directive.name === 'private' &&
      directive.value !== undefined &&
      directive.value.split(/[,\s]+/).some(field => field.toLowerCase() === 'etag')
  );
  if (
    directives.some(
      directive =>
        directive.name === 'no-store' ||
        (directive.name === 'private' && directive.value === undefined)
    )
  ) {
    return { seconds: null, omitEtag };
  }
  if (
    directives.some(directive => directive.name === 'no-cache' && directive.value === undefined)
  ) {
    return { seconds: limits.CACHE_MIN, omitEtag };
  }
  let maxAge: string | undefined;
  let sharedMaxAge: string | undefined;
  for (const directive of directives) {
    if (directive.value === undefined || !/^\d{1,10}$/.test(directive.value)) continue;
    if (directive.name === 's-maxage') {
      sharedMaxAge ??= directive.value;
    } else if (directive.name === 'max-age') {
      maxAge ??= directive.value;
    }
  }
  const age = sharedMaxAge ?? maxAge;
  const seconds = age === undefined ? CLIENT_METADATA_DEFAULT_CACHE_SECONDS : Number(age);
  return {
    seconds: Math.min(limits.CACHE_MAX, Math.max(limits.CACHE_MIN, seconds)),
    omitEtag,
  };
}

/**
 * The cache time of an answer: `s-maxage`, else `max-age`, within the 5-minute to 24-hour bounds,
 * the default without either. UTS is a shared cache, so `s-maxage` overrides `max-age` and
 * `no-store` or unqualified `private` forbids storing the answer at all, answered as null
 * (RFC 9111 section 3 and the no-store and unqualified private directives of section 5.2).
 * `no-cache` and a zero age clamp to the 5-minute
 * floor so multi-step authorization and device-grant transactions stay fresh within the
 * per-network fetch limit; qualified `no-cache` and `private` name fields only and stay
 * storable, with `fetchClientMetadata` omitting the ETag when `private` names `etag`.
 */
export function cacheSecondsOf(cacheControl: string | null): number | null {
  return cachePolicyOf(cacheControl).seconds;
}

/**
 * The body's bytes, or null once it passes `maxBytes`; the stream is cancelled at the limit.
 * A failed, aborted or timed-out read throws, so the caller answers it as unavailable; only
 * an overflow is null (a refused, too-large document).
 */
async function boundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array | null> {
  const declared = response.headers.get('Content-Length');
  if (declared !== null && Number(declared) > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return new Uint8Array(0);
  const result = await readBoundedBody(response.body, maxBytes, { signal });
  if (result.ok) return result.bytes;
  if (result.reason === 'too_large') return null;
  throw new TypeError('a metadata body read failed');
}

function isJsonContentType(value: string | null): boolean {
  const type = (value ?? '').split(';')[0].trim().toLowerCase();
  return type === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/.test(type);
}

/**
 * Fetches and checks the document of `clientId`, which `clientIdUrlProblem` already accepted.
 * `etag` revalidates a cached copy. Every failure is an outcome, never a throw.
 */
export async function fetchClientMetadata(
  clientId: string,
  etag: string | null,
  fetcher: MetadataFetcher,
  cachedCacheSeconds: number | null = null
): Promise<MetadataFetchOutcome> {
  return await withTimeoutSignal(CLIENT_METADATA_TIMEOUT_MS, signal =>
    fetchClientMetadataWithSignal(clientId, etag, fetcher, cachedCacheSeconds, signal)
  );
}

async function fetchClientMetadataWithSignal(
  clientId: string,
  etag: string | null,
  fetcher: MetadataFetcher,
  cachedCacheSeconds: number | null,
  signal: AbortSignal
): Promise<MetadataFetchOutcome> {
  let response: Response;
  try {
    response = await fetcher(clientId, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        ...(etag === null ? {} : { 'If-None-Match': etag }),
      },
      signal,
    });
  } catch {
    return { kind: 'unavailable', reason: 'fetch failed or timed out' };
  }
  const cacheControl = response.headers.get('Cache-Control');
  if (response.status === 304) {
    void response.body?.cancel().catch(() => undefined);
    if (etag === null) return { kind: 'refused', reason: 'unexpected 304' };
    // RFC 9111 section 4.3.4: a 304 without replacement Cache-Control leaves the stored
    // freshness directive in place instead of reverting to the default cache time.
    if (cacheControl === null && cachedCacheSeconds !== null) {
      return { kind: 'not_modified', cacheSeconds: cachedCacheSeconds, omitEtag: false };
    }
    const cachePolicy = cachePolicyOf(cacheControl);
    const cacheSeconds = cachePolicy.seconds;
    return cacheSeconds === null
      ? { kind: 'refused', reason: limits.CLIENT_METADATA_NOT_CACHEABLE_REASON }
      : { kind: 'not_modified', cacheSeconds, omitEtag: cachePolicy.omitEtag };
  }

  if (response.status !== 200) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status >= 300 && response.status < 400) {
      return { kind: 'refused', reason: 'redirected' };
    }
    return response.status >= 500 || response.status === 429 || response.status === 408
      ? { kind: 'unavailable', reason: `status ${response.status}` }
      : { kind: 'refused', reason: `status ${response.status}` };
  }
  const cachePolicy = cachePolicyOf(cacheControl);
  const cacheSeconds = cachePolicy.seconds;
  if (cacheSeconds === null) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'refused', reason: limits.CLIENT_METADATA_NOT_CACHEABLE_REASON };
  }
  if (!isJsonContentType(response.headers.get('Content-Type'))) {
    void response.body?.cancel().catch(() => undefined);
    return { kind: 'refused', reason: 'not JSON' };
  }
  let bytes: Uint8Array | null;
  try {
    bytes = await boundedBytes(response, limits.CLIENT_METADATA_MAX_BYTES, signal);
  } catch {
    // A body read that fails before the timeout is a transport failure like a connect failure: a
    // retry can succeed, so it is never cached as a refused document.
    return { kind: 'unavailable', reason: signal.aborted ? 'body timed out' : 'body read failed' };
  }
  if (bytes === null) return { kind: 'refused', reason: 'body too large' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { kind: 'refused', reason: 'body is not UTF-8' };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: 'refused', reason: 'body is not JSON' };
  }
  const parsed = ClientMetadataSchema.safeParse(value);
  if (!parsed.success) return { kind: 'refused', reason: 'document does not validate' };
  if (parsed.data.client_id !== clientId) {
    return { kind: 'refused', reason: limits.CLIENT_ID_MISMATCH_REASON };
  }
  const responseEtag = response.headers.get('ETag');
  return {
    kind: 'document',
    metadata: parsed.data,
    etag:
      !cachePolicy.omitEtag && responseEtag !== null && responseEtag.length <= limits.ETAG_MAX
        ? responseEtag
        : null,
    cacheSeconds,
  };
}
