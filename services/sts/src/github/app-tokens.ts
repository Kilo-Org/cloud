import { GITHUB_APP_TOKEN_MAX_TTL_SECONDS } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_MS, GITHUB_FETCH_TIMEOUT_MS } from '../constants';

/** https://docs.github.com/en/rest */
export const GITHUB_API_BASE = 'https://api.github.com';

/** GitHub's API version header; the installation-token endpoints are stable under it. */
const GITHUB_API_VERSION = '2022-11-28';

/** GitHub's REST API refuses a request without a User-Agent; Workers add no default one. */
const GITHUB_USER_AGENT = 'kilo-sts';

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
  /** Present when the request named repositories; absent means the installation's whole set. */
  repositories: z.array(z.object({ full_name: z.string().min(1) })),
  repository_selection: z.enum(['all', 'selected']),
});

export type GithubInstallation = { installationId: number };

export type GithubInstallationLookup =
  /** The App is installed on the org, under this installation. */
  | { status: 'ok'; installation: GithubInstallation }
  /** No installation of this App on the org, or the key is for another App: an STS setup fault. */
  | { status: 'not_configured'; problem: string }
  | { status: 'unavailable'; retryAfterMs: number | null };

export type GithubInstallationToken = {
  token: string;
  expiresAt: number;
  repositories: string[];
  permissions: Record<string, 'read' | 'write'>;
};

export type GithubTokenCreation =
  | { status: 'created'; token: GithubInstallationToken }
  /**
   * GitHub answered 4xx and made no token. `not_configured`: the key or installation is wrong
   * (401, or 404 for the installation); `request_refused`: the installation does not cover a
   * repository or permission the policy names (422).
   */
  | { status: 'refused'; reason: 'not_configured' | 'request_refused'; httpStatus: number }
  /** `revoked`: whether GitHub took back the token the answer named (a token it cannot verify). */
  | { status: 'invalid_response'; problem: string; revoked: boolean }
  | { status: 'unavailable'; retryAfterMs: number | null };

/** A 429 without a readable `Retry-After` still asks STS to wait this long. */
const RATE_LIMITED_DEFAULT_WAIT_MS = 60_000;

function retryAfterMs(response: Response): number | null {
  if (response.status !== 429) return null;
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : RATE_LIMITED_DEFAULT_WAIT_MS;
}

/** A transport failure or a timeout; the detail never holds a request or response body. */
class GithubTransportError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'GithubTransportError';
  }
}

/** The API answers this environment talks to; a test passes its own. */
export class GithubAppTokens {
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;

  constructor(baseUrl: string = GITHUB_API_BASE, fetchImpl: typeof fetch = fetch) {
    this.#baseUrl = baseUrl;
    this.#fetch = fetchImpl;
  }

  async #request(jwt: string, path: string, init?: { method: 'POST'; body?: unknown }) {
    const headers = new Headers({
      authorization: `Bearer ${jwt}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': GITHUB_API_VERSION,
      'user-agent': GITHUB_USER_AGENT,
    });
    if (init?.body !== undefined) headers.set('content-type', 'application/json');
    try {
      return await this.#fetch(`${this.#baseUrl}${path}`, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new GithubTransportError(
        timedOut ? 'github request timed out' : 'github request failed'
      );
    }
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
      if (error instanceof GithubTransportError) {
        return { status: 'unavailable', retryAfterMs: null };
      }
      throw error;
    }
    if (response.status === 404) {
      await response.body?.cancel();
      return { status: 'not_configured', problem: 'the app is not installed on the owner' };
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 401
        ? { status: 'not_configured', problem: 'github refused the app key' }
        : { status: 'unavailable', retryAfterMs: retryAfterMs(response) };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { status: 'unavailable', retryAfterMs: null };
    }
    const parsed = InstallationSchema.safeParse(body);
    if (!parsed.success) {
      return { status: 'unavailable', retryAfterMs: null };
    }
    if (parsed.data.app_slug !== appSlug || parsed.data.account.login !== owner) {
      return { status: 'not_configured', problem: 'the installation belongs to another app' };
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
    now: number
  ): Promise<GithubTokenCreation> {
    let response: Response;
    try {
      response = await this.#request(jwt, `/app/installations/${installationId}/access_tokens`, {
        method: 'POST',
        // GitHub's body names repositories without the owner: the installation scopes the owner.
        body: {
          repositories: repositories.map(name => name.slice(name.indexOf('/') + 1)),
          permissions,
        },
      });
    } catch (error) {
      if (error instanceof GithubTransportError) {
        return { status: 'unavailable', retryAfterMs: null };
      }
      throw error;
    }
    if (response.status === 429) {
      await response.body?.cancel();
      return { status: 'unavailable', retryAfterMs: retryAfterMs(response) };
    }
    if (response.status === 401 || response.status === 404) {
      await response.body?.cancel();
      return { status: 'refused', reason: 'not_configured', httpStatus: response.status };
    }
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return {
        status: 'refused',
        reason: response.status === 422 ? 'request_refused' : 'not_configured',
        httpStatus: response.status,
      };
    }
    if (response.status !== 200 && response.status !== 201) {
      await response.body?.cancel();
      return { status: 'unavailable', retryAfterMs: retryAfterMs(response) };
    }
    let body: unknown;
    try {
      body = await response.json();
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
        now + GITHUB_APP_TOKEN_MAX_TTL_SECONDS * 1000 + GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_MS
    ) {
      return await reject('the expiry is outside one hour from now');
    }
    if (answer.repository_selection !== 'selected') {
      return await reject('the token reaches more than the repositories asked');
    }
    const asked = new Set(repositories.map(name => name.toLowerCase()));
    const returned = answer.repositories.map(repository => repository.full_name.toLowerCase());
    if (
      returned.length !== asked.size ||
      returned.some(name => !asked.has(name)) ||
      new Set(returned).size !== returned.length
    ) {
      return await reject('the token reaches other repositories');
    }
    for (const [name, level] of Object.entries(answer.permissions)) {
      // GitHub adds `metadata: read` to every installation token.
      if (name === 'metadata' && level === 'read') continue;
      if (permissions[name] !== level) {
        return await reject('the token carries a permission that was not asked for');
      }
    }
    for (const [name, level] of Object.entries(permissions)) {
      if (answer.permissions[name] !== level) {
        return await reject('the token is missing a permission that was asked for');
      }
    }
    return {
      status: 'created',
      token: {
        token: answer.token,
        expiresAt,
        repositories: answer.repositories.map(repository => repository.full_name),
        permissions: answer.permissions,
      },
    };
  }

  /**
   * Revokes an installation token STS will not hand over. Best effort (the token expires within
   * the hour anyway), but the answer says whether GitHub took it, so the caller's log is truthful.
   */
  async revokeInstallationToken(token: string): Promise<boolean> {
    try {
      const response = await this.#fetch(`${this.#baseUrl}/installation/token`, {
        method: 'DELETE',
        headers: {
          authorization: `token ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': GITHUB_API_VERSION,
          'user-agent': GITHUB_USER_AGENT,
        },
        signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
      });
      const revoked = response.status === 204;
      await response.body?.cancel();
      return revoked;
    } catch {
      return false;
    }
  }
}
