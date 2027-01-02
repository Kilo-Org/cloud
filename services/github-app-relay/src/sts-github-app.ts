import {
  GITHUB_API_VERSION,
  GITHUB_APP_JWT_BACKDATE_SECONDS as BACKDATE_SECONDS,
  GITHUB_APP_TOKEN_MAX_REPOSITORIES,
  GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES,
  GITHUB_BARE_REPOSITORY_NAME_REGEX,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  GithubAppPermissionMapSchema,
  GithubInstallationReplySchema,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  extractUnverifiedGithubAccessToken,
  stsGithubAppRelayInstallationByClientId,
  summarizeGithubAccessTokenReplyShape,
  validateGithubAccessTokenReply,
  type AccessTokenValidationDetail,
  type GithubAppPermissionLevel,
  type GithubRelayedInstallationReply,
  type StsGithubAppRelayInstallationName,
} from '@kilocode/sts-contracts';

export type {
  AccessTokenValidationDetail,
  AccessTokenValidationFailureCheck,
  UpstreamRepositorySelection,
} from '@kilocode/sts-contracts';

const STS_INSTALLATION_PATH = `${STS_GITHUB_APP_RELAY.prefix}/orgs/${STS_GITHUB_APP_RELAY.owner}/installation`;
const STS_REVOKE_PATH = `${STS_GITHUB_APP_RELAY.prefix}/installation/token`;

/** The relay mint path for one installation, pinned to its installation id. */
function stsAccessTokensPath(name: StsGithubAppRelayInstallationName): string {
  return `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY_INSTALLATIONS[name].installationId}/access_tokens`;
}

const CLOCK_SKEW_SECONDS = 5;
const MAX_AUTHORIZATION_LENGTH = 4096;
const MAX_INSTALLATION_REPLY_BYTES = 32 * 1024;
/** GitHub returns full repository objects; 32 repositories can reach ~200 KiB. */
const MAX_ACCESS_TOKEN_REPLY_BYTES = 512 * 1024;
const MAX_ERROR_REPLY_BYTES = 4 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 512;
/** Independent bound for compensating revocation so caller aborts and POST deadlines cannot cancel it. */
const REVOKE_TIMEOUT_MS = 10_000;
const REVOKE_MAX_ATTEMPTS = 3;
const REVOKE_ATTEMPT_TIMEOUT_MS = 3_000;
const REVOKE_BACKOFF_BASE_MS = 100;
const HTTP_DATE_PATTERNS = [
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/,
];

export const MAX_STS_MINT_BODY_BYTES = GITHUB_APP_TOKEN_MINT_BODY_MAX_BYTES;
const GITHUB_INSTALLATION_AUTH = /^(?:Bearer|token) +[A-Za-z0-9._~+/-]+=*$/i;
const RETRY_AFTER_SECONDS = /^[0-9]{1,6}$/;
const PASSTHROUGH_ERROR_STATUSES = new Set([401, 403, 404, 422, 429]);
const REVOKE_PASSTHROUGH_STATUSES = new Set([401, 403, 404, 429]);

/** Thrown by a request body reader when the body exceeds the caller's byte cap. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('body_too_large');
    this.name = 'BodyTooLargeError';
  }
}

export type StsGithubAppRoute = {
  name: 'sts-installation' | 'sts-access-tokens' | 'sts-revoke';
  method: 'GET' | 'POST' | 'DELETE';
  upstreamPath: string;
  /**
   * The installation a mint is pinned to. Null on the lookup and revoke routes: the lookup's
   * App is the JWT's `iss`, and revocation authenticates with the token itself.
   */
  installationName: StsGithubAppRelayInstallationName | null;
};

export type StsTargetMatch =
  | { matched: false }
  | { matched: true; allowed: false }
  | { matched: true; allowed: true; route: StsGithubAppRoute };

/**
 * Exact allow-list for STS's GitHub App calls: no query string, no dot segments, no other
 * organization or installation id. A mint path pins its installation; the App JWT must name that
 * same installation (`validateStsAppAssertion`), so one App's key can never mint for another.
 */
export function matchStsGithubAppTarget(target: string): StsTargetMatch {
  const { prefix, owner } = STS_GITHUB_APP_RELAY;
  if (
    target !== prefix &&
    !target.startsWith(`${prefix}/`) &&
    !target.startsWith(`${prefix}?`) &&
    !target.startsWith(`${prefix}#`)
  ) {
    return { matched: false };
  }
  if (target === STS_INSTALLATION_PATH) {
    return {
      matched: true,
      allowed: true,
      route: {
        name: 'sts-installation',
        method: 'GET',
        upstreamPath: `/orgs/${owner}/installation`,
        installationName: null,
      },
    };
  }
  for (const name of Object.keys(STS_GITHUB_APP_RELAY_INSTALLATIONS) as [
    StsGithubAppRelayInstallationName,
    ...StsGithubAppRelayInstallationName[],
  ]) {
    if (target === stsAccessTokensPath(name)) {
      return {
        matched: true,
        allowed: true,
        route: {
          name: 'sts-access-tokens',
          method: 'POST',
          upstreamPath: `/app/installations/${STS_GITHUB_APP_RELAY_INSTALLATIONS[name].installationId}/access_tokens`,
          installationName: name,
        },
      };
    }
  }
  if (target === STS_REVOKE_PATH) {
    return {
      matched: true,
      allowed: true,
      route: {
        name: 'sts-revoke',
        method: 'DELETE',
        upstreamPath: '/installation/token',
        installationName: null,
      },
    };
  }
  return { matched: true, allowed: false };
}

function parseJwtPart(part: string): unknown {
  return JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
}

/**
 * Validates an STS App JWT assertion's shape and lifetime and resolves the installation its `iss`
 * client id names, or null when invalid or STS signs for no such App. GitHub verifies the
 * signature.
 */
export function validateStsAppAssertion(
  authorization: string | null,
  now: number
): StsGithubAppRelayInstallationName | null {
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return null;
  const jwt = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(authorization);
  if (jwt === null) return null;
  try {
    const header = parseJwtPart(jwt[1]);
    const claims = parseJwtPart(jwt[2]);
    if (
      typeof header !== 'object' ||
      header === null ||
      !('alg' in header) ||
      header.alg !== 'RS256' ||
      !('typ' in header) ||
      header.typ !== 'JWT' ||
      Object.keys(header).length !== 2 ||
      typeof claims !== 'object' ||
      claims === null ||
      !('iss' in claims) ||
      typeof claims.iss !== 'string' ||
      !('iat' in claims) ||
      !('exp' in claims) ||
      Object.keys(claims).length !== 3
    ) {
      return null;
    }
    const installation = stsGithubAppRelayInstallationByClientId(claims.iss)?.name ?? null;
    if (installation === null) return null;
    const { iat, exp } = claims;
    const nowSeconds = Math.floor(now / 1000);
    if (
      typeof iat !== 'number' ||
      !Number.isSafeInteger(iat) ||
      iat > nowSeconds + CLOCK_SKEW_SECONDS ||
      typeof exp !== 'number' ||
      !Number.isSafeInteger(exp) ||
      exp <= nowSeconds ||
      exp > nowSeconds + STS_GITHUB_APP_RELAY.assertionLifetimeSeconds + CLOCK_SKEW_SECONDS ||
      exp - iat > BACKDATE_SECONDS + STS_GITHUB_APP_RELAY.assertionLifetimeSeconds
    ) {
      return null;
    }
    return installation;
  } catch {
    return null;
  }
}

export function isGithubInstallationAuthorization(
  authorization: string | null
): authorization is string {
  return (
    authorization !== null &&
    authorization.length <= MAX_AUTHORIZATION_LENGTH &&
    GITHUB_INSTALLATION_AUTH.test(authorization)
  );
}

export type ParsedAccessTokensRequest =
  | {
      ok: true;
      repositories: string[];
      permissions: Record<string, GithubAppPermissionLevel>;
      serialized: string;
    }
  | { ok: false };

/** Validates and re-serializes an access-token mint body: explicit bare repositories and permissions only. */
export function parseStsAccessTokensBody(bytes: Uint8Array): ParsedAccessTokensRequest {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_STS_MINT_BODY_BYTES) return { ok: false };
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes));
  } catch {
    return { ok: false };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false };
  const keys = Object.keys(raw);
  if (
    keys.length !== 2 ||
    !Object.hasOwn(raw, 'repositories') ||
    !Object.hasOwn(raw, 'permissions')
  ) {
    return { ok: false };
  }
  const rawRepos: unknown = Reflect.get(raw, 'repositories');
  if (
    !Array.isArray(rawRepos) ||
    rawRepos.length === 0 ||
    rawRepos.length > GITHUB_APP_TOKEN_MAX_REPOSITORIES
  ) {
    return { ok: false };
  }
  const repositories: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawRepos) {
    if (
      typeof entry !== 'string' ||
      !GITHUB_BARE_REPOSITORY_NAME_REGEX.test(entry) ||
      entry === '.' ||
      entry === '..'
    ) {
      return { ok: false };
    }
    const lower = entry.toLowerCase();
    if (seen.has(lower)) return { ok: false };
    seen.add(lower);
    repositories.push(entry);
  }
  const parsedPermissions = GithubAppPermissionMapSchema.safeParse(Reflect.get(raw, 'permissions'));
  if (!parsedPermissions.success) return { ok: false };
  const permissions: Record<string, GithubAppPermissionLevel> = {};
  for (const [name, level] of Object.entries(parsedPermissions.data)) {
    if (level !== undefined) permissions[name] = level;
  }
  return {
    ok: true,
    repositories,
    permissions,
    serialized: JSON.stringify({ repositories, permissions }),
  };
}

type BoundedJsonRead =
  | { ok: true; value: unknown }
  | {
      ok: false;
      reason: 'empty' | 'too_large' | 'aborted' | 'stream_error' | 'invalid_json';
      partialText: string;
    };

function readFailureReason(error: unknown, signal: AbortSignal): 'aborted' | 'stream_error' {
  if (
    signal.aborted ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  ) {
    return 'aborted';
  }
  return 'stream_error';
}

function skipJsonWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') break;
    i += 1;
  }
  return i;
}

function isHexDigit(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/** Returns the index just past a complete JSON string starting at start, or -1. */
function readJsonStringEnd(text: string, start: number): number {
  if (text[start] !== '"') return -1;
  let i = start + 1;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x22) return i + 1;
    if (code < 0x20) return -1;
    if (code === 0x5c) {
      i += 1;
      if (i >= text.length) return -1;
      const escape = text[i];
      if (escape === 'u') {
        if (i + 4 >= text.length) return -1;
        for (let j = i + 1; j <= i + 4; j += 1) {
          if (!isHexDigit(text[j])) return -1;
        }
        i += 5;
        continue;
      }
      if (
        escape !== '"' &&
        escape !== '\\' &&
        escape !== '/' &&
        escape !== 'b' &&
        escape !== 'f' &&
        escape !== 'n' &&
        escape !== 'r' &&
        escape !== 't'
      ) {
        return -1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Skips one complete JSON value starting at start, or returns -1 if truncated/malformed. */
function skipPartialJsonValue(text: string, start: number): number {
  let i = skipJsonWhitespace(text, start);
  if (i >= text.length) return -1;
  const first = text[i];
  if (first === '"') return readJsonStringEnd(text, i);
  if (first === '{' || first === '[') {
    const stack: string[] = [first === '{' ? '}' : ']'];
    i += 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        const end = readJsonStringEnd(text, i);
        if (end < 0) return -1;
        i = end;
        continue;
      }
      if (ch === '{' || ch === '[') {
        stack.push(ch === '{' ? '}' : ']');
        i += 1;
        continue;
      }
      if (ch === '}' || ch === ']') {
        if (stack.pop() !== ch) return -1;
        i += 1;
        if (stack.length === 0) return i;
        continue;
      }
      i += 1;
    }
    return -1;
  }
  let end = i;
  while (end < text.length) {
    const ch = text[end];
    if (
      ch === ' ' ||
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      ch === ',' ||
      ch === '}' ||
      ch === ']'
    ) {
      break;
    }
    end += 1;
  }
  if (end === i) return -1;
  try {
    JSON.parse(text.slice(i, end));
  } catch {
    return -1;
  }
  return end;
}

/**
 * Extracts a syntactically complete top-level JSON string `token` from a bounded partial body.
 * Nested objects/arrays and truncated string literals never yield a token.
 */
function extractPartialGithubAccessToken(partialText: string): string | null {
  let i = skipJsonWhitespace(partialText, 0);
  if (partialText[i] !== '{') return null;
  i = skipJsonWhitespace(partialText, i + 1);
  while (i < partialText.length) {
    if (partialText[i] === '}') return null;
    if (partialText[i] !== '"') return null;
    const keyEnd = readJsonStringEnd(partialText, i);
    if (keyEnd < 0) return null;
    let key: unknown;
    try {
      key = JSON.parse(partialText.slice(i, keyEnd));
    } catch {
      return null;
    }
    i = skipJsonWhitespace(partialText, keyEnd);
    if (partialText[i] !== ':') return null;
    i = skipJsonWhitespace(partialText, i + 1);
    if (i >= partialText.length) return null;
    if (key === 'token') {
      if (partialText[i] !== '"') return null;
      const valueEnd = readJsonStringEnd(partialText, i);
      if (valueEnd < 0) return null;
      let token: unknown;
      try {
        token = JSON.parse(partialText.slice(i, valueEnd));
      } catch {
        return null;
      }
      return extractUnverifiedGithubAccessToken({ token });
    }
    const valueEnd = skipPartialJsonValue(partialText, i);
    if (valueEnd < 0) return null;
    i = skipJsonWhitespace(partialText, valueEnd);
    if (partialText[i] !== ',') return null;
    i = skipJsonWhitespace(partialText, i + 1);
  }
  return null;
}

async function readBoundedJson(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal
): Promise<BoundedJsonRead> {
  if (body === null) return { ok: false, reason: 'empty', partialText: '' };
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let text = '';
  let complete = false;
  try {
    if (signal.aborted) return { ok: false, reason: 'aborted', partialText: '' };
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        return { ok: false, reason: readFailureReason(error, signal), partialText: text };
      }
      if (chunk.done) {
        complete = true;
        if (bytes === 0) return { ok: false, reason: 'empty', partialText: text };
        let finalText: string;
        try {
          finalText = text + decoder.decode();
        } catch {
          return { ok: false, reason: 'invalid_json', partialText: text };
        }
        try {
          return { ok: true, value: JSON.parse(finalText) };
        } catch {
          return { ok: false, reason: 'invalid_json', partialText: finalText };
        }
      }
      const nextBytes = bytes + chunk.value.byteLength;
      if (nextBytes > maxBytes) {
        const remaining = Math.max(0, maxBytes - bytes);
        if (remaining > 0) {
          text += new TextDecoder('utf-8').decode(chunk.value.subarray(0, remaining));
        }
        return { ok: false, reason: 'too_large', partialText: text };
      }
      bytes = nextBytes;
      try {
        text += decoder.decode(chunk.value, { stream: true });
      } catch {
        text += new TextDecoder('utf-8').decode(chunk.value);
        return { ok: false, reason: 'invalid_json', partialText: text };
      }
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function validateInstallationReply(
  value: unknown,
  expected: StsGithubAppRelayInstallationName
): GithubRelayedInstallationReply | null {
  const pinned = STS_GITHUB_APP_RELAY_INSTALLATIONS[expected];
  const parsed = GithubInstallationReplySchema.safeParse(value);
  if (!parsed.success) return null;
  if (
    parsed.data.id !== pinned.installationId ||
    parsed.data.app_id !== pinned.appId ||
    parsed.data.app_slug !== pinned.appSlug ||
    parsed.data.account.login !== pinned.owner
  ) {
    return null;
  }
  return {
    id: pinned.installationId,
    app_slug: pinned.appSlug,
    account: { login: pinned.owner },
  };
}

export function relayErrorResponse(
  status: number,
  error: string,
  relayError: string,
  headers: Record<string, string> = {}
): Response {
  return Response.json(
    { error },
    {
      status,
      headers: {
        'cache-control': 'no-store',
        [GITHUB_RELAY_ERROR_HEADER]: relayError,
        ...headers,
      },
    }
  );
}

async function cancelUpstreamBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Errored or reset upstream streams reject cancellation; containment preserves relay framing.
  }
}

/**
 * Forwards a GitHub 4xx error status with at most its short string `message` and numeric
 * `Retry-After` so STS can classify causes such as `ip_allow_list` and `secondary_rate_limit`.
 * Never sets `GITHUB_RELAY_ERROR_HEADER` (which identifies relay-originated refusals). A body
 * read that fails due to a stream error, abort/timeout, or malformed JSON is not a clean refusal:
 * it becomes a relay 502 without upstream provenance so STS retries it as transient.
 */
async function forwardGithubError(
  upstream: Response,
  signal: AbortSignal
): Promise<{ response: Response; reason: string | null }> {
  const parsed = await readBoundedJson(upstream.body, MAX_ERROR_REPLY_BYTES, signal);
  if (
    !parsed.ok &&
    (parsed.reason === 'aborted' ||
      parsed.reason === 'stream_error' ||
      parsed.reason === 'invalid_json')
  ) {
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
      reason: 'upstream_unavailable',
    };
  }
  const headers: Record<string, string> = {
    'cache-control': 'no-store',
    [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE,
  };
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter !== null && RETRY_AFTER_SECONDS.test(retryAfter)) {
    headers['retry-after'] = retryAfter;
  }
  const message =
    parsed.ok &&
    typeof parsed.value === 'object' &&
    parsed.value !== null &&
    typeof Reflect.get(parsed.value, 'message') === 'string'
      ? (Reflect.get(parsed.value, 'message') as string).slice(0, MAX_ERROR_MESSAGE_LENGTH)
      : null;
  const response = Response.json(message === null ? {} : { message }, {
    status: upstream.status,
    headers,
  });
  return { response, reason: null };
}

export type RelayRevocationFailureLog = {
  event: 'github_app_relay_revocation_failure';
  attempts: number;
  status: number | null;
  reason: string;
  ms: number;
};

type ParsedRetryAfter = { kind: 'positive'; delayMs: number } | { kind: 'none' };

function parseRetryAfter(header: string | null, wallNowMs: number): ParsedRetryAfter {
  if (header === null) return { kind: 'none' };
  const value = header.trim();
  if (/^[0-9]+$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return { kind: 'positive', delayMs: Infinity };
    if (seconds <= 0) return { kind: 'none' };
    return { kind: 'positive', delayMs: seconds * 1000 };
  }
  if (HTTP_DATE_PATTERNS.some(pattern => pattern.test(value))) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > wallNowMs) {
      return { kind: 'positive', delayMs: parsed - wallNowMs };
    }
  }
  return { kind: 'none' };
}

/**
 * Ref'd on purpose: a compensating revocation sleeping between attempts must keep the event loop
 * alive so graceful-shutdown drain can wait for the bounded retry instead of exiting early.
 */
function sleep(ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return new Promise<void>(resolveSleep => {
    timer = setTimeout(() => {
      timer = undefined;
      resolveSleep();
    }, ms);
  }).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function isRetryableRevokeStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599 && status !== 501);
}

async function revokeUnverifiedToken(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  githubOrigin: string,
  token: string,
  onRevocationFailure?: (failure: RelayRevocationFailureLog) => void
): Promise<void> {
  const startedAt = performance.now();
  const deadline = startedAt + REVOKE_TIMEOUT_MS;
  let attempts = 0;
  let lastStatus: number | null = null;
  const fail = (reason: string, status: number | null): void => {
    onRevocationFailure?.({
      event: 'github_app_relay_revocation_failure',
      attempts,
      status,
      reason,
      ms: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  };

  for (let attempt = 1; attempt <= REVOKE_MAX_ATTEMPTS; attempt += 1) {
    const remainingBefore = deadline - performance.now();
    if (remainingBefore <= 0) {
      fail('revocation_deadline_exceeded', lastStatus);
      return;
    }
    attempts = attempt;
    const controller = new AbortController();
    let attemptTimedOut = false;
    const attemptTimer = setTimeout(
      () => {
        attemptTimedOut = true;
        if (!controller.signal.aborted) controller.abort(new Error('revoke_attempt_timeout'));
      },
      Math.min(REVOKE_ATTEMPT_TIMEOUT_MS, remainingBefore)
    );
    attemptTimer.unref();

    let response: Response | null = null;
    let fetchFailed = false;
    try {
      response = await fetchImpl(`${githubOrigin}/installation/token`, {
        method: 'DELETE',
        headers: {
          authorization: `token ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': GITHUB_API_VERSION,
          'user-agent': 'kilo-github-app-relay (sts)',
        },
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch {
      fetchFailed = true;
    } finally {
      clearTimeout(attemptTimer);
    }

    if (fetchFailed || response === null) {
      if (attempt === REVOKE_MAX_ATTEMPTS) {
        fail(attemptTimedOut ? 'attempt_timeout' : 'transport_error', null);
        return;
      }
      const remaining = deadline - performance.now();
      const backoff = REVOKE_BACKOFF_BASE_MS * 2 ** (attempt - 1);
      if (remaining <= 0 || backoff >= remaining) {
        fail('revocation_deadline_exceeded', null);
        return;
      }
      await sleep(backoff);
      continue;
    }

    const status = response.status;
    lastStatus = status;
    const retryAfterHeader = response.headers.get('retry-after');
    await cancelUpstreamBody(response);
    if (status === 204 || status === 401) return;

    const retryAfter = parseRetryAfter(retryAfterHeader, Date.now());
    const retryable =
      isRetryableRevokeStatus(status) || (status === 403 && retryAfter.kind === 'positive');
    if (!retryable) {
      fail('non_retryable_status', status);
      return;
    }
    if (attempt === REVOKE_MAX_ATTEMPTS) {
      fail('retry_attempts_exhausted', status);
      return;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      fail('revocation_deadline_exceeded', status);
      return;
    }
    let waitMs: number;
    if (retryAfter.kind === 'positive') {
      if (retryAfter.delayMs > remaining) {
        fail('retry_after_exceeds_deadline', status);
        return;
      }
      waitMs = retryAfter.delayMs;
    } else {
      waitMs = REVOKE_BACKOFF_BASE_MS * 2 ** (attempt - 1);
      if (waitMs >= remaining) {
        fail('revocation_deadline_exceeded', status);
        return;
      }
    }
    await sleep(waitMs);
  }
}

export type StsUpstreamResult = {
  response: Response;
  reason: string | null;
  detail?: AccessTokenValidationDetail;
};

export async function forwardStsGithubAppRequest(options: {
  route: StsGithubAppRoute;
  githubOrigin: string;
  githubAuthorization: string;
  /** The installation named by the already-validated App assertion; null on revoke. */
  appInstallationName: StsGithubAppRelayInstallationName | null;
  mintRequest: Extract<ParsedAccessTokensRequest, { ok: true }> | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  signal: AbortSignal;
  now: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  onRevocationFailure?: (failure: RelayRevocationFailureLog) => void;
}): Promise<StsUpstreamResult> {
  const { route, githubOrigin, githubAuthorization, mintRequest, signal, now } = options;
  const headers: Record<string, string> = {
    authorization: githubAuthorization,
    accept: 'application/vnd.github+json',
    'x-github-api-version': GITHUB_API_VERSION,
    'user-agent': 'kilo-github-app-relay (sts)',
  };
  if (mintRequest !== null) headers['content-type'] = 'application/json';

  let upstream: Response;
  try {
    upstream = await options.fetch(`${githubOrigin}${route.upstreamPath}`, {
      method: route.method,
      headers,
      body: mintRequest?.serialized,
      redirect: 'manual',
      signal,
    });
  } catch {
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
      reason: 'upstream_unavailable',
    };
  }

  if (route.name === 'sts-revoke') {
    // 403/429 revocations need GitHub's message and Retry-After to classify rate limits and
    // choose backoff; keep the same bounded forward as lookup and mint errors.
    if (upstream.status === 403 || upstream.status === 429) {
      return await forwardGithubError(upstream, signal);
    }
    await cancelUpstreamBody(upstream);
    if (upstream.status === 204 || REVOKE_PASSTHROUGH_STATUSES.has(upstream.status)) {
      return {
        response: new Response(null, {
          status: upstream.status,
          headers: {
            'cache-control': 'no-store',
            [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE,
          },
        }),
        reason: null,
      };
    }
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
      reason: 'upstream_unavailable',
    };
  }

  if (PASSTHROUGH_ERROR_STATUSES.has(upstream.status)) {
    return await forwardGithubError(upstream, signal);
  }

  if (route.name === 'sts-installation') {
    if (upstream.status !== 200) {
      await cancelUpstreamBody(upstream);
      return {
        response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
        reason: 'upstream_unavailable',
      };
    }
    const parsed = await readBoundedJson(upstream.body, MAX_INSTALLATION_REPLY_BYTES, signal);
    const expected = options.appInstallationName;
    const validated =
      parsed.ok && expected !== null ? validateInstallationReply(parsed.value, expected) : null;
    if (validated === null) {
      return {
        response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_invalid_response'),
        reason: 'sts_upstream_invalid_response',
      };
    }
    return {
      response: Response.json(validated, {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE,
        },
      }),
      reason: null,
    };
  }

  // route.name === 'sts-access-tokens'
  if (mintRequest === null || (upstream.status !== 200 && upstream.status !== 201)) {
    await cancelUpstreamBody(upstream);
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
      reason: 'upstream_unavailable',
    };
  }
  const parsed = await readBoundedJson(upstream.body, MAX_ACCESS_TOKEN_REPLY_BYTES, signal);
  const pinned =
    route.installationName === null
      ? null
      : STS_GITHUB_APP_RELAY_INSTALLATIONS[route.installationName];
  const validated = !parsed.ok
    ? {
        ok: false as const,
        unverifiedToken: extractPartialGithubAccessToken(parsed.partialText),
        detail: {
          check: 'invalid_json' as const,
          selection: 'absent' as const,
          reposCount: null,
          hasMetadataRead: false,
          permissionCount: null,
        },
      }
    : pinned === null
      ? {
          ok: false as const,
          unverifiedToken: extractUnverifiedGithubAccessToken(parsed.value),
          detail: {
            check: 'installation_unmapped' as const,
            ...summarizeGithubAccessTokenReplyShape(parsed.value),
          },
        }
      : validateGithubAccessTokenReply(parsed.value, {
          repositories: mintRequest.repositories.map(name => `${pinned.owner}/${name}`),
          permissions: mintRequest.permissions,
          now: now(),
        });
  const scheduleRevocation = (token: string): void => {
    // The 502 does not depend on revocation; keep the in-flight slot and response off the
    // compensation path while its independent deadline still bounds the attempt.
    const revocation = revokeUnverifiedToken(
      options.fetch,
      githubOrigin,
      token,
      options.onRevocationFailure
    ).catch(() => undefined);
    options.waitUntil?.(revocation);
  };
  if (!validated.ok) {
    if (validated.unverifiedToken !== null) scheduleRevocation(validated.unverifiedToken);
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_invalid_response'),
      reason: 'sts_upstream_invalid_response',
      detail: validated.detail,
    };
  }
  if (signal.aborted) {
    scheduleRevocation(validated.reply.token);
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_unavailable'),
      reason: 'upstream_unavailable',
    };
  }
  return {
    response: Response.json(validated.reply, {
      status: 201,
      headers: {
        'cache-control': 'no-store',
        [GITHUB_RELAY_UPSTREAM_HEADER]: GITHUB_RELAY_UPSTREAM_VALUE,
      },
    }),
    reason: null,
  };
}
