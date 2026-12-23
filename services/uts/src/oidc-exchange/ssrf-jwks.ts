/**
 * SSRF-safe HTTPS URL validation and cached OIDC discovery / JWKS fetching for Workload OIDC
 * token exchange.
 *
 * Security invariants:
 * - HTTPS only, no embedded credentials, no non-default ports except 443.
 * - Rejects IP literals, localhost, `.local`, `.internal`, `.localhost`, and single-label hosts.
 * - Refuses HTTP 3xx redirects (`redirect: 'manual'` + explicit 3xx check), enforces 5s timeout and 256 KiB response cap.
 * - Caches JWKS per issuer through the canonical isolate JWKS cache to prevent amplification.
 */

import {
  applyJwksFailure,
  applyJwksSuccess,
  beginJwksFetch,
  clearJwksCache,
  forcedRefreshAllowed,
  getJwksCacheEntry,
  hasActiveJwksFailure,
  hasFreshJwksKeys,
} from '../jwks-cache';

const JWKS_FETCH_TIMEOUT_MS = 5_000;
const JWKS_MAX_BODY_BYTES = 256 * 1024;

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.arpa'] as const;

function validatePublicOidcHttpsUrl(raw: string, allowQuery: boolean): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  if (parsed.hash !== '') return null;
  if (!allowQuery && parsed.search !== '') return null;

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost') return null;
  // Reject IPv4 and IPv6 literals outright so callers cannot target private/metadata IPs.
  if (host.startsWith('[') || host.includes(':') || /^\d+(\.\d+){0,3}$/.test(host)) return null;
  if (!host.includes('.')) return null;
  if (BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) return null;

  return parsed;
}

/** Validates an OIDC issuer URL (OIDC Discovery 1.0 forbids query/fragment on issuer). */
export function isAllowedOidcHttpsUrl(raw: string): URL | null {
  return validatePublicOidcHttpsUrl(raw, false);
}

/** Validates a discovered `jwks_uri` URL (same SSRF guards, permitting query parameters). */
export function isAllowedOidcJwksUrl(raw: string): URL | null {
  return validatePublicOidcHttpsUrl(raw, true);
}

export type JwkKey = {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
  /** The public key of an `AKP` (ML-DSA) key. */
  pub?: string;
};

export type JwksDocument = {
  keys: JwkKey[];
};

export function clearOidcJwksCache(): void {
  clearJwksCache();
}

async function fetchBoundedJson(
  url: string,
  fetcher: typeof fetch,
  timeoutMs = JWKS_FETCH_TIMEOUT_MS
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Cloudflare Workers without `fetch_redirect_error` throws on `redirect: 'error'`,
    // so use `redirect: 'manual'` and explicitly refuse any 3xx response.
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Kilo-UTS-OIDC/1.0',
      },
      signal: controller.signal,
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`OIDC fetch refused redirect HTTP ${response.status}`);
    }
    if (!response.ok) {
      throw new Error(`OIDC fetch failed with HTTP ${response.status}`);
    }
    const reader = response.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > JWKS_MAX_BODY_BYTES) {
        throw new Error('OIDC response too large');
      }
      return JSON.parse(text);
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      total += chunk.byteLength;
      if (total > JWKS_MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error('OIDC response too large');
      }
      chunks.push(chunk);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return JSON.parse(new TextDecoder().decode(merged));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The issuer metadata document that names `jwks_uri`: OIDC Discovery 1.0 appends
 * `/.well-known/openid-configuration` to the issuer; OpenID Shared Signals Framework 1.0 section 7.2
 * inserts `/.well-known/ssf-configuration` between the issuer's host and its path.
 */
export type IssuerMetadataDocument = 'openid-configuration' | 'ssf-configuration';

function discoveryUrlOf(issuer: URL, normalizedIssuer: string, metadata: IssuerMetadataDocument) {
  return metadata === 'openid-configuration'
    ? `${normalizedIssuer}/.well-known/openid-configuration`
    : `${issuer.origin}/.well-known/ssf-configuration${issuer.pathname.replace(/\/+$/, '')}`;
}

export type IssuerJwksResult = {
  jwks: JwksDocument;
  /**
   * The issuer exactly as the metadata document spells it (host case, `:443`, trailing slash). It
   * always names the same URL as the requested issuer.
   */
  issuer: string;
  /** True only when this call fetched fresh keys from the network. */
  refreshed: boolean;
};

/** OIDC Discovery 1.0 section 4.3 and RFC 8414 section 3.3: the document must name its issuer. */
function declaredIssuer(discovery: Record<string, unknown>, normalizedIssuer: string): string {
  const { issuer } = discovery;
  if (typeof issuer !== 'string') throw new Error('OIDC discovery document missing issuer');
  if (isAllowedOidcHttpsUrl(issuer)?.toString().replace(/\/+$/, '') !== normalizedIssuer) {
    throw new Error('OIDC discovery issuer does not match the trusted issuer');
  }
  return issuer;
}

function classifyIssuerJwksError(error: unknown): {
  kind: 'refused' | 'retryable';
  reason: string;
} {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('refused redirect')) return { kind: 'refused', reason: message };
  const status = /HTTP (\d+)/.exec(message);
  if (status !== null) {
    const code = Number(status[1]);
    return {
      kind: code === 429 || code >= 500 ? 'retryable' : 'refused',
      reason: message,
    };
  }
  if (
    message.includes('missing issuer') ||
    message.includes('does not match') ||
    message.includes('missing jwks_uri') ||
    message.includes('public HTTPS URL') ||
    message.includes('missing keys array')
  ) {
    return { kind: 'refused', reason: message };
  }
  return { kind: 'retryable', reason: message || 'oidc_jwks_fetch_failed' };
}

export async function fetchIssuerJwksWithStatus(
  issuer: string,
  options: {
    fetcher?: typeof fetch;
    now?: () => number;
    forceRefresh?: boolean;
    metadata?: IssuerMetadataDocument;
  } = {}
): Promise<IssuerJwksResult> {
  const parsedIssuer = isAllowedOidcHttpsUrl(issuer);
  if (!parsedIssuer) {
    throw new Error('OIDC issuer must be a public HTTPS URL');
  }
  const normalizedIssuer = parsedIssuer.toString().replace(/\/+$/, '');
  const metadata = options.metadata ?? 'openid-configuration';
  const discoveryUrl = discoveryUrlOf(parsedIssuer, normalizedIssuer, metadata);
  const now = options.now ?? Date.now;
  const fetcher = options.fetcher ?? fetch;

  const currentNow = now();
  // Every cache is keyed by the discovery URL, so an issuer's two documents never share a slot.
  const entry = getJwksCacheEntry(discoveryUrl);
  const canForceRefresh = options.forceRefresh === true && forcedRefreshAllowed(entry, currentNow);

  if (!canForceRefresh) {
    if (hasFreshJwksKeys(entry, currentNow)) {
      console.info(
        JSON.stringify({ event: 'oidc_jwks_cache', outcome: 'hit', issuer: normalizedIssuer })
      );
      return {
        jwks: { keys: entry.keys as unknown as JwkKey[] },
        issuer: entry.issuer ?? normalizedIssuer,
        refreshed: false,
      };
    }
    if (hasActiveJwksFailure(entry, currentNow)) {
      console.info(
        JSON.stringify({
          event: 'oidc_jwks_cache',
          outcome: 'negative_hit',
          issuer: normalizedIssuer,
        })
      );
      throw new Error('OIDC issuer temporarily unavailable (cached failure)');
    }
    console.info(
      JSON.stringify({ event: 'oidc_jwks_cache', outcome: 'miss', issuer: normalizedIssuer })
    );
  } else if (hasActiveJwksFailure(entry, currentNow)) {
    console.info(
      JSON.stringify({
        event: 'oidc_jwks_cache',
        outcome: 'negative_hit',
        issuer: normalizedIssuer,
      })
    );
    throw new Error('OIDC issuer temporarily unavailable (cached failure)');
  } else {
    console.info(
      JSON.stringify({
        event: 'oidc_jwks_cache',
        outcome: 'force_refresh',
        issuer: normalizedIssuer,
      })
    );
  }

  const attempt = beginJwksFetch(entry, canForceRefresh, currentNow);
  let declared: string;
  let jwks: JwksDocument;
  try {
    const discovery = (await fetchBoundedJson(discoveryUrl, fetcher)) as Record<string, unknown>;
    declared = declaredIssuer(discovery ?? {}, normalizedIssuer);
    if (typeof discovery.jwks_uri !== 'string') {
      throw new Error('OIDC discovery document missing jwks_uri');
    }
    const parsedJwksUri = isAllowedOidcJwksUrl(discovery.jwks_uri);
    if (!parsedJwksUri) {
      throw new Error('OIDC jwks_uri must be a public HTTPS URL');
    }

    const rawJwks = (await fetchBoundedJson(parsedJwksUri.toString(), fetcher)) as Record<
      string,
      unknown
    >;
    if (!Array.isArray(rawJwks?.keys)) {
      throw new Error('OIDC JWKS document missing keys array');
    }
    jwks = {
      keys: rawJwks.keys.filter(
        (k): k is JwkKey =>
          typeof k === 'object' && k !== null && typeof (k as JwkKey).kty === 'string'
      ),
    };
  } catch (err) {
    applyJwksFailure(attempt, classifyIssuerJwksError(err), currentNow);
    throw err;
  }

  const applied = applyJwksSuccess(attempt, jwks.keys as unknown as Record<string, unknown>[], {
    at: currentNow,
    issuer: declared,
  });
  if (!applied.applied) {
    if (hasFreshJwksKeys(entry, currentNow)) {
      return {
        jwks: { keys: entry.keys as unknown as JwkKey[] },
        issuer: entry.issuer ?? declared,
        refreshed: false,
      };
    }
    if (hasActiveJwksFailure(entry, currentNow)) {
      throw new Error('OIDC issuer temporarily unavailable (cached failure)');
    }
    return { jwks, issuer: declared, refreshed: true };
  }
  return {
    jwks: { keys: entry.keys as unknown as JwkKey[] },
    issuer: entry.issuer ?? declared,
    refreshed: true,
  };
}
