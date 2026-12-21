import 'server-only';
import { STS_SECRET_CRUD, STS_SECRET_CRUD_APPROVE } from '@kilocode/sts-contracts/service-names';
import {
  EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
  KILO_API_DEV_FIXTURES_WRITE_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  GITHUB_USER_DISCONNECT_SCOPE,
  SESSION_SYNC_EXCHANGE_SCOPE,
  BrowserSessionEndAllSchema,
  BrowserSessionEndSchema,
  UTS_WORKFLOW_GRANTS_PATH,
  WorkflowGrantResponseSchema,
  type WorkflowGrantRequest,
  BrowserSessionGrantSchema,
  BrowserSessionMethodAddSchema,
  type BrowserSessionMethodAdd,
  BrowserSessionReadSchema,
  BrowserSessionTicketSchema,
  BrowserSessionTokenSchema,
  type BrowserSessionTicket,
  type DeviceGrant,
  DeviceListSchema,
  DeviceRevokeSchema,
  SessionHandleSchema,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_RECOVERY_GRANT_TYPE,
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
  type BrowserInheritedMembership,
  UTS_BROWSER_CONFIRMATION_CODE_PARAM,
  UTS_BROWSER_INHERITED_MEMBERSHIP_PARAM,
  type BrowserRecoveryBinding,
  UTS_BROWSER_ACCOUNT_HELD_ERROR,
  UTS_BROWSER_INVALID_SESSION_ERROR,
  UTS_BROWSER_SESSION_DEADLINE_PARAM,
  UTS_BROWSER_SESSION_END_ALL_PATH,
  UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER,
  UTS_BROWSER_SESSION_END_PATH,
  UTS_BROWSER_METHOD_ADD_PROVIDER_PARAM,
  UTS_BROWSER_METHOD_ADD_RETURN_PATH_PARAM,
  UTS_BROWSER_SESSION_METHOD_ADD_PATH,
  UTS_BROWSER_SESSION_READ_PATH,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_BROWSER_SESSION_TICKET_PATH,
  UTS_BROWSER_SESSION_TOKEN_PATH,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_DEVICE_LIST_PATH,
  UTS_DEVICE_REVOKE_PATH,
  UTS_LINK_HANDOFF_PARAM,
  UTS_TOKEN_PATH,
  type UtsEnvironment,
  type UtsOAuthProvider,
  audienceOfScope,
  resourceOriginOf,
  utsProviderStartPath,
} from '@kilocode/uts-contracts';
import { USER_DATA_EXPORT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { z } from 'zod';
import {
  signClientAssertion,
  signBrowserRecoveryRequest,
  type KiloWebSigningKey,
  type KiloWebSigningKeyAnswer,
  type KiloWebSigningKeyProvider,
} from '@kilocode/web-shared/lib/uts-bff/kilo-web-key';

/**
 * The server-side `kilo-web` client of UTS (design 5.1, 5.5; `@kilocode/uts-contracts`
 * `browser-sessions.ts`): code exchange, `read`, `token` (bootstrap or account API), and `end`.
 * Every call is a form POST with its own `private_key_jwt` client assertion targeting the
 * environment's issuer identifier (RFC 7523 / RFC 10070 section 4), and never follows a redirect,
 * so a handle or an assertion reaches only the environment's issuer.
 * The BFF holds no refresh token: the opaque
 * session handle plus this client's key is the only way to use a session.
 */

/** A UTS answer is a few short members around at most 8 access tokens of about 1 KB. */
const MAX_RESPONSE_BYTES = 16 * 1024;
/** Up to 100 active device grants with multi-byte UTF-8 labels/ids fit well within 256 KiB. */
const DEVICE_LIST_MAX_RESPONSE_BYTES = 256 * 1024;
/** One call: the key read, signing, the request and the body. */
const CALL_BUDGET_MS = 8_000;
/** How far this server's clock may disagree with UTS's. */
const CLOCK_SKEW_SECONDS = 60;
/** An RFC 6749 error body: only its stable code is kept, never its description. */
const OAuthErrorBodySchema = z.object({ error: z.string().regex(/^[a-z_]{1,64}$/) });
const SECONDS_PATTERN = /^\d{1,7}$/;

/** The session fields every exchange and read answer carries. */
export type BrowserSession = {
  session_id: string;
  subject: string;
  auth_time: number;
  amr: string[];
  sso_connection?: string;
  sso_organization?: string;
  issued_at: number;
  idle_expires_at: number;
  expires_at: number;
};

/**
 * Every answer of a call. Only `ok` holds a handle or a session; every other outcome carries codes,
 * statuses and seconds only, so a caller may log it whole. `invalid_session`: UTS says the handle
 * names no live session (or the handle is malformed), the one outcome that ends the browser's
 * session. `retryable`: UTS asked for a retry (429, 503) or did not answer, or the key cannot be
 * read now. `failed`: anything else; it says nothing about the session.
 */
export type KiloWebOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'invalid_session' }
  | {
      kind: 'retryable';
      /**
       * `account_held`: UTS masks a live session whose account a prepared authority hold saved;
       * the call can succeed once the hold clears, but no cached session may answer it.
       */
      reason:
        | 'unavailable'
        | 'account_held'
        | 'rate_limited'
        | 'timeout'
        | 'network'
        | 'client_key_unavailable';
      retryAfterSeconds: number | null;
    }
  | {
      kind: 'failed';
      reason:
        | 'refused'
        | 'redirect'
        | 'upstream_error'
        | 'malformed_response'
        | 'client_key_invalid';
      error: string | null;
      httpStatus: number | null;
    };

type ResponseParser<T> = (
  body: unknown,
  headers: Headers
) => { success: true; data: T } | { success: false };

export const USER_DATA_EXPORT_DOWNLOAD_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.download` as const;
export const USER_DATA_EXPORT_DISPATCH_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.dispatch` as const;

/** The one interactive git-token-service read: an organization's Bitbucket repositories. */
export const BITBUCKET_REPOSITORIES_READ_SCOPE =
  'git-token-service:bitbucket.repositories.read' as const;

/** Every scope a browser session mints for its account; any other registered scope is refused. */
const ACCOUNT_MINT_SCOPES: ReadonlySet<string> = new Set([
  'uts:pats.manage',
  'uts:bot-keys.manage',
  // The emergency signing-key removal's operator token: a staff scope behind a passkey step-up
  // that the admin console mints from the operator's own browser session and forwards to UTS
  // beside the `web` STS caller (`X-Uts-Staff-Authorization`).
  'uts:keys.revoke-kid',
  // The credential-recovery clear's operator token: the same staff shape, minted from the
  // operator's own browser session after the admin guard's target-bound step-up, and forwarded to
  // UTS beside the `web` STS caller.
  'uts:recovery.clear',
  'kilo-api:organizations.mcp-guardrails.write',
  'kilo-chat:chat.use',
  EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
  'cloud-agent-next:sessions.read',
  'cloud-agent-next:sessions.write',
  'cloud-agent-next:sessions.terminal',
  'cloud-agent-next:sessions.preview',
  'cloud-agent-next:sessions.delete',
  'cloud-agent-next:sessions.interrupt',
  'cloud-agent-next:queue.cancel',
  'cloud-agent-next:questions.answer',
  'cloud-agent-next:questions.reject',
  'cloud-agent-next:permissions.answer',
  'cloud-agent-next:pending-interactions.read',
  'cloud-agent-next:preview-options.read',
  'cloud-agent-next:message-result.read',
  'cloud-agent-next:session-history.hydrate',
  'cloud-agent-next:worktrees.delete-sole-session',
  'cloud-agent-next:hosted-workspace-sessions.delete-personal',
  'cloud-agent-next:worktrees.chat.create',
  'cloud-agent-next:workspaces.parent.register',
  'cloud-agent-next:allocation-offers.read',
  'cloud-agent-next:org-message-result.read',
  'cloud-agent-next:environment-build.read',
  'session-ingest:sessions.read',
  'session-ingest:sessions.share',
  'session-ingest:sessions.rename-notify',
  'session-ingest:sessions.delete-personal',
  'session-ingest:live.connect',
  'session-ingest:instances.read',
  'session-ingest:active-sessions.read',
  'session-ingest:live.command',
  USER_DATA_EXPORT_DOWNLOAD_SCOPE,
  USER_DATA_EXPORT_DISPATCH_SCOPE,
  'kilo-api:notifications.read',
  'kilo-api:organizations.read',
  'kilo-api:organizations.write',
  'kilo-api:auto-routing.read',
  'kilo-api:auto-routing.write',
  'kilo-api:sessions.write',
  'kilo-api:shell-security.analyze',
  'kilo-api:feedback.write',
  'kilo-api:credits.redeem',
  'kilo-api:indexing.enabled',
  'kilo-api:indexing.manifest',
  'kilo-api:indexing.search',
  'kilo-api:indexing.upsert',
  'kilo-api:indexing.delete',
  KILO_GATEWAY_INFERENCE_SCOPE,
  'ai-attribution:identity.read',
  'ai-attribution:attributions.write',
  GITHUB_USER_DISCONNECT_SCOPE,
  'git-token-service:bitbucket.repositories.read',
  // Staff secret CRUD: forwarded to STS, which verifies the staff member itself (Step 14).
  STS_SECRET_CRUD.scope,
  STS_SECRET_CRUD_APPROVE.scope,
  // Self-serve internal read-proxy token management: issuer-enforced passkey step-up.
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
]);

/**
 * One access token for the browser session's subject: the exact registered scope, the
 * organization only for a scope the registry binds to one and, for an inherited role, the
 * membership the authenticated BFF vouches for. UTS refuses an unregistered scope, a missing
 * organization for an organization scope, and a membership or role the scope does not allow, so
 * the target is checked there rather than re-encoded here.
 */
export type AccountTokenTarget =
  | {
      scope: string;
      org?: string | undefined;
      inheritedMembership?: never;
      cloudSession?: string;
      confirmationCode?: string;
    }
  | {
      scope: string;
      org: string;
      inheritedMembership: BrowserInheritedMembership;
      cloudSession?: string;
      confirmationCode?: string;
    };

export type KiloWebClient = {
  signRecoveryRequest(input: {
    state: string;
    codeChallenge: string;
    freshAfterMs: number;
  }): Promise<KiloWebOutcome<string>>;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
    recovery?: BrowserRecoveryBinding & { request: string };
  }): Promise<KiloWebOutcome<{ handle: string; session: BrowserSession }>>;
  /** The live session a handle names. It moves no clock. */
  readSession(handle: string): Promise<KiloWebOutcome<BrowserSession>>;
  /** Mints the bootstrap scope and drops the token; UTS moves the idle clock at most every 5 min. */
  touchSession(handle: string): Promise<KiloWebOutcome<{ sessionDeadline: number | null }>>;
  /** An account API bearer for server-to-server use only. */
  mintAccountToken(handle: string, target: AccountTokenTarget): Promise<KiloWebOutcome<string>>;
  /**
   * The same mint, with the browser session deadline (Unix seconds) the issuer capped the
   * access token at, or null when an issuer rolled back before it sent one. A missing deadline is
   * not malformed: a deployment mid-rollback still answers this call.
   */
  mintAccountTokenWithDeadline(
    handle: string,
    target: AccountTokenTarget,
    signal?: AbortSignal
  ): Promise<KiloWebOutcome<{ token: string; sessionDeadline: number | null }>>;
  /**
   * A 60-second single-use ticket for one service route. `resource` is the ticket's audience (the
   * route that redeems it); `resource_id` is the exact service object it opens.
   */
  mintAccountTicket(
    handle: string,
    target: {
      scope: string;
      purpose: BrowserSessionTicket['purpose'];
      resource: string;
      resource_id?: string;
      org?: string;
    }
  ): Promise<KiloWebOutcome<BrowserSessionTicket>>;
  /**
   * Opens the Tier A `method_add` pass of this session and answers the issuer's link-start URL
   * for `provider`, returning to `returnPath` on the app. Call it only after the emailed change
   * code of this very session was verified.
   */
  startMethodAdd(
    handle: string,
    target: { provider: UtsOAuthProvider; returnPath: string }
  ): Promise<KiloWebOutcome<BrowserSessionMethodAdd>>;
  /** Ends only this session (its `sid` goes to the revocation feed). Safe to repeat. */
  endSession(handle: string): Promise<KiloWebOutcome<null>>;
  createWorkflowGrant(handle: string, grant: WorkflowGrantRequest): Promise<KiloWebOutcome<string>>;
  /**
   * Ends every browser session of this session's subject. An older issuer can return an
   * unmarked `ended: 0`, which does not confirm that the others ended.
   */
  endAllSessions(handle: string): Promise<KiloWebOutcome<{ ended: number; replayed?: boolean }>>;
  /** Lists the caller's active first-party device grants (most recently used first). */
  listDevices(handle: string): Promise<KiloWebOutcome<DeviceGrant[]>>;
  /** Ends one first-party device grant or device session of the subject. Safe to repeat. */
  revokeDevice(handle: string, sid: string): Promise<KiloWebOutcome<null>>;
};

/**
 * The `token` answer. `session_deadline` stays optional for deploy skew: an issuer rolled back
 * before it sent the deadline ignores `include_session_deadline` and answers without it.
 */
const BrowserMintResponseSchema = BrowserSessionTokenSchema.extend({
  session_deadline: z.number().int().positive().optional(),
});

/**
 * The order of a session's times, and its liveness by this server's clock. `auth_time` may be
 * after `issued_at`: an in-place passkey step-up or secret-CRUD confirmation advances it without
 * rotating the handle, whose issuance `issued_at` stays the revocation fence. Bound it instead
 * by this server's clock (skew aside) and by the idle deadline.
 */
function isUsableSession(session: BrowserSession): boolean {
  const now = Math.floor(Date.now() / 1000);
  return (
    session.auth_time <= now + CLOCK_SKEW_SECONDS &&
    session.auth_time <= session.idle_expires_at &&
    session.issued_at <= session.idle_expires_at &&
    session.idle_expires_at <= session.expires_at &&
    session.issued_at <= now + CLOCK_SKEW_SECONDS &&
    session.idle_expires_at > now - CLOCK_SKEW_SECONDS
  );
}

function sessionOf(answer: BrowserSession): BrowserSession {
  const { session_id, subject, auth_time, amr, sso_connection, sso_organization } = answer;
  const { issued_at, idle_expires_at, expires_at } = answer;
  return {
    session_id,
    subject,
    auth_time,
    amr,
    ...(sso_connection === undefined ? {} : { sso_connection }),
    ...(sso_organization === undefined ? {} : { sso_organization }),
    issued_at,
    idle_expires_at,
    expires_at,
  };
}

/** The body as UTF-8 text, or null past `limit` bytes; the rest is never read. */
async function readBounded(response: Response, limit: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createKiloWebClient(config: {
  environment: UtsEnvironment;
  issuer: string;
  signingKey: KiloWebSigningKeyProvider;
  fetch?: typeof fetch;
}): KiloWebClient {
  const fetchImpl: typeof fetch = config.fetch ?? ((input, init) => globalThis.fetch(input, init));

  async function readSigningKey(signal: AbortSignal): Promise<KiloWebOutcome<KiloWebSigningKey>> {
    if (signal.aborted) return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
    const expired = Promise.withResolvers<'timeout'>();
    const onAbort = () => expired.resolve('timeout');
    signal.addEventListener('abort', onAbort, { once: true });
    let key: KiloWebSigningKeyAnswer | 'timeout';
    try {
      const reading = config.signingKey();
      // A timeout leaves the read unfinished, so its rejection must stay handled.
      void reading.catch(() => undefined);
      key = await Promise.race([reading, expired.promise]);
    } catch {
      key = { status: 'unavailable' };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    if (key === 'timeout') {
      return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
    }
    if (key.status === 'unavailable') {
      return { kind: 'retryable', reason: 'client_key_unavailable', retryAfterSeconds: null };
    }
    if (key.status === 'invalid') {
      return { kind: 'failed', reason: 'client_key_invalid', error: null, httpStatus: null };
    }
    return { kind: 'ok', value: key.key };
  }

  async function call<T>(
    path: string,
    fields: Record<string, string> | URLSearchParams,
    parser: z.ZodType<T> | ResponseParser<T>,
    recovery?: BrowserRecoveryBinding,
    outerSignal?: AbortSignal,
    maxResponseBytes = MAX_RESPONSE_BYTES
  ): Promise<KiloWebOutcome<T>> {
    // One budget covers the key read, signing, the request and the body. A caller's remaining
    // budget tightens it.
    if (outerSignal?.aborted) {
      return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
    }
    const timeout = new AbortController();
    const signal =
      outerSignal === undefined ? timeout.signal : AbortSignal.any([timeout.signal, outerSignal]);

    const mint = async (): Promise<KiloWebOutcome<T>> => {
      const key = await readSigningKey(signal);
      if (key.kind !== 'ok') return key;
      const url = `${config.issuer}${path}`;
      let assertion: string;
      try {
        assertion = await signClientAssertion(key.value, config.issuer, recovery);
      } catch {
        return { kind: 'failed', reason: 'client_key_invalid', error: null, httpStatus: null };
      }

      let response: Response;
      let text: string;
      try {
        signal.throwIfAborted();
        response = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: (() => {
            const form = new URLSearchParams(fields);
            form.set('client_assertion_type', UTS_CLIENT_ASSERTION_TYPE);
            form.set('client_assertion', assertion);
            return form;
          })(),
          redirect: 'manual',
          cache: 'no-store',
          signal,
        });
        if (response.status >= 300 && response.status < 400) {
          void response.body?.cancel().catch(() => undefined);
          return { kind: 'failed', reason: 'redirect', error: null, httpStatus: response.status };
        }
        if (response.status === 429 || response.status === 503) {
          const retryAfter = response.headers.get('Retry-After')?.trim() ?? '';
          const retryAfterSeconds = SECONDS_PATTERN.test(retryAfter)
            ? Math.min(Number(retryAfter), 3600)
            : null;
          if (response.status === 429) {
            void response.body?.cancel().catch(() => undefined);
            return { kind: 'retryable', reason: 'rate_limited', retryAfterSeconds };
          }
          // A prepared authority hold answers 503 with its own stable code. It is retryable like
          // any other 503, but a caller must not answer it from a session cached before the hold.
          const refusal = await readBounded(response, MAX_RESPONSE_BYTES)
            .then(body => {
              try {
                return OAuthErrorBodySchema.safeParse(JSON.parse(body ?? '')).data?.error ?? null;
              } catch {
                return null;
              }
            })
            .catch(() => null);
          // An indeterminate 503 (missing or malformed body, or an
          // unrecognized code) proves nothing about the hold state: it is a
          // failed outcome, never grace-eligible cached admission. Only the
          // recognized transient code may serve the stale-serve grace.
          if (refusal === UTS_BROWSER_ACCOUNT_HELD_ERROR) {
            return { kind: 'retryable', reason: 'account_held', retryAfterSeconds };
          }
          if (refusal === 'temporarily_unavailable') {
            return { kind: 'retryable', reason: 'unavailable', retryAfterSeconds };
          }
          return {
            kind: 'failed',
            reason: 'malformed_response',
            error: null,
            httpStatus: response.status,
          };
        }
        if (response.status >= 500) {
          void response.body?.cancel().catch(() => undefined);
          return {
            kind: 'failed',
            reason: 'upstream_error',
            error: null,
            httpStatus: response.status,
          };
        }
        const body = await readBounded(response, maxResponseBytes);
        if (body === null) {
          return {
            kind: 'failed',
            reason: 'malformed_response',
            error: null,
            httpStatus: response.status,
          };
        }
        text = body;
      } catch (error) {
        return {
          kind: 'retryable',
          reason:
            error instanceof DOMException && error.name === 'TimeoutError' ? 'timeout' : 'network',
          retryAfterSeconds: null,
        };
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      const contentType = (response.headers.get('Content-Type') ?? '').split(';')[0].trim();
      if (response.status !== 200) {
        const error = OAuthErrorBodySchema.safeParse(json).data?.error ?? null;
        if (error === UTS_BROWSER_INVALID_SESSION_ERROR) return { kind: 'invalid_session' };
        return { kind: 'failed', reason: 'refused', error, httpStatus: response.status };
      }
      // RFC 6749 section 5.1 and the contract: every answer is JSON and `no-store`.
      const noStore = (response.headers.get('Cache-Control') ?? '')
        .toLowerCase()
        .split(',')
        .some(directive => directive.trim() === 'no-store');
      const parsed =
        typeof parser === 'function' ? parser(json, response.headers) : parser.safeParse(json);
      if (contentType.toLowerCase() !== 'application/json' || !noStore || !parsed.success) {
        return { kind: 'failed', reason: 'malformed_response', error: null, httpStatus: 200 };
      }
      return { kind: 'ok', value: parsed.data };
    };

    // One budget covers the whole mint: a stalled key read or signing step cannot outlive it.
    const expired = Promise.withResolvers<KiloWebOutcome<T>>();
    const onAbort = () =>
      expired.resolve({ kind: 'retryable', reason: 'timeout', retryAfterSeconds: null });
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => timeout.abort(), CALL_BUDGET_MS);
    const minting = mint();
    // A timeout leaves the mint unfinished, so its rejection must stay handled.
    void minting.catch(() => undefined);
    try {
      return await Promise.race([minting, expired.promise]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  const malformed = <T>(): KiloWebOutcome<T> => ({
    kind: 'failed',
    reason: 'malformed_response',
    error: null,
    httpStatus: 200,
  });

  async function onHandle<T>(
    handle: string,
    run: () => Promise<KiloWebOutcome<T>>
  ): Promise<KiloWebOutcome<T>> {
    // A malformed handle names no session; it is never sent.
    return SessionHandleSchema.safeParse(handle).success ? run() : { kind: 'invalid_session' };
  }

  async function requestAccountToken(
    handle: string,
    target: AccountTokenTarget,
    outerSignal?: AbortSignal
  ): Promise<KiloWebOutcome<{ token: string; sessionDeadline: number | null }>> {
    // The one resource indicator a scope may name: its audience's service origin here. Only the
    // account-mint scopes below are minted; development fixture writes and Session Sync grant
    // exchange exist only in development.
    const developmentOnly =
      target.scope === KILO_API_DEV_FIXTURES_WRITE_SCOPE ||
      target.scope === SESSION_SYNC_EXCHANGE_SCOPE;
    const allowed = developmentOnly
      ? config.environment === 'development'
      : ACCOUNT_MINT_SCOPES.has(target.scope);
    const resource = allowed
      ? resourceOriginOf(config.environment, audienceOfScope(target.scope))
      : null;
    if (resource === null) {
      return { kind: 'failed', reason: 'refused', error: 'invalid_target', httpStatus: null };
    }
    const answer = await call(
      UTS_BROWSER_SESSION_TOKEN_PATH,
      {
        session_handle: handle,
        [UTS_BROWSER_SESSION_DEADLINE_PARAM]: 'true',
        scope: target.scope,
        resource,
        ...(target.org === undefined ? {} : { org: target.org }),
        ...(target.inheritedMembership === undefined
          ? {}
          : {
              [UTS_BROWSER_INHERITED_MEMBERSHIP_PARAM]: JSON.stringify(target.inheritedMembership),
            }),
        ...(target.cloudSession === undefined ? {} : { cloud_session: target.cloudSession }),
        ...(target.confirmationCode === undefined
          ? {}
          : { [UTS_BROWSER_CONFIRMATION_CODE_PARAM]: target.confirmationCode }),
      },
      BrowserMintResponseSchema,
      undefined,
      outerSignal
    );
    if (answer.kind !== 'ok') return answer;
    return answer.value.scope === target.scope
      ? {
          kind: 'ok',
          value: {
            token: answer.value.access_token,
            sessionDeadline: answer.value.session_deadline ?? null,
          },
        }
      : malformed();
  }

  const mintAccountTokenWithDeadline: KiloWebClient['mintAccountTokenWithDeadline'] = (
    handle,
    target,
    outerSignal
  ) => onHandle(handle, () => requestAccountToken(handle, target, outerSignal));

  return {
    async signRecoveryRequest(input) {
      const key = await readSigningKey(AbortSignal.timeout(CALL_BUDGET_MS));
      if (key.kind !== 'ok') return key;
      try {
        return {
          kind: 'ok',
          value: await signBrowserRecoveryRequest(
            key.value,
            `${config.issuer}${UTS_AUTHORIZE_PATH}`,
            input
          ),
        };
      } catch {
        return { kind: 'failed', reason: 'client_key_invalid', error: null, httpStatus: null };
      }
    },

    async exchangeCode({ code, codeVerifier, redirectUri, recovery }) {
      const answer = await call(
        UTS_TOKEN_PATH,
        {
          grant_type:
            recovery === undefined ? 'authorization_code' : UTS_BROWSER_RECOVERY_GRANT_TYPE,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
          ...(recovery === undefined
            ? {}
            : { [UTS_BROWSER_RECOVERY_REQUEST_PARAM]: recovery.request }),
        },
        BrowserSessionGrantSchema,
        recovery === undefined ? undefined : { state: recovery.state, subject: recovery.subject }
      );
      if (answer.kind !== 'ok') return answer;
      if (!isUsableSession(answer.value)) return malformed();
      return {
        kind: 'ok',
        value: { handle: answer.value.session_handle, session: sessionOf(answer.value) },
      };
    },

    readSession: handle =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_READ_PATH,
          { session_handle: handle },
          BrowserSessionReadSchema
        );
        if (answer.kind !== 'ok') return answer;
        return isUsableSession(answer.value)
          ? { kind: 'ok', value: sessionOf(answer.value) }
          : malformed();
      }),

    touchSession: handle =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_TOKEN_PATH,
          {
            session_handle: handle,
            [UTS_BROWSER_SESSION_DEADLINE_PARAM]: 'true',
            scope: UTS_BROWSER_SESSION_READ_SCOPE,
            resource: config.issuer,
          },
          BrowserMintResponseSchema
        );
        if (answer.kind !== 'ok') return answer;
        return answer.value.scope === UTS_BROWSER_SESSION_READ_SCOPE
          ? { kind: 'ok', value: { sessionDeadline: answer.value.session_deadline ?? null } }
          : malformed();
      }),

    mintAccountToken: (handle, target) =>
      onHandle(handle, async () => {
        const minted = await requestAccountToken(handle, target);
        return minted.kind === 'ok' ? { kind: 'ok', value: minted.value.token } : minted;
      }),

    mintAccountTokenWithDeadline,

    mintAccountTicket: (handle, target) =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_TICKET_PATH,
          {
            session_handle: handle,
            scope: target.scope,
            purpose: target.purpose,
            resource: target.resource,
            ...(target.resource_id === undefined ? {} : { resource_id: target.resource_id }),
            ...(target.org === undefined ? {} : { org: target.org }),
          },
          BrowserSessionTicketSchema
        );
        if (answer.kind !== 'ok') return answer;
        return answer.value.purpose === target.purpose && answer.value.audience === target.resource
          ? answer
          : malformed();
      }),

    createWorkflowGrant: (handle, grant) =>
      onHandle(handle, async () => {
        const form = new URLSearchParams({ session_handle: handle, purpose: grant.purpose });
        for (const scope of grant.scopes) form.append('scope', scope);
        if (grant.org !== undefined) form.set('org', grant.org);
        if (grant.purpose === 'factory-workflow') {
          form.set('factory', JSON.stringify(grant.factory));
          form.set('idempotency_key', grant.idempotency_key);
        } else if (grant.target !== undefined) form.set('target', grant.target);
        const answer = await call(UTS_WORKFLOW_GRANTS_PATH, form, WorkflowGrantResponseSchema);
        return answer.kind === 'ok' ? { kind: 'ok', value: answer.value.grant_id } : answer;
      }),

    startMethodAdd: (handle, target) =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_METHOD_ADD_PATH,
          {
            session_handle: handle,
            [UTS_BROWSER_METHOD_ADD_PROVIDER_PARAM]: target.provider,
            [UTS_BROWSER_METHOD_ADD_RETURN_PATH_PARAM]: target.returnPath,
          },
          BrowserSessionMethodAddSchema
        );
        if (answer.kind !== 'ok') return answer;
        // The browser follows this URL, so only this issuer's start for this provider passes.
        const start = new URL(answer.value.link_start_url);
        const expected = new URL(utsProviderStartPath(target.provider), config.issuer);
        return start.origin === expected.origin &&
          start.pathname === expected.pathname &&
          start.searchParams.get('intent') === 'link' &&
          start.searchParams.has(UTS_LINK_HANDOFF_PARAM)
          ? answer
          : malformed();
      }),

    endSession: handle =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_END_PATH,
          { session_handle: handle },
          BrowserSessionEndSchema
        );
        return answer.kind === 'ok' ? { kind: 'ok', value: null } : answer;
      }),

    endAllSessions: handle =>
      onHandle(handle, () =>
        call(UTS_BROWSER_SESSION_END_ALL_PATH, { session_handle: handle }, (body, headers) => {
          const parsed = BrowserSessionEndAllSchema.safeParse(body);
          if (!parsed.success) return parsed;
          const replayed = headers.get(UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER) === '1';
          return { success: true, data: { ended: parsed.data.ended, replayed } };
        })
      ),

    listDevices: handle =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_DEVICE_LIST_PATH,
          { session_handle: handle },
          DeviceListSchema,
          undefined,
          undefined,
          DEVICE_LIST_MAX_RESPONSE_BYTES
        );
        return answer.kind === 'ok' ? { kind: 'ok', value: answer.value.devices } : answer;
      }),

    revokeDevice: (handle, sid) =>
      onHandle(handle, async () => {
        const answer = await call(
          UTS_DEVICE_REVOKE_PATH,
          { session_handle: handle, sid },
          DeviceRevokeSchema
        );
        return answer.kind === 'ok' ? { kind: 'ok', value: null } : answer;
      }),
  };
}
