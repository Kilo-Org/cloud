import {
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  GITHUB_RELAY_ERROR_HEADER,
  GITHUB_RELAY_UPSTREAM_HEADER,
  GITHUB_RELAY_UPSTREAM_VALUE,
  isOrganizationOnlyGithubAppPermissions,
} from '@kilocode/sts-contracts';
import {
  classifyGitHubRateLimitPhrase,
  fetchWithTimeout,
  readBoundedBody,
} from '@kilocode/worker-utils';
import { z } from 'zod';
import { GITHUB_FETCH_TIMEOUT_MS } from '../constants';

/** https://docs.github.com/en/rest */
export const GITHUB_API_BASE = 'https://api.github.com';

/** Carries the STS service token to `services/github-app-relay`; `Authorization` stays GitHub's. */
export const RELAY_AUTHORIZATION_HEADER = 'Kilo-Relay-Authorization';

/** GitHub's API version header; the installation-token endpoints are stable under it. */
const GITHUB_API_VERSION = '2022-11-28';

/** GitHub's REST API refuses a request without a User-Agent; Workers add no default one. */
const GITHUB_USER_AGENT = 'kilo-sts';

/** Success bodies (an installation, a created token) are small; a larger one is not parsed. */
const SUCCESS_BODY_MAX_BYTES = 1024 * 1024;

/** Parses a success JSON body only up to the cap; throws on overflow or invalid JSON. */
async function readCappedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > SUCCESS_BODY_MAX_BYTES) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('github response body too large');
  }
  if (response.body === null) throw new Error('github response body missing');
  const read = await readBoundedBody(response.body, SUCCESS_BODY_MAX_BYTES);
  if (!read.ok) throw new Error('github response body could not be read');
  return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
}

/** Bounded error-body read used only to classify 403/429 causes; the raw body is discarded. */
const ERROR_BODY_MAX_BYTES = 4 * 1024;

const InstallationSchema = z.object({
  id: z.number().int().positive(),
  app_slug: z.string().min(1),
  account: z.object({ login: z.string().min(1) }),
});

const AccessTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime(),
  /** Always present in practice; a token whose answer omits it is unverified. */
  permissions: z.record(z.string(), z.enum(['read', 'write'])),
  /**
   * Present for repository-scoped tokens; omitted by GitHub when a token carries only
   * organization-level permissions (for example `members: read`) and zero repository permissions.
   */
  repositories: z.array(z.object({ full_name: z.string().min(1) })).optional(),
  repository_selection: z.enum(['all', 'selected']),
});

export type GithubInstallation = { installationId: number };

/**
 * Closed set of causes for a failed GitHub App request. A 403 or 429 is checked for a
 * secondary-limit message first. Any other 403 is reported as `forbidden` unless the response
 * identifies a narrower cause, and any other 429 is `rate_limit`. The response message is
 * classified and discarded.
 */
export type GithubAppTokenFailureCause =
  | 'rate_limit'
  | 'secondary_rate_limit'
  | 'installation_suspended'
  | 'ip_allow_list'
  | 'forbidden'
  | 'relay_refused'
  | 'transport'
  /** The mint budget ran out before the request could be sent; GitHub saw nothing. */
  | 'deadline'
  | 'invalid_response'
  | 'other';

export function classifyGithubFailure(
  status: number | undefined,
  message: string | undefined
): GithubAppTokenFailureCause {
  if (status !== 403 && status !== 429) return 'other';
  const text = message?.toLowerCase() ?? '';
  const signal = classifyGitHubRateLimitPhrase(text);
  if (signal === 'secondary_limit' || signal === 'abuse_detection') {
    return 'secondary_rate_limit';
  }
  if (status === 429) return 'rate_limit';
  if (text.includes('installation has been suspended')) return 'installation_suspended';
  if (text.includes('ip allow list')) return 'ip_allow_list';
  if (signal === 'primary_limit') return 'rate_limit';
  return 'forbidden';
}

/** A transient failure: STS may ask again, after `retryAfterMs` when GitHub named a wait. */
type GithubUnavailable = {
  status: 'unavailable';
  retryAfterMs: number | null;
  httpStatus: number | null;
  cause: GithubAppTokenFailureCause;
};

export type GithubInstallationLookup =
  /** The App is installed on the org, under this installation. */
  | { status: 'ok'; installation: GithubInstallation }
  /**
   * No installation of this App on the org, the key is for another App, or GitHub refused the
   * installation or egress IP: a non-transient setup fault.
   */
  | {
      status: 'not_configured';
      problem: string;
      httpStatus: number | null;
      cause: GithubAppTokenFailureCause;
    }
  | GithubUnavailable;

export type GithubInstallationToken = {
  token: string;
  expiresAt: number;
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
};

export type GithubTokenCreation =
  | { status: 'created'; token: GithubInstallationToken }
  /**
   * GitHub answered 4xx and made no token. `not_configured`: the key, installation, or egress
   * is wrong (401, non-rate-limit 403, or 404); `request_refused`: the installation does not cover
   * a repository or permission the policy names (422).
   */
  | {
      status: 'refused';
      reason: 'not_configured' | 'request_refused';
      httpStatus: number;
      cause: GithubAppTokenFailureCause;
    }
  /** `revoked`: whether GitHub took back the token the answer named (a token it cannot verify). */
  | { status: 'invalid_response'; problem: string; revoked: boolean }
  | GithubUnavailable;

export type GithubRelayAuth = {
  token: () => Promise<string | null>;
  invalidate: (token: string) => void;
};

export type GithubTokenRevocation =
  | { status: 'revoked' }
  | { status: 'already_revoked' }
  | {
      status: 'unavailable';
      retryAfterMs: number | null;
      httpStatus: number | null;
      cause: GithubAppTokenFailureCause;
    };

/** A 429 without a readable `Retry-After` still asks STS to wait this long. */
const RATE_LIMITED_DEFAULT_WAIT_MS = 60_000;

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  if (header !== null) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  }
  return response.status === 429 ? RATE_LIMITED_DEFAULT_WAIT_MS : null;
}

function unavailableAnswer(
  response: Response,
  cause: GithubAppTokenFailureCause
): GithubUnavailable {
  return {
    status: 'unavailable',
    retryAfterMs: retryAfterMs(response),
    httpStatus: response.status,
    cause,
  };
}

/** A transport failure or a timeout; the detail never holds a request or response body. */
class GithubTransportError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'GithubTransportError';
  }
}

async function readErrorMessage(response: Response): Promise<string | undefined> {
  if (response.body === null) return undefined;
  const read = await readBoundedBody(response.body, ERROR_BODY_MAX_BYTES);
  if (!read.ok) {
    if (read.reason !== 'too_large') {
      throw new GithubTransportError('github error body read failed');
    }
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(read.bytes));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const message: unknown = Reflect.get(parsed, 'message');
  return typeof message === 'string' ? message : undefined;
}

/** STS could not mint a service token for the GitHub relay before making the outbound call. */
class GithubRelayAuthError extends Error {
  constructor() {
    super('github relay auth unavailable');
    this.name = 'GithubRelayAuthError';
  }
}

/** The mint's deadline passed while the request was prepared: nothing was sent to GitHub. */
class GithubDeadlineError extends Error {
  constructor() {
    super('github request deadline passed');
    this.name = 'GithubDeadlineError';
  }
}

/** Maps what a request threw before GitHub answered; any other error is rethrown. */
function requestFailure(error: unknown): GithubUnavailable {
  const cause =
    error instanceof GithubRelayAuthError
      ? 'relay_refused'
      : error instanceof GithubDeadlineError
        ? 'deadline'
        : error instanceof GithubTransportError
          ? 'transport'
          : null;
  if (cause === null) throw error;
  return { status: 'unavailable', retryAfterMs: null, httpStatus: null, cause };
}

/** The API answers this environment talks to; a test passes its own. */
export class GithubAppTokens {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #relayAuth: GithubRelayAuth | undefined;

  constructor(
    baseUrl: string = GITHUB_API_BASE,
    fetchImpl: typeof fetch = (input, init) => fetch(input, init),
    relayAuth?: GithubRelayAuth
  ) {
    this.#baseUrl = baseUrl;
    this.#fetch = fetchImpl;
    this.#relayAuth = relayAuth;
  }

  #isRelayRefusal(response: Response): boolean {
    if (this.#relayAuth === undefined) return false;
    if (response.headers.has(GITHUB_RELAY_ERROR_HEADER)) return true;
    return response.headers.get(GITHUB_RELAY_UPSTREAM_HEADER) !== GITHUB_RELAY_UPSTREAM_VALUE;
  }

  /**
   * The answers every App call reads alike: the relay's own refusal and a GitHub rate limit are
   * unavailable; any other 403 is `forbidden`, with its classified cause. Null for every other
   * answer, its body unread.
   */
  async #refusal(
    response: Response
  ): Promise<
    GithubUnavailable | { status: 'forbidden'; cause: GithubAppTokenFailureCause } | null
  > {
    if (this.#isRelayRefusal(response)) {
      await response.body?.cancel();
      return unavailableAnswer(response, 'relay_refused');
    }
    if (response.status !== 403 && response.status !== 429) return null;
    let message: string | undefined;
    try {
      message = await readErrorMessage(response);
    } catch (error) {
      if (!(error instanceof GithubTransportError)) throw error;
      return unavailableAnswer(response, 'transport');
    }
    const cause = classifyGithubFailure(response.status, message);
    if (response.status === 429 || cause === 'rate_limit' || cause === 'secondary_rate_limit') {
      return unavailableAnswer(response, cause);
    }
    return { status: 'forbidden', cause };
  }

  async #request(
    jwt: string,
    path: string,
    init?: { method: 'POST'; body?: unknown },
    deadlineMs?: number
  ) {
    const headers = new Headers({
      authorization: `Bearer ${jwt}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': GITHUB_USER_AGENT,
    });
    let relayToken: string | null = null;
    if (this.#relayAuth !== undefined) {
      relayToken = await this.#relayAuth.token();
      if (relayToken === null) throw new GithubRelayAuthError();
      headers.set(RELAY_AUTHORIZATION_HEADER, `Bearer ${relayToken}`);
    }
    // Nothing may reach GitHub once the budget is spent, and the relay's own token can be a mint
    // call that spent the rest of it: the caller would discard the answer.
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) throw new GithubDeadlineError();
    if (init?.body !== undefined) headers.set('content-type', 'application/json');
    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.#fetch,
        `${this.#baseUrl}${path}`,
        {
          method: init?.method ?? 'GET',
          headers,
          body: init?.body === undefined ? undefined : JSON.stringify(init.body),
          redirect: 'manual',
        },
        GITHUB_FETCH_TIMEOUT_MS
      );
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new GithubTransportError(
        timedOut ? 'github request timed out' : 'github request failed'
      );
    }
    if (response.status === 401 && relayToken !== null && this.#isRelayRefusal(response)) {
      this.#relayAuth?.invalidate(relayToken);
    }
    return response;
  }

  /**
   * The App's installation on `owner`, resolved once per object from the App JWT: the numeric
   * installation id never appears in a policy. The answer's `app_slug` must be the expected one,
   * so a key for another App cannot mint here.
   */
  async installation(
    jwt: string,
    owner: string,
    appSlug: string
  ): Promise<GithubInstallationLookup> {
    let response: Response;
    try {
      response = await this.#request(jwt, `/orgs/${encodeURIComponent(owner)}/installation`);
    } catch (error) {
      return requestFailure(error);
    }
    const refusal = await this.#refusal(response);
    if (refusal?.status === 'unavailable') return refusal;
    if (refusal !== null) {
      return {
        status: 'not_configured',
        problem: refusal.cause,
        httpStatus: 403,
        cause: refusal.cause,
      };
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return {
        status: 'not_configured',
        problem: 'the app is not installed on the owner',
        httpStatus: 404,
        cause: 'other',
      };
    }
    if (response.status === 401) {
      await response.body?.cancel();
      return {
        status: 'not_configured',
        problem: 'github refused the app key',
        httpStatus: 401,
        cause: 'other',
      };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return unavailableAnswer(response, 'other');
    }
    let body: unknown;
    try {
      body = await readCappedJson(response);
    } catch {
      return {
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 200,
        cause: 'invalid_response',
      };
    }
    const parsed = InstallationSchema.safeParse(body);
    if (!parsed.success) {
      return {
        status: 'unavailable',
        retryAfterMs: null,
        httpStatus: 200,
        cause: 'invalid_response',
      };
    }
    if (parsed.data.app_slug !== appSlug || parsed.data.account.login !== owner) {
      return {
        status: 'not_configured',
        problem: 'the installation belongs to another app',
        httpStatus: 200,
        cause: 'other',
      };
    }
    return { status: 'ok', installation: { installationId: parsed.data.id } };
  }

  /**
   * Creates one installation token for exactly the repositories and permissions passed. The
   * answer is validated against them: a token that carries more, or whose expiry is past GitHub's
   * one hour, is not handed over (the caller revokes it).
   */
  async createInstallationToken(
    jwt: string,
    installationId: number,
    repositories: string[],
    permissions: Record<string, 'read' | 'write'>,
    now: number,
    deadlineMs?: number
  ): Promise<GithubTokenCreation> {
    let response: Response;
    try {
      response = await this.#request(
        jwt,
        `/app/installations/${installationId}/access_tokens`,
        {
          method: 'POST',
          // GitHub's body names repositories without the owner: the installation scopes the owner.
          body: {
            repositories: repositories.map(name => name.slice(name.indexOf('/') + 1)),
            permissions,
          },
        },
        deadlineMs
      );
    } catch (error) {
      return requestFailure(error);
    }
    const refusal = await this.#refusal(response);
    if (refusal?.status === 'unavailable') return refusal;
    if (refusal !== null) {
      return { status: 'refused', reason: 'not_configured', httpStatus: 403, cause: refusal.cause };
    }
    if (response.status === 401 || response.status === 404) {
      await response.body?.cancel();
      return {
        status: 'refused',
        reason: 'not_configured',
        httpStatus: response.status,
        cause: 'other',
      };
    }
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return {
        status: 'refused',
        reason: response.status === 422 ? 'request_refused' : 'not_configured',
        httpStatus: response.status,
        cause: 'other',
      };
    }
    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel();
      return unavailableAnswer(response, 'other');
    }
    let body: unknown;
    try {
      body = await readCappedJson(response);
    } catch {
      return { status: 'invalid_response', problem: 'the answer is not JSON', revoked: false };
    }
    const parsed = AccessTokenSchema.safeParse(body);
    if (!parsed.success) {
      // A token named by an answer STS cannot read still exists: revoke it before refusing.
      const namedToken =
        typeof body === 'object' &&
        body !== null &&
        'token' in body &&
        typeof body.token === 'string'
          ? body.token
          : null;
      const revoked = namedToken === null ? false : await this.revokeInstallationToken(namedToken);
      return {
        status: 'invalid_response',
        problem: 'the answer is not an installation token',
        revoked,
      };
    }
    const answer = parsed.data;
    const reject = async (problem: string): Promise<GithubTokenCreation> => {
      const revoked = await this.revokeInstallationToken(answer.token);
      return { status: 'invalid_response', problem, revoked };
    };
    const expiresAt = Date.parse(answer.expires_at);
    if (
      !Number.isFinite(expiresAt) ||
      expiresAt <= now ||
      expiresAt >
        now + (GITHUB_APP_TOKEN_MAX_TTL_SECONDS + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS) * 1000
    ) {
      return await reject('the expiry is outside one hour from now');
    }
    const orgOnly = isOrganizationOnlyGithubAppPermissions(permissions);
    const returnedRepos = answer.repositories;
    const hasReturnedRepos = returnedRepos !== undefined && returnedRepos.length > 0;
    const isOrgOnlyUnscoped = orgOnly && !hasReturnedRepos;

    for (const [name, level] of Object.entries(answer.permissions)) {
      // GitHub adds `metadata: read` only on repository-scoped tokens; on an org-only token whose
      // `repositories` list is absent or empty, even `metadata: read` is refused fail-closed.
      if (!isOrgOnlyUnscoped && name === 'metadata' && level === 'read') continue;
      if (!Object.hasOwn(permissions, name) || permissions[name] !== level) {
        return await reject('the token carries a permission that was not asked for');
      }
    }
    for (const [name, level] of Object.entries(permissions)) {
      if (!Object.hasOwn(answer.permissions, name) || answer.permissions[name] !== level) {
        return await reject('the token is missing a permission that was asked for');
      }
    }

    if (isOrgOnlyUnscoped) {
      return {
        status: 'created',
        token: {
          token: answer.token,
          expiresAt,
          repositories: [],
          permissions: answer.permissions,
        },
      };
    }

    if (answer.repository_selection !== 'selected') {
      return await reject('the token reaches more than the repositories asked');
    }
    if (returnedRepos === undefined) {
      return await reject('the token answer omitted repositories');
    }
    const asked = new Set(repositories.map(name => name.toLowerCase()));
    const returned = returnedRepos.map(repository => repository.full_name.toLowerCase());
    if (
      returned.length !== asked.size ||
      returned.some(name => !asked.has(name)) ||
      new Set(returned).size !== returned.length
    ) {
      return await reject('the token reaches other repositories');
    }
    return {
      status: 'created',
      token: {
        token: answer.token,
        expiresAt,
        repositories: returnedRepos.map(repository => repository.full_name),
        permissions: answer.permissions,
      },
    };
  }

  /**
   * Revokes an installation token and classifies the outcome. A non-relay 401 means GitHub already
   * no longer accepts the token (expired or revoked), so it is idempotent success. A relay refusal
   * is retryable and evicts the relay's service token when it answers 401. Rate limits and
   * transient upstream failures carry the wait GitHub asked for, when it named one.
   */
  async revokeInstallationTokenWithOutcome(token: string): Promise<GithubTokenRevocation> {
    const headers = new Headers({
      authorization: `token ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': GITHUB_USER_AGENT,
    });
    let relayToken: string | null = null;
    if (this.#relayAuth !== undefined) {
      relayToken = await this.#relayAuth.token();
      if (relayToken === null) {
        return {
          status: 'unavailable',
          retryAfterMs: null,
          httpStatus: null,
          cause: 'relay_refused',
        };
      }
      headers.set(RELAY_AUTHORIZATION_HEADER, `Bearer ${relayToken}`);
    }
    let response: Response;
    try {
      response = await fetchWithTimeout(
        this.#fetch,
        `${this.#baseUrl}/installation/token`,
        {
          method: 'DELETE',
          headers,
          redirect: 'manual',
        },
        GITHUB_FETCH_TIMEOUT_MS
      );
    } catch {
      return { status: 'unavailable', retryAfterMs: null, httpStatus: null, cause: 'transport' };
    }
    if (response.status === 401 && relayToken !== null && this.#isRelayRefusal(response)) {
      this.#relayAuth?.invalidate(relayToken);
    }
    if (this.#isRelayRefusal(response)) {
      const wait = retryAfterMs(response);
      await response.body?.cancel();
      return {
        status: 'unavailable',
        retryAfterMs: wait,
        httpStatus: response.status,
        cause: 'relay_refused',
      };
    }
    if (response.status === 204) {
      await response.body?.cancel();
      return { status: 'revoked' };
    }
    if (response.status === 401) {
      await response.body?.cancel();
      return { status: 'already_revoked' };
    }
    if (response.status === 403 || response.status === 429) {
      let message: string | undefined;
      try {
        message = await readErrorMessage(response);
      } catch (error) {
        if (!(error instanceof GithubTransportError)) throw error;
        return {
          status: 'unavailable',
          retryAfterMs: retryAfterMs(response),
          httpStatus: response.status,
          cause: 'transport',
        };
      }
      const cause = classifyGithubFailure(response.status, message);
      const rateLimited =
        response.status === 429 || cause === 'rate_limit' || cause === 'secondary_rate_limit';
      return {
        status: 'unavailable',
        retryAfterMs: retryAfterMs(response) ?? (rateLimited ? RATE_LIMITED_DEFAULT_WAIT_MS : null),
        httpStatus: response.status,
        cause,
      };
    }
    const wait = retryAfterMs(response);
    await response.body?.cancel();
    return {
      status: 'unavailable',
      retryAfterMs: wait,
      httpStatus: response.status,
      cause: 'other',
    };
  }

  /**
   * Revokes an installation token STS will not hand over. Best effort (the token expires within
   * the hour anyway), but the answer says whether GitHub took it, so the caller's log is truthful.
   */
  async revokeInstallationToken(token: string): Promise<boolean> {
    const outcome = await this.revokeInstallationTokenWithOutcome(token);
    return outcome.status === 'revoked';
  }
}
