import {
  GITHUB_APP_JWT_BACKDATE_SECONDS as BACKDATE_SECONDS,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS as TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  GithubAppPermissionMapSchema,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  isOrganizationOnlyGithubAppPermissions,
  stsGithubAppRelayInstallationByClientId,
  type GithubAppPermissionLevel,
  type StsGithubAppRelayInstallationName,
} from '@kilocode/sts-contracts';

const STS_INSTALLATION_PATH = `${STS_GITHUB_APP_RELAY.prefix}/orgs/${STS_GITHUB_APP_RELAY.owner}/installation`;
const STS_REVOKE_PATH = `${STS_GITHUB_APP_RELAY.prefix}/installation/token`;

/** The relay mint path for one installation, pinned to its installation id. */
function stsAccessTokensPath(name: StsGithubAppRelayInstallationName): string {
  return `${STS_GITHUB_APP_RELAY.prefix}/app/installations/${STS_GITHUB_APP_RELAY_INSTALLATIONS[name].installationId}/access_tokens`;
}

const GITHUB_API_VERSION = '2022-11-28';
const CLOCK_SKEW_SECONDS = 5;
const MAX_EXPIRY_MS = (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + TOLERANCE_SECONDS) * 1000;
const MAX_AUTHORIZATION_LENGTH = 4096;
const MAX_TOKEN_LENGTH = 2048;
const MAX_INSTALLATION_REPLY_BYTES = 32 * 1024;
/** GitHub returns full repository objects; 32 repositories can reach ~200 KiB. */
const MAX_ACCESS_TOKEN_REPLY_BYTES = 512 * 1024;
const MAX_ERROR_REPLY_BYTES = 4 * 1024;
const MAX_ERROR_MESSAGE_LENGTH = 512;
/** Independent bound for compensating revocation so caller aborts and POST deadlines cannot cancel it. */
const REVOKE_TIMEOUT_MS = 10_000;

export const MAX_STS_MINT_BODY_BYTES = 4 * 1024;

const BARE_REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_TOKEN_VALUE = /^[A-Za-z0-9._~+/-]+=*$/;
const GITHUB_INSTALLATION_AUTH = /^(?:Bearer|token) +[A-Za-z0-9._~+/-]+=*$/i;
const ISO_UTC_DATETIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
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
 * same installation (`stsAppAssertionInstallation`), so one App's key can never mint for another.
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
 * The installation an App JWT assertion names by its `iss` client id, or null when STS signs for
 * no such App. Shape only: GitHub verifies the signature.
 */
export function stsAppAssertionInstallation(
  authorization: string | null
): StsGithubAppRelayInstallationName | null {
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return null;
  const jwt = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(authorization);
  if (jwt === null) return null;
  try {
    const claims: unknown = parseJwtPart(jwt[2]);
    if (typeof claims !== 'object' || claims === null || !('iss' in claims)) return null;
    const iss: unknown = Reflect.get(claims, 'iss');
    if (typeof iss !== 'string') return null;
    return stsGithubAppRelayInstallationByClientId(iss)?.name ?? null;
  } catch {
    return null;
  }
}

/** Shape and lifetime check for an STS App JWT; GitHub verifies the signature. */
export function isStsAppAssertion(
  authorization: string | null,
  now: number
): authorization is string {
  if (authorization === null || authorization.length > MAX_AUTHORIZATION_LENGTH) return false;
  const jwt = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/.exec(authorization);
  if (jwt === null) return false;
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
      stsGithubAppRelayInstallationByClientId(claims.iss) === null ||
      !('iat' in claims) ||
      !('exp' in claims) ||
      Object.keys(claims).length !== 3
    ) {
      return false;
    }
    const { iat, exp } = claims;
    const nowSeconds = Math.floor(now / 1000);
    return (
      typeof iat === 'number' &&
      Number.isSafeInteger(iat) &&
      iat <= nowSeconds + CLOCK_SKEW_SECONDS &&
      typeof exp === 'number' &&
      Number.isSafeInteger(exp) &&
      exp > nowSeconds &&
      exp <= nowSeconds + STS_GITHUB_APP_RELAY.assertionLifetimeSeconds + CLOCK_SKEW_SECONDS &&
      exp - iat <= BACKDATE_SECONDS + STS_GITHUB_APP_RELAY.assertionLifetimeSeconds
    );
  } catch {
    return false;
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
  if (!Array.isArray(rawRepos) || rawRepos.length === 0 || rawRepos.length > 32) {
    return { ok: false };
  }
  const repositories: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawRepos) {
    if (
      typeof entry !== 'string' ||
      !BARE_REPO_NAME.test(entry) ||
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
  | { ok: false; reason: 'empty' | 'too_large' | 'aborted' | 'stream_error' | 'invalid_json' };

function readFailureReason(error: unknown, signal: AbortSignal): 'aborted' | 'stream_error' {
  if (
    signal.aborted ||
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
  ) {
    return 'aborted';
  }
  return 'stream_error';
}

async function readBoundedJson(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal
): Promise<BoundedJsonRead> {
  if (body === null) return { ok: false, reason: 'empty' };
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let bytes = 0;
  let text = '';
  let complete = false;
  try {
    if (signal.aborted) return { ok: false, reason: 'aborted' };
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        return { ok: false, reason: readFailureReason(error, signal) };
      }
      if (chunk.done) {
        complete = true;
        if (bytes === 0) return { ok: false, reason: 'empty' };
        let finalText: string;
        try {
          finalText = text + decoder.decode();
        } catch {
          return { ok: false, reason: 'invalid_json' };
        }
        try {
          return { ok: true, value: JSON.parse(finalText) };
        } catch {
          return { ok: false, reason: 'invalid_json' };
        }
      }
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) return { ok: false, reason: 'too_large' };
      try {
        text += decoder.decode(chunk.value, { stream: true });
      } catch {
        return { ok: false, reason: 'invalid_json' };
      }
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

type ValidatedInstallationReply = {
  id: number;
  app_slug: string;
  account: { login: string };
};

function validateInstallationReply(
  value: unknown,
  expected: StsGithubAppRelayInstallationName
): ValidatedInstallationReply | null {
  const pinned = STS_GITHUB_APP_RELAY_INSTALLATIONS[expected];
  if (typeof value !== 'object' || value === null) return null;
  const id: unknown = Reflect.get(value, 'id');
  const appSlug: unknown = Reflect.get(value, 'app_slug');
  const account: unknown = Reflect.get(value, 'account');
  if (
    id !== pinned.installationId ||
    appSlug !== pinned.appSlug ||
    typeof account !== 'object' ||
    account === null ||
    Reflect.get(account, 'login') !== pinned.owner
  ) {
    return null;
  }
  return {
    id: pinned.installationId,
    app_slug: pinned.appSlug,
    account: { login: pinned.owner },
  };
}

type ValidatedAccessTokenReply = {
  token: string;
  expires_at: string;
  permissions: Record<string, GithubAppPermissionLevel>;
  repositories?: { full_name: string }[];
  repository_selection: 'selected' | 'all';
};

export type AccessTokenValidationFailureCheck =
  | 'invalid_json'
  | 'installation_unmapped'
  | 'not_object'
  | 'missing_token'
  | 'invalid_expiry'
  | 'selection_not_selected'
  | 'repositories_missing'
  | 'repositories_mismatch'
  | 'permissions_invalid'
  | 'extra_permission'
  | 'permission_level_mismatch'
  | 'missing_permission';

export type UpstreamRepositorySelection = 'selected' | 'all' | 'absent' | 'other';

/** Non-secret diagnostic summary for an unverified GitHub access-token reply. */
export type AccessTokenValidationDetail = {
  check: AccessTokenValidationFailureCheck;
  selection: UpstreamRepositorySelection;
  reposCount: number | null;
  hasMetadataRead: boolean;
  permissionCount: number | null;
};

type AccessTokenReplyShape = Omit<AccessTokenValidationDetail, 'check'>;

function summarizeAccessTokenReplyShape(value: unknown): AccessTokenReplyShape {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      selection: 'absent',
      reposCount: null,
      hasMetadataRead: false,
      permissionCount: null,
    };
  }
  const rawSelection: unknown = Reflect.get(value, 'repository_selection');
  const selection: UpstreamRepositorySelection =
    rawSelection === 'selected'
      ? 'selected'
      : rawSelection === 'all'
        ? 'all'
        : rawSelection === undefined
          ? 'absent'
          : 'other';
  const rawRepos: unknown = Reflect.get(value, 'repositories');
  const reposCount = Array.isArray(rawRepos) ? rawRepos.length : null;
  const rawPermissions: unknown = Reflect.get(value, 'permissions');
  const permsObj =
    typeof rawPermissions === 'object' && rawPermissions !== null && !Array.isArray(rawPermissions)
      ? rawPermissions
      : null;
  const hasMetadataRead =
    permsObj !== null &&
    Object.hasOwn(permsObj, 'metadata') &&
    Reflect.get(permsObj, 'metadata') === 'read';
  const permissionCount = permsObj === null ? null : Object.keys(permsObj).length;
  return { selection, reposCount, hasMetadataRead, permissionCount };
}

function extractUnverifiedToken(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return null;
  const token: unknown = Reflect.get(value, 'token');
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    return null;
  }
  return GITHUB_TOKEN_VALUE.test(token) ? token : null;
}

function validateAccessTokenReply(
  value: unknown,
  requestedRepos: readonly string[],
  requestedPermissions: Readonly<Record<string, GithubAppPermissionLevel>>,
  now: number,
  owner: string
):
  | { ok: true; reply: ValidatedAccessTokenReply }
  | { ok: false; unverifiedToken: string | null; detail: AccessTokenValidationDetail } {
  const shape = summarizeAccessTokenReplyShape(value);
  const unverifiedToken = extractUnverifiedToken(value);
  const fail = (check: AccessTokenValidationFailureCheck) => ({
    ok: false as const,
    unverifiedToken,
    detail: { check, ...shape },
  });
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('not_object');
  }
  if (unverifiedToken === null) {
    return fail('missing_token');
  }
  const expiresAtRaw: unknown = Reflect.get(value, 'expires_at');
  const selection: unknown = Reflect.get(value, 'repository_selection');
  const rawRepos: unknown = Reflect.get(value, 'repositories');
  const rawPermissions: unknown = Reflect.get(value, 'permissions');
  if (typeof expiresAtRaw !== 'string' || !ISO_UTC_DATETIME.test(expiresAtRaw)) {
    return fail('invalid_expiry');
  }
  const expiresAt = Date.parse(expiresAtRaw);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + MAX_EXPIRY_MS) {
    return fail('invalid_expiry');
  }
  if (new Date(expiresAt).toISOString().slice(0, 19) !== expiresAtRaw.slice(0, 19)) {
    return fail('invalid_expiry');
  }
  if (
    typeof rawPermissions !== 'object' ||
    rawPermissions === null ||
    Array.isArray(rawPermissions)
  ) {
    return fail('permissions_invalid');
  }

  const orgOnly = isOrganizationOnlyGithubAppPermissions(requestedPermissions);
  const hasReturnedRepos = Array.isArray(rawRepos) && rawRepos.length > 0;
  // GitHub omits `repositories` and grants no implicit `metadata: read` when only organization
  // permissions are requested. Any repository permission (including `metadata: read`) remains
  // forbidden when `repositories` is absent or empty.
  const isOrgOnlyUnscoped = orgOnly && !hasReturnedRepos;

  const permissions: Record<string, GithubAppPermissionLevel> = {};
  for (const name of Object.keys(rawPermissions)) {
    const level: unknown = Reflect.get(rawPermissions, name);
    if (level !== 'read' && level !== 'write') return fail('permissions_invalid');
    if (!isOrgOnlyUnscoped && name === 'metadata' && level === 'read') {
      permissions[name] = level;
      continue;
    }
    if (!Object.hasOwn(requestedPermissions, name)) return fail('extra_permission');
    if (requestedPermissions[name] !== level) return fail('permission_level_mismatch');
    permissions[name] = level;
  }
  for (const [name, level] of Object.entries(requestedPermissions)) {
    if (!Object.hasOwn(permissions, name) || permissions[name] !== level) {
      return fail('missing_permission');
    }
  }

  if (isOrgOnlyUnscoped) {
    if (rawRepos !== undefined && !Array.isArray(rawRepos)) {
      return fail('repositories_mismatch');
    }
    if (selection !== 'selected' && selection !== 'all') {
      return fail('selection_not_selected');
    }
    return {
      ok: true,
      reply: {
        token: unverifiedToken,
        expires_at: expiresAtRaw,
        permissions,
        ...(Array.isArray(rawRepos) ? { repositories: [] } : {}),
        repository_selection: selection,
      },
    };
  }

  if (selection !== 'selected') {
    return fail('selection_not_selected');
  }
  if (!Array.isArray(rawRepos)) {
    return fail('repositories_missing');
  }

  const expectedRepos = new Set(requestedRepos.map(name => `${owner}/${name}`.toLowerCase()));
  const repositories: { full_name: string }[] = [];
  const seenRepos = new Set<string>();
  for (const entry of rawRepos) {
    if (typeof entry !== 'object' || entry === null) return fail('repositories_mismatch');
    const fullName: unknown = Reflect.get(entry, 'full_name');
    if (typeof fullName !== 'string' || fullName.length === 0) {
      return fail('repositories_mismatch');
    }
    const lower = fullName.toLowerCase();
    if (!expectedRepos.has(lower) || seenRepos.has(lower)) {
      return fail('repositories_mismatch');
    }
    seenRepos.add(lower);
    repositories.push({ full_name: fullName });
  }
  if (repositories.length !== expectedRepos.size) return fail('repositories_mismatch');

  return {
    ok: true,
    reply: {
      token: unverifiedToken,
      expires_at: expiresAtRaw,
      permissions,
      repositories,
      repository_selection: 'selected',
    },
  };
}

function relayErrorResponse(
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

async function revokeUnverifiedToken(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  githubOrigin: string,
  token: string
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    if (!controller.signal.aborted) controller.abort(new Error('revoke_deadline'));
  }, REVOKE_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${githubOrigin}/installation/token`, {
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
    await cancelUpstreamBody(response);
  } catch {
    // Best-effort revocation; the token expires within the hour and is never returned.
  } finally {
    clearTimeout(timeout);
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
  mintRequest: Extract<ParsedAccessTokensRequest, { ok: true }> | null;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  signal: AbortSignal;
  now: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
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
    const expected = stsAppAssertionInstallation(githubAuthorization);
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
        unverifiedToken: null,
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
          unverifiedToken: extractUnverifiedToken(parsed.value),
          detail: {
            check: 'installation_unmapped' as const,
            ...summarizeAccessTokenReplyShape(parsed.value),
          },
        }
      : validateAccessTokenReply(
          parsed.value,
          mintRequest.repositories,
          mintRequest.permissions,
          now(),
          pinned.owner
        );
  if (!validated.ok) {
    if (validated.unverifiedToken !== null) {
      // The 502 does not depend on revocation; keep the in-flight slot and response off the
      // compensation path while its independent deadline still bounds the attempt.
      const revocation = revokeUnverifiedToken(
        options.fetch,
        githubOrigin,
        validated.unverifiedToken
      ).catch(() => undefined);
      options.waitUntil?.(revocation);
    }
    return {
      response: relayErrorResponse(502, 'upstream_unavailable', 'upstream_invalid_response'),
      reason: 'sts_upstream_invalid_response',
      detail: validated.detail,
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
