import 'server-only';
import {
  KILO_API_AUDIENCE,
  KILO_API_DEV_FIXTURES_WRITE_SCOPE,
  BrowserSessionEndAllSchema,
  BrowserSessionEndSchema,
  UTS_WORKFLOW_GRANTS_PATH,
  WorkflowGrantResponseSchema,
  type WorkflowGrantRequest,
  BrowserSessionGrantSchema,
  BrowserSessionReadSchema,
  BrowserSessionTicketSchema,
  BrowserSessionTokenSchema,
  type BrowserSessionTicket,
  SessionHandleSchema,
  UTS_AUTHORIZE_PATH,
  UTS_BROWSER_RECOVERY_GRANT_TYPE,
  UTS_BROWSER_RECOVERY_REQUEST_PARAM,
  type BrowserRecoveryBinding,
  UTS_BROWSER_SESSION_DEADLINE_PARAM,
  UTS_BROWSER_SESSION_END_ALL_PATH,
  UTS_BROWSER_SESSION_END_PATH,
  UTS_BROWSER_SESSION_READ_PATH,
  UTS_BROWSER_SESSION_READ_SCOPE,
  UTS_BROWSER_SESSION_TICKET_PATH,
  UTS_BROWSER_SESSION_TOKEN_PATH,
  UTS_CLIENT_ASSERTION_TYPE,
  KILO_CHAT_USE_SCOPE,
  SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE,
  SESSION_INGEST_LIVE_COMMAND_SCOPE,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  type PersonalRuntimeControlScope,
  SESSION_INGEST_LIVE_CONNECT_SCOPE,
  SESSION_INGEST_INSTANCES_READ_SCOPE,
  SESSION_INGEST_RENAME_NOTIFY_SCOPE,
  type UTS_PATS_MANAGE_SCOPE,
  type UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_TOKEN_PATH,
  type UtsEnvironment,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import {
  CLOUD_AGENT_NEXT_AUDIENCE,
  EVENT_SERVICE_AUDIENCE,
  KILO_CHAT_AUDIENCE,
  SESSION_INGEST_AUDIENCE,
  USER_DATA_EXPORT_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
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
 * Every call is a form POST with its own client assertion for the exact URL called, and never
 * follows a redirect, so a handle or an assertion reaches only the environment's issuer.
 * The BFF holds no refresh token: the opaque
 * session handle plus this client's key is the only way to use a session.
 */

/** A UTS answer is a few short members around at most 8 access tokens of about 1 KB. */
const MAX_RESPONSE_BYTES = 16 * 1024;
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
      reason: 'unavailable' | 'rate_limited' | 'timeout' | 'network' | 'client_key_unavailable';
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

export const USER_DATA_EXPORT_DOWNLOAD_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.download` as const;
export const USER_DATA_EXPORT_DISPATCH_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.dispatch` as const;

/** The one interactive git-token-service read: an organization's Bitbucket repositories. */
export const BITBUCKET_REPOSITORIES_READ_SCOPE =
  'git-token-service:bitbucket.repositories.read' as const;

/** The Cloud Agent Next control scopes one operation each; a call names an organization only to
 * mint an organization-bound token. */
export type CloudAgentControlScope =
  | 'cloud-agent-next:sessions.read'
  | 'cloud-agent-next:sessions.write'
  | 'cloud-agent-next:sessions.terminal'
  | 'cloud-agent-next:sessions.preview'
  | 'cloud-agent-next:sessions.delete';

type AccountTokenTarget =
  | { scope: typeof UTS_PATS_MANAGE_SCOPE; org?: never }
  | { scope: typeof UTS_BOT_KEYS_MANAGE_SCOPE; org: string }
  /** The Kilo Chat credential, on that service's canonical origin; never another resource. */
  | { scope: typeof KILO_CHAT_USE_SCOPE; org?: never }
  | { scope: 'event-service:events.subscribe'; org?: never }
  | { scope: CloudAgentControlScope; org?: string }
  | { scope: 'cloud-agent-next:pending-interactions.read'; org?: never }
  | { scope: PersonalRuntimeControlScope; cloudSession: string; org?: never }
  | { scope: 'cloud-agent-next:message-result.read'; org?: never }
  | { scope: 'cloud-agent-next:session-history.hydrate'; org?: never }
  | { scope: 'cloud-agent-next:preview-options.read'; org?: never }
  | {
      scope:
        | 'cloud-agent-next:worktrees.delete-sole-session'
        | 'cloud-agent-next:hosted-workspace-sessions.delete-personal'
        | 'cloud-agent-next:environment-build.read'
        | 'session-ingest:sessions.read'
        | 'session-ingest:sessions.share'
        | typeof SESSION_INGEST_RENAME_NOTIFY_SCOPE
        | 'session-ingest:sessions.delete-personal'
        | typeof SESSION_INGEST_LIVE_CONNECT_SCOPE;
      org?: never;
    }
  | { scope: 'session-sync:grants.exchange'; org?: string }
  | { scope: typeof KILO_API_DEV_FIXTURES_WRITE_SCOPE; org?: never }
  /** Exact organization-bound Cloud Agent reads. */
  | {
      scope: 'cloud-agent-next:allocation-offers.read' | 'cloud-agent-next:org-message-result.read';
      org: string;
    }
  | {
      scope:
        | 'cloud-agent-next:worktrees.chat.create'
        | 'cloud-agent-next:workspaces.parent.register';
      org?: string;
    }
  | {
      scope: typeof USER_DATA_EXPORT_DOWNLOAD_SCOPE | typeof USER_DATA_EXPORT_DISPATCH_SCOPE;
      org?: never;
    }
  /** The account-wide live instance roster, on the Session Ingest origin. */
  | { scope: typeof SESSION_INGEST_INSTANCES_READ_SCOPE; org?: never }
  | { scope: 'git-token-service:github-user-authorizations.disconnect'; org?: never }
  /** The exact organization the repository listing acts in; the scope is bound to it. */
  | { scope: typeof BITBUCKET_REPOSITORIES_READ_SCOPE; org: string }
  /**
   * One tenant's live session roster, on the Session Ingest origin: personal
   * when `org` is absent, exactly that organization when it is named.
   */
  | {
      scope:
        | typeof SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE
        | typeof SESSION_INGEST_LIVE_COMMAND_SCOPE;
      org?: string;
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
  touchSession(handle: string): Promise<KiloWebOutcome<null>>;
  /** An account API bearer for server-to-server use only. */
  mintAccountToken(handle: string, target: AccountTokenTarget): Promise<KiloWebOutcome<string>>;
  /**
   * The same mint, with the browser session deadline (Unix seconds) the issuer capped the
   * access token at. `null` when the issuer does not send it yet.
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
  /** Ends only this session (its `sid` goes to the revocation feed). Safe to repeat. */
  endSession(handle: string): Promise<KiloWebOutcome<null>>;
  createWorkflowGrant(handle: string, grant: WorkflowGrantRequest): Promise<KiloWebOutcome<string>>;
  /**
   * Ends every browser session of this session's subject, this one included. `ended` is how many
   * this call ended: 0 when the handle's own session had already ended, which proves nothing about
   * the others.
   */
  endAllSessions(handle: string): Promise<KiloWebOutcome<{ ended: number }>>;
};

const BrowserMintResponseSchema = BrowserSessionTokenSchema.partial({ session_deadline: true });

/** The clock-free order of a session's times, and its liveness by this server's clock. */
function isUsableSession(session: BrowserSession): boolean {
  const now = Math.floor(Date.now() / 1000);
  return (
    session.auth_time <= session.issued_at &&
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
  const fetchImpl = config.fetch ?? fetch;

  async function readSigningKey(signal: AbortSignal): Promise<KiloWebOutcome<KiloWebSigningKey>> {
    if (signal.aborted) return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };
    const expired = Promise.withResolvers<'timeout'>();
    signal.addEventListener('abort', () => expired.resolve('timeout'), { once: true });
    let key: KiloWebSigningKeyAnswer | 'timeout';
    try {
      key = await Promise.race([config.signingKey(), expired.promise]);
    } catch {
      key = { status: 'unavailable' };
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
    schema: z.ZodType<T>,
    recovery?: BrowserRecoveryBinding,
    outerSignal?: AbortSignal
  ): Promise<KiloWebOutcome<T>> {
    // One budget covers the key read, signing, the request and the body. A caller's remaining
    // budget tightens it.
    const timeout = AbortSignal.timeout(CALL_BUDGET_MS);
    const signal = outerSignal === undefined ? timeout : AbortSignal.any([timeout, outerSignal]);
    if (signal.aborted) return { kind: 'retryable', reason: 'timeout', retryAfterSeconds: null };

    const mint = async (): Promise<KiloWebOutcome<T>> => {
      const key = await readSigningKey(signal);
      if (key.kind !== 'ok') return key;
      const url = `${config.issuer}${path}`;
      let assertion: string;
      try {
        assertion = await signClientAssertion(key.value, url, recovery);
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
          void response.body?.cancel().catch(() => undefined);
          const retryAfter = response.headers.get('Retry-After')?.trim() ?? '';
          return {
            kind: 'retryable',
            reason: response.status === 429 ? 'rate_limited' : 'unavailable',
            retryAfterSeconds: SECONDS_PATTERN.test(retryAfter) ? Number(retryAfter) : null,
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
        const body = await readBounded(response, MAX_RESPONSE_BYTES);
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
        if (error === 'invalid_session') return { kind: 'invalid_session' };
        return { kind: 'failed', reason: 'refused', error, httpStatus: response.status };
      }
      // RFC 6749 section 5.1 and the contract: every answer is JSON and `no-store`.
      const noStore = (response.headers.get('Cache-Control') ?? '')
        .toLowerCase()
        .split(',')
        .some(directive => directive.trim() === 'no-store');
      const parsed = schema.safeParse(json);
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
    try {
      return await Promise.race([mint(), expired.promise]);
    } finally {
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

  const mintAccountTokenWithDeadline: KiloWebClient['mintAccountTokenWithDeadline'] = (
    handle,
    target,
    outerSignal
  ) =>
    onHandle(handle, async () => {
      let resource: string | null = config.issuer;
      switch (target.scope) {
        case KILO_CHAT_USE_SCOPE:
          resource = resourceOriginOf(config.environment, KILO_CHAT_AUDIENCE);
          break;
        case 'event-service:events.subscribe':
          resource = resourceOriginOf(config.environment, EVENT_SERVICE_AUDIENCE);
          break;
        case 'cloud-agent-next:sessions.read':
        case 'cloud-agent-next:sessions.write':
        case 'cloud-agent-next:sessions.terminal':
        case 'cloud-agent-next:sessions.preview':
        case 'cloud-agent-next:sessions.delete':
        case 'cloud-agent-next:pending-interactions.read':
        case PERSONAL_RUNTIME_CONTROL_SCOPES.interruptSession:
        case PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage:
        case PERSONAL_RUNTIME_CONTROL_SCOPES.answerQuestion:
        case PERSONAL_RUNTIME_CONTROL_SCOPES.rejectQuestion:
        case PERSONAL_RUNTIME_CONTROL_SCOPES.answerPermission:
        case 'cloud-agent-next:message-result.read':
        case 'cloud-agent-next:session-history.hydrate':
        case 'cloud-agent-next:preview-options.read':
        case 'cloud-agent-next:worktrees.delete-sole-session':
        case 'cloud-agent-next:hosted-workspace-sessions.delete-personal':
        case 'cloud-agent-next:allocation-offers.read':
        case 'cloud-agent-next:org-message-result.read':
        case 'cloud-agent-next:environment-build.read':
        case 'cloud-agent-next:worktrees.chat.create':
        case 'cloud-agent-next:workspaces.parent.register':
          resource = resourceOriginOf(config.environment, CLOUD_AGENT_NEXT_AUDIENCE);
          break;
        case 'session-ingest:sessions.read':
        case 'session-ingest:sessions.share':
        case SESSION_INGEST_RENAME_NOTIFY_SCOPE:
        case 'session-ingest:sessions.delete-personal':
        case SESSION_INGEST_LIVE_CONNECT_SCOPE:
          resource = resourceOriginOf(config.environment, SESSION_INGEST_AUDIENCE);
          break;
        case 'session-sync:grants.exchange':
          resource =
            config.environment === 'development'
              ? resourceOriginOf(config.environment, 'session-sync')
              : null;
          break;
        case KILO_API_DEV_FIXTURES_WRITE_SCOPE:
          resource =
            config.environment === 'development'
              ? resourceOriginOf(config.environment, KILO_API_AUDIENCE)
              : null;
          break;
        case USER_DATA_EXPORT_DOWNLOAD_SCOPE:
        case USER_DATA_EXPORT_DISPATCH_SCOPE:
          resource = resourceOriginOf(config.environment, USER_DATA_EXPORT_AUDIENCE);
          break;
        case SESSION_INGEST_INSTANCES_READ_SCOPE:
        case SESSION_INGEST_ACTIVE_SESSIONS_READ_SCOPE:
        case SESSION_INGEST_LIVE_COMMAND_SCOPE:
          resource = resourceOriginOf(config.environment, SESSION_INGEST_AUDIENCE);
          break;
        case 'git-token-service:github-user-authorizations.disconnect':
          resource = resourceOriginOf(config.environment, 'git-token-service');
          break;
        case BITBUCKET_REPOSITORIES_READ_SCOPE:
          resource = resourceOriginOf(config.environment, 'git-token-service');
          break;
      }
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
          ...('cloudSession' in target ? { cloud_session: target.cloudSession } : {}),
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
    });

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
          ? { kind: 'ok', value: null }
          : malformed();
      }),

    mintAccountToken: async (handle, target) => {
      const minted = await mintAccountTokenWithDeadline(handle, target);
      return minted.kind === 'ok' ? { kind: 'ok', value: minted.value.token } : minted;
    },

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
        if (grant.target !== undefined) form.set('target', grant.target);
        const answer = await call(UTS_WORKFLOW_GRANTS_PATH, form, WorkflowGrantResponseSchema);
        return answer.kind === 'ok' ? { kind: 'ok', value: answer.value.grant_id } : answer;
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
      onHandle(handle, async () => {
        const answer = await call(
          UTS_BROWSER_SESSION_END_ALL_PATH,
          { session_handle: handle },
          BrowserSessionEndAllSchema
        );
        return answer.kind === 'ok' ? { kind: 'ok', value: { ended: answer.value.ended } } : answer;
      }),
  };
}
