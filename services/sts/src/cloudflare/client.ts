import { fetchWithTimeout, readBoundedBody } from '@kilocode/worker-utils';
import { z } from 'zod';
import { CLOUDFLARE_FETCH_TIMEOUT_MS, DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX } from '../constants';
import { currentTraceContext, withTraceRequestInit } from '../trace';

/** Reads a JSON body only up to `limit` bytes; null on overflow or invalid JSON (never partial). */
async function readCappedJson(response: Response, limit: number): Promise<unknown> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (response.body === null) return null;
  const read = await readBoundedBody(response.body, limit).catch(() => null);
  if (read === null || !read.ok) return null;
  try {
    return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
  } catch {
    return null;
  }
}

/** https://developers.cloudflare.com/api/ */
export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

/**
 * One token policy as Cloudflare takes it: allow these permission groups on these resources. A
 * resource value is `*`, or, for a per-Worker group, a nested object keyed by the script's
 * resource (`com.cloudflare.edge.worker.script.<tag>`).
 * https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/
 */
export type CloudflareTokenPolicy = {
  effect: 'allow';
  permission_groups: { id: string }[];
  resources: Record<string, '*' | Record<string, '*'>>;
};

/** One policy of a created token as Cloudflare returns it: every group with its name. */
const ReturnedPolicySchema = z.object({
  effect: z.string(),
  permission_groups: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) })).min(1),
  resources: z.record(z.string(), z.union([z.string(), z.record(z.string(), z.string())])),
});

const CreatedTokenSchema = z.object({
  success: z.literal(true),
  result: z.object({
    id: z.string().regex(/^[0-9a-f]{32}$/),
    value: z.string().min(1),
    expires_on: z.iso.datetime({ offset: true }),
    /**
     * Null when STS cannot read them: a group without its name, a resource value that is not a
     * string, or no policy at all. The token exists, so STS deletes it as a `grant_mismatch`
     * instead of treating the answer as unknown.
     */
    policies: z.array(ReturnedPolicySchema).min(1).nullable().catch(null),
  }),
});

/** A create answer that names the token it made, whatever else it holds or leaves out. */
const CreatedTokenIdSchema = z.object({
  success: z.literal(true),
  result: z.object({ id: z.string().regex(/^[0-9a-f]{32}$/) }),
});

const ListedTokensSchema = z.object({
  success: z.literal(true),
  result: z.array(
    z.object({
      id: z.string().regex(/^[0-9a-f]{32}$/),
      name: z.string(),
      expires_on: z.iso.datetime({ offset: true }).nullish(),
      status: z.string().optional(),
    })
  ),
});

const ListedScriptsSchema = z.object({
  success: z.literal(true),
  result: z.array(
    z.object({
      id: z.string().optional(),
      modified_on: z.iso.datetime({ offset: true }).optional(),
    })
  ),
});

const ListedRoutesSchema = z.object({
  success: z.literal(true),
  result: z.array(
    z.object({
      id: z.string().min(1),
      pattern: z.string().min(1),
      script: z.string().nullish(),
    })
  ),
});

/** One policy of a created token, as Cloudflare returned it. */
export type ReturnedTokenPolicy = {
  effect: string;
  permissionGroups: { id: string; name: string }[];
  resources: Record<string, string | Record<string, string>>;
};

/** What Cloudflare says about the token it made; never logged, `value` goes to the caller only. */
export type CreatedToken = {
  id: string;
  value: string;
  expiresAt: number;
  /** Null when Cloudflare's answer held no readable policy list (see `CreatedTokenSchema`). */
  policies: ReturnedTokenPolicy[] | null;
};

export type TokenCreation =
  | { status: 'created'; token: CreatedToken }
  /**
   * Cloudflare answered 4xx: it made no token. Only a 401 refuses the credential: a 403 can refuse
   * just this request (a group outside the minting token's own policy), so it starts no hold.
   */
  | {
      status: 'refused';
      httpStatus: number;
      credentialRefused: boolean;
      retryAfterMs: number | null;
    }
  /** Cloudflare made the token `tokenId` but its answer cannot be read otherwise: delete it. */
  | { status: 'unverified'; tokenId: string }
  /** A timeout, a transport error, a 5xx or a 200 that names no token: a token may exist. */
  | {
      status: 'unknown';
      detail: string;
      retryAfterMs: number | null;
      httpStatus: number | null;
      /** True for transient Cloudflare 5xx or timeout/transport failures; false for unreadable 200/3xx. */
      retryable: boolean;
    };

/** A call that could not reach Cloudflare, or that Cloudflare refused. */
export type CloudflareUnreachable = {
  status: 'unreachable';
  detail: string;
  credentialRefused: boolean;
  retryAfterMs: number | null;
};

/** `gone`: Cloudflare no longer has the token (404). */
export type TokenDeletion = { status: 'deleted' } | { status: 'gone' } | CloudflareUnreachable;

export type ListedToken = { id: string; name: string; expiresAt: number | null };

export type TokenPage = { status: 'ok'; tokens: ListedToken[] } | CloudflareUnreachable;

/** A Worker script and when it last changed. */
export type ListedScript = { name: string; modifiedAt: number };

/** `dropped`: listed entries without a name or a time, which the check cannot compare. */
export type ScriptList =
  | { status: 'ok'; scripts: ListedScript[]; dropped: number }
  | CloudflareUnreachable;

/** A Workers route of a zone: requests matching `pattern` run `script` (null: no Worker runs). */
export type ListedRoute = { id: string; pattern: string; script: string | null };

export type RouteList = { status: 'ok'; routes: ListedRoute[] } | CloudflareUnreachable;

export type ListedCustomDomain = { id: string; hostname: string; service: string };

export type CustomDomainList =
  | { status: 'ok'; domains: ListedCustomDomain[] }
  | CloudflareUnreachable;

const ListedCustomDomainsSchema = z.object({
  success: z.literal(true),
  result: z.array(
    z.object({
      id: z.string(),
      hostname: z.string(),
      service: z.string(),
    })
  ),
});
/** A 429 without a readable `Retry-After` still asks STS to wait this long. */
const RATE_LIMITED_DEFAULT_WAIT_MS = 60_000;

/** Upper bound on an upstream `Retry-After` hint parsed on token creation 503 responses. */
const CREATE_RETRY_AFTER_CAP_MS = 3_600_000;

function retryAfterMs(response: Response): number | null {
  if (response.status !== 429) return null;
  const seconds = Number(response.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(CREATE_RETRY_AFTER_CAP_MS, seconds * 1000)
    : RATE_LIMITED_DEFAULT_WAIT_MS;
}

/** Parses a bounded `Retry-After` header on a 503 create response without affecting other calls. */
function createRetryAfterMs(response: Response): number | null {
  if (response.status !== 503) return null;
  const header = response.headers.get('retry-after');
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(CREATE_RETRY_AFTER_CAP_MS, seconds * 1000);
  }
  const at = Date.parse(header);
  if (Number.isFinite(at)) {
    const wait = at - Date.now();
    return wait > 0 ? Math.min(CREATE_RETRY_AFTER_CAP_MS, wait) : null;
  }
  return null;
}

function isCredentialRefused(status: number): boolean {
  return status === 401 || status === 403;
}

/** A transport failure or a timeout; the detail never holds a request or response body. */
class CloudflareTransportError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'CloudflareTransportError';
  }
}

async function cloudflareFetch(
  credential: string,
  path: string,
  init: { method: 'GET' | 'POST' | 'DELETE'; body?: unknown }
): Promise<Response> {
  const headers = new Headers({ authorization: `Bearer ${credential}` });
  if (init.body !== undefined) headers.set('content-type', 'application/json');
  try {
    return await fetchWithTimeout(
      fetch,
      `${CLOUDFLARE_API_BASE}${path}`,
      withTraceRequestInit(
        {
          method: init.method,
          headers,
          body: init.body === undefined ? undefined : JSON.stringify(init.body),
          // A redirected API call is not the call STS signed for: answer it as the response it is.
          redirect: 'manual',
        },
        currentTraceContext()
      ),
      CLOUDFLARE_FETCH_TIMEOUT_MS
    );
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new CloudflareTransportError(
      timedOut ? 'cloudflare request timed out' : 'cloudflare request failed'
    );
  }
}

/** Formats an epoch time as Cloudflare's `date-time` without milliseconds. */
export function cloudflareTime(epochMs: number): string {
  return new Date(Math.floor(epochMs / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/**
 * Plain-REST client for Cloudflare's account API tokens
 * (https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/), the account's
 * Worker script list and a zone's Workers routes, authenticated with the minting credential the
 * caller passes on each call. No response body is kept in an error detail: a body can echo
 * request data.
 */
export class CloudflareTokens {
  constructor(private readonly accountId: string) {}

  /** `POST /accounts/{account_id}/tokens`, one attempt (`DeployTokenDO` owns slot-tracked retries). */
  async create(
    credential: string,
    request: {
      name: string;
      policies: CloudflareTokenPolicy[];
      notBefore: number;
      expiresAt: number;
    }
  ): Promise<TokenCreation> {
    let response: Response;
    try {
      response = await cloudflareFetch(credential, `/accounts/${this.accountId}/tokens`, {
        method: 'POST',
        body: {
          name: request.name,
          policies: request.policies,
          not_before: cloudflareTime(request.notBefore),
          expires_on: cloudflareTime(request.expiresAt),
        },
      });
    } catch (error) {
      if (error instanceof CloudflareTransportError) {
        return {
          status: 'unknown',
          detail: error.detail,
          retryAfterMs: null,
          httpStatus: null,
          retryable: true,
        };
      }
      throw error;
    }
    if (response.status >= 400 && response.status < 500) {
      await response.body?.cancel();
      return {
        status: 'refused',
        httpStatus: response.status,
        credentialRefused: response.status === 401,
        retryAfterMs: retryAfterMs(response),
      };
    }
    if (!response.ok) {
      const retry = createRetryAfterMs(response);
      await response.body?.cancel();
      return {
        status: 'unknown',
        detail: `cloudflare token create failed with status ${response.status}`,
        retryAfterMs: retry,
        httpStatus: response.status,
        retryable: response.status >= 500 && response.status < 600,
      };
    }
    const body: unknown = await readCappedJson(response, 1024 * 1024);
    const parsed = CreatedTokenSchema.safeParse(body);
    if (!parsed.success) {
      const named = CreatedTokenIdSchema.safeParse(body);
      if (named.success) return { status: 'unverified', tokenId: named.data.result.id };
      return {
        status: 'unknown',
        detail: 'cloudflare token create response did not match',
        retryAfterMs: null,
        httpStatus: null,
        retryable: false,
      };
    }
    const { result } = parsed.data;
    return {
      status: 'created',
      token: {
        id: result.id,
        value: result.value,
        expiresAt: Date.parse(result.expires_on),
        policies:
          result.policies?.map(policy => ({
            effect: policy.effect,
            permissionGroups: policy.permission_groups.map(group => ({
              id: group.id,
              name: group.name,
            })),
            resources: policy.resources,
          })) ?? null,
      },
    };
  }

  /**
   * `DELETE /accounts/{account_id}/tokens/{token_id}`. Only a 401 refuses the credential: a 403
   * can refuse just this token, such as one an earlier minting token created, which Cloudflare's
   * docs do not say another account token may delete
   * (https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/delete/),
   * so it fails this deletion alone.
   */
  async delete(credential: string, tokenId: string): Promise<TokenDeletion> {
    let response: Response;
    try {
      response = await cloudflareFetch(
        credential,
        `/accounts/${this.accountId}/tokens/${encodeURIComponent(tokenId)}`,
        { method: 'DELETE' }
      );
    } catch (error) {
      if (error instanceof CloudflareTransportError) {
        return {
          status: 'unreachable',
          detail: error.detail,
          credentialRefused: false,
          retryAfterMs: null,
        };
      }
      throw error;
    }
    await response.body?.cancel();
    if (response.status === 404) return { status: 'gone' };
    if (response.ok) return { status: 'deleted' };
    return {
      status: 'unreachable',
      detail: `cloudflare token delete failed with status ${response.status}`,
      credentialRefused: response.status === 401,
      retryAfterMs: retryAfterMs(response),
    };
  }

  /**
   * `GET /accounts/{account_id}/tokens`, one page, expired tokens included: without
   * `include_expired` Cloudflare leaves them out, and a recently expired one is what the sweep looks
   * for (https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/list/).
   */
  async list(credential: string, page: number, perPage: number): Promise<TokenPage> {
    const read = await this.getJson(
      credential,
      `/accounts/${this.accountId}/tokens?page=${page}&per_page=${perPage}&include_expired=true`,
      'token list',
      ListedTokensSchema
    );
    if (read.status !== 'ok') return read;
    return {
      status: 'ok',
      tokens: read.body.result.map(token => ({
        id: token.id,
        name: token.name,
        expiresAt: token.expires_on ? Date.parse(token.expires_on) : null,
      })),
    };
  }

  /**
   * `GET /accounts/{account_id}/workers/scripts`: every Worker script of the account with its
   * `modified_on`, in one answer; the endpoint has no pages
   * (https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/list/).
   * A script without a name or a time is left out and counted in `dropped`.
   */
  async listScripts(credential: string): Promise<ScriptList> {
    const read = await this.getJson(
      credential,
      `/accounts/${this.accountId}/workers/scripts`,
      'script list',
      ListedScriptsSchema
    );
    if (read.status !== 'ok') return read;
    const scripts: ListedScript[] = [];
    let dropped = 0;
    for (const script of read.body.result) {
      if (script.id === undefined || script.modified_on === undefined) {
        dropped += 1;
        continue;
      }
      scripts.push({ name: script.id, modifiedAt: Date.parse(script.modified_on) });
    }
    return { status: 'ok', scripts, dropped };
  }

  /**
   * `GET /zones/{zone_id}/workers/routes`: every Workers route of the zone, in one answer with no
   * pages and no modification time
   * (https://developers.cloudflare.com/api/resources/workers/subresources/routes/methods/list/).
   * A zone with more than `DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX` routes is not read. A failure detail
   * names the zone, so a refused credential points at the zone to grant it.
   */
  async listRoutes(credential: string, zoneId: string): Promise<RouteList> {
    const read = await this.getJson(
      credential,
      `/zones/${encodeURIComponent(zoneId)}/workers/routes`,
      `route list for zone ${zoneId}`,
      ListedRoutesSchema,
      false
    );
    if (read.status !== 'ok') return read;
    if (read.body.result.length > DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX) {
      return {
        status: 'unreachable',
        detail: `cloudflare route list holds more than ${DEPLOY_TOKEN_ROUTES_PER_ZONE_MAX} routes`,
        credentialRefused: false,
        retryAfterMs: null,
      };
    }
    return {
      status: 'ok',
      routes: read.body.result.map(route => ({
        id: route.id,
        pattern: route.pattern,
        script: route.script ?? null,
      })),
    };
  }

  /** `GET /accounts/{account_id}/workers/domains`: Workers Custom Domains attached to the account. */
  async listCustomDomains(credential: string): Promise<CustomDomainList> {
    const read = await this.getJson(
      credential,
      `/accounts/${encodeURIComponent(this.accountId)}/workers/domains`,
      'custom domain list',
      ListedCustomDomainsSchema
    );
    if (read.status !== 'ok') return read;
    return {
      status: 'ok',
      domains: read.body.result.map(domain => ({
        id: domain.id,
        hostname: domain.hostname,
        service: domain.service,
      })),
    };
  }

  /** One GET whose answer must match `schema`; `what` names it in an error detail. */
  private async getJson<T>(
    credential: string,
    path: string,
    what: string,
    schema: z.ZodType<T>,
    refuseOn403 = true
  ): Promise<{ status: 'ok'; body: T } | CloudflareUnreachable> {
    let response: Response;
    try {
      response = await cloudflareFetch(credential, path, { method: 'GET' });
    } catch (error) {
      if (error instanceof CloudflareTransportError) {
        return {
          status: 'unreachable',
          detail: error.detail,
          credentialRefused: false,
          retryAfterMs: null,
        };
      }
      throw error;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return {
        status: 'unreachable',
        detail: `cloudflare ${what} failed with status ${response.status}`,
        credentialRefused:
          response.status === 401 || (refuseOn403 && isCredentialRefused(response.status)),
        retryAfterMs: retryAfterMs(response),
      };
    }
    const parsed = schema.safeParse(await readCappedJson(response, 4 * 1024 * 1024));
    if (!parsed.success) {
      return {
        status: 'unreachable',
        detail: `cloudflare ${what} response did not match`,
        credentialRefused: false,
        retryAfterMs: null,
      };
    }
    return { status: 'ok', body: parsed.data };
  }
}
