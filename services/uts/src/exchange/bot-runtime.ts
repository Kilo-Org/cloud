import {
  AutomationRuntimeSourceSchema,
  automationWorkspaceId,
  readAutomationRuntimeSource,
  type AutomationRuntimeSource,
  BOT_LAUNCH_PURPOSES,
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BotRuntimePurposeSchema,
  BotRuntimeIssueSchema,
  BotRuntimeLinkSchema,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_WEB_CLIENT_ID,
  TokenExchangeResponseSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UtsAccessTokenClaimsSchema,
  type BotRuntimeLink,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { z } from 'zod';
import type { AccessTokenKeys } from '../account/bearer';
import { withIdentityStore, type WaitUntil } from '../db/client';
import type { UtsConfig } from '../env';
import { failureResponse, oauthError, temporarilyUnavailable } from '../oauth/errors';
import { readBoundedText } from '../request-body';
import { jsonResponse } from '../responses';
import { StatementFeedEntriesSchema } from '../revocation/entries';
import type { FeedPublish } from '../revocation/publish';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import type { SignerAccess } from '../token/mint';
import type { PepperProof } from './delegations';
import { verifySubject } from './endpoint';
import { exchangeRetryAfter, type ExchangeWindows } from './limits';

const launchPurposes = Object.entries(BOT_LAUNCH_PURPOSES);
const Registered = z.object({
  status: z.enum(['registered', 'invalid_grant', 'pepper_unavailable']),
});
const Issued = z.object({
  outcome: z.literal('issued'),
  grant_id: z.uuid(),
  subject: z.string(),
  organization_id: z.uuid().nullable(),
  purpose: z.union([
    BotRuntimePurposeSchema,
    z.enum(['security-auto-analysis', 'code-review', 'webhook-trigger']),
  ]),
  token_id: z.uuid(),
  lifetime_seconds: z.number().int().positive(),
});
const IssueResult = z.discriminatedUnion('outcome', [
  Issued,
  z.object({ outcome: z.literal('pepper_unavailable') }),
]);
const Revoked = z.object({ entries: StatementFeedEntriesSchema });

export type ValidateBotRuntimeLink = (
  link: BotRuntimeLink
) => Promise<'valid' | 'invalid' | 'unavailable'>;
type RuntimeLink = BotRuntimeLink | AutomationRuntimeSource;

type Lease = { environment: UtsEnvironment; id: string };
type Register = Lease & {
  link: RuntimeLink;
  scope: string;
  issuedAt: Date;
  kid: string;
  deadline: Date;
  pepper: PepperProof;
};

export type BotRuntimeStore = {
  register(input: Register): Promise<z.infer<typeof Registered> | null>;
  read(input: Lease): Promise<RuntimeLink | null>;
  issue(
    input: Lease & { pepper: PepperProof; issuedAt: Date; automation: boolean }
  ): Promise<z.infer<typeof IssueResult> | null>;
  revoke(input: Lease): Promise<z.infer<typeof Revoked> | null>;
};

export function botRuntimeDelegations(
  connection: string,
  context: WaitUntil,
  automation = false
): BotRuntimeStore {
  function statement<T extends z.ZodType>(text: string, values: readonly unknown[], schema: T) {
    return withIdentityStore(connection, context, store =>
      store.maybeOne({ text, values }, schema)
    );
  }
  return {
    register({ environment, id, link, scope, issuedAt, kid, deadline, pepper }: Register) {
      if ('scope' in link) {
        return statement(
          'SELECT uts.register_automation_runtime_delegation($1,$2,$3,$4,$5,$6,$7,$8) AS status',
          [
            environment,
            id,
            JSON.stringify(link),
            issuedAt,
            kid,
            deadline,
            pepper.generation,
            pepper.tag,
          ],
          Registered
        );
      }
      return statement(
        'SELECT uts.register_bot_runtime_delegation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS status',
        [
          environment,
          id,
          link.grantId,
          scope,
          link.subject,
          link.organizationId,
          link.target,
          issuedAt,
          kid,
          deadline,
          pepper.generation,
          pepper.tag,
        ],
        Registered
      );
    },
    read({ environment, id }: Lease) {
      if (!automation) {
        return statement(
          `SELECT grant_id AS "grantId", subject, organization_id AS "organizationId", purpose, target
           FROM uts.read_bot_runtime_delegation($1, $2)`,
          [environment, id],
          BotRuntimeLinkSchema
        );
      }
      return statement(
        'SELECT uts.read_workspace_runtime_link($1, $2) AS link',
        [environment, id],
        z.object({
          link: z.union([BotRuntimeLinkSchema, AutomationRuntimeSourceSchema]).nullable(),
        })
      ).then(row => row?.link ?? null);
    },
    issue({ environment, id, pepper, issuedAt, automation }) {
      return statement(
        automation
          ? 'SELECT * FROM uts.renew_automation_runtime_delegation($1, $2, $3, $4, $5)'
          : 'SELECT * FROM uts.renew_bot_runtime_delegation($1, $2, $3, $4, $5)',
        [environment, id, pepper.generation, pepper.tag, issuedAt],
        IssueResult
      );
    },
    revoke({ environment, id }: Lease) {
      return statement(
        'SELECT uts.revoke_bot_runtime_delegation($1, $2) AS entries',
        [environment, id],
        Revoked
      );
    },
  };
}

export type BotRuntime = {
  config: UtsConfig;
  store: BotRuntimeStore;
  validateLink: ValidateBotRuntimeLink;
  validateAutomation?: (
    link: AutomationRuntimeSource,
    sessionId: string,
    phase: 'lease' | 'renew'
  ) => Promise<'valid' | 'invalid' | 'unavailable'>;
  publish: FeedPublish;
  sign: SignerAccess;
};

const invalidGrant = () => oauthError('invalid_grant', 400);

async function botRuntimeToken(
  runtime: BotRuntime,
  id: string,
  pepper: PepperProof,
  now: number,
  first: boolean,
  link: RuntimeLink
) {
  const row = await runtime.store.issue({
    environment: runtime.config.environment,
    id,
    pepper,
    issuedAt: new Date(now * 1000),
    automation: 'scope' in link,
  });
  if (row === null) return invalidGrant();
  if (row.outcome === 'pepper_unavailable') return temporarilyUnavailable();
  if (
    row.grant_id !== link.grantId ||
    row.subject !== link.subject ||
    row.organization_id !== link.organizationId
  )
    return invalidGrant();
  const claims = UtsAccessTokenClaimsSchema.parse({
    iss: runtime.config.endpoints.issuer,
    aud: KILO_GATEWAY_AUDIENCE,
    sub: row.subject,
    client_id: KILO_WEB_CLIENT_ID,
    iat: now,
    exp: now + row.lifetime_seconds,
    jti: row.token_id,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    sid: id,
    act: { sub: UTS_RUNTIME_DELEGATION_ACTOR },
    req: UTS_RUNTIME_DELEGATION_ACTOR,
    workflow_grant: true,
    workflow_root: 'rootGrantId' in link ? link.rootGrantId : row.grant_id,
    ...('scope' in link ? { automation_runtime: true } : {}),
    ...('rootGrantId' in link ? { workflow_source: row.grant_id } : {}),
    ...('scope' in link && link.scope === 'cloud-agent-next:webhook.org-bot.execute'
      ? { bot_user: true }
      : {}),
    ...('purpose' in link
      ? { bot_purpose: link.purpose, bot_provider: BOT_RUNTIME_PROVIDER_BY_PURPOSE[link.purpose] }
      : {}),
    target: `workspace_${id}`,
    ...(row.organization_id === null ? {} : { org: row.organization_id }),
    env: runtime.config.environment,
  });
  const signed = await runtime.sign(id, [claims]);
  if (signed.status === 'unavailable') return temporarilyUnavailable();
  if (signed.status === 'misconfigured') return oauthError('server_error', 500);
  const response = TokenExchangeResponseSchema.parse({
    access_token: signed.tokens[0],
    issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
    token_type: 'Bearer',
    expires_in: row.lifetime_seconds,
    scope: KILO_GATEWAY_INFERENCE_SCOPE,
    ...(first ? { delegation_id: id } : {}),
  });
  return jsonResponse(response, 200, { Pragma: 'no-cache' });
}

export async function renewBotRuntime(
  runtime: BotRuntime,
  id: string,
  pepper: PepperProof,
  now: number
) {
  const link = await runtime.store.read({ environment: runtime.config.environment, id });
  if (link === null) return invalidGrant();
  const current =
    'scope' in link
      ? await runtime.validateAutomation?.(link, `workspace_${id}`, 'renew')
      : await runtime.validateLink(link);
  if (current === 'unavailable') return temporarilyUnavailable();
  if (current !== 'valid') return invalidGrant();
  return botRuntimeToken(runtime, id, pepper, now, false, link);
}

export async function issueBotRuntime(
  request: Request,
  runtime: BotRuntime,
  deps: {
    callers: ServiceTokenVerifier;
    keys: AccessTokenKeys;
    pepper: (id: string) => Promise<PepperProof | null>;
    windows: ExchangeWindows;
    now: () => number;
    allowBot?: boolean;
  }
): Promise<Response> {
  if (request.method !== 'POST')
    return oauthError('invalid_request', 405, 'use POST', { Allow: 'POST' });
  const caller = await deps.callers(
    request.headers.get('Authorization'),
    UTS_BOT_RUNTIME_ISSUE_SCOPE
  );
  if (caller.status === 'unavailable') return temporarilyUnavailable();
  if (caller.status !== 'verified' || caller.workload !== UTS_RUNTIME_DELEGATION_ACTOR) {
    return oauthError('invalid_client', 401, undefined, { 'WWW-Authenticate': 'Bearer' });
  }
  try {
    const nowMs = deps.now();
    const now = Math.floor(nowMs / 1000);
    const callerWait = exchangeRetryAfter(deps.windows, 'caller', caller.workload, nowMs);
    if (callerWait !== null)
      return jsonResponse({ error: 'slow_down', limit: 'caller' }, 429, {
        'Retry-After': String(callerWait),
      });
    const text = await readBoundedText(request.body, 8192);
    let json: unknown;
    try {
      json = text === null ? null : JSON.parse(text);
    } catch {
      json = null;
    }
    const input = BotRuntimeIssueSchema.safeParse(json);
    if (!input.success || input.data.session_deadline <= now)
      return oauthError('invalid_request', 400);
    const { launch_token, session_id, session_deadline, request_id } = input.data;
    const verified = await verifySubject(
      launch_token,
      runtime.config,
      deps.keys,
      'cloud-agent-next',
      now,
      'work_launch'
    );
    if (verified.status === 'unavailable') return temporarilyUnavailable();
    if (verified.status !== 'ok') return invalidGrant();
    const { claims, kid } = verified.subject;
    if (claims.exp <= now) return invalidGrant();
    const subjectWait = exchangeRetryAfter(deps.windows, 'subject', claims.sid, nowMs);
    if (subjectWait !== null)
      return jsonResponse({ error: 'slow_down', limit: 'subject' }, 429, {
        'Retry-After': String(subjectWait),
      });
    const automation = readAutomationRuntimeSource(claims, request_id);
    let link: RuntimeLink;
    let current: 'valid' | 'invalid' | 'unavailable' | undefined;
    const maximumDeadline =
      claims.iat + runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next') / 1000;
    if (automation !== null) {
      if (
        !runtime.validateAutomation ||
        automation.source.scope === 'cloud-agent-next:review-session.resume' ||
        session_id !== (await automationWorkspaceId(automation.source)) ||
        session_deadline > maximumDeadline
      )
        return invalidGrant();
      link = automation.source;
      current = await runtime.validateAutomation(link, session_id, 'lease');
    } else {
      if (
        deps.allowBot === false ||
        request_id !== undefined ||
        claims.client_id !== KILO_WEB_CLIENT_ID ||
        claims.workflow_grant !== true ||
        claims.workflow_root !== undefined ||
        claims.workflow_source !== undefined ||
        claims.act?.sub !== 'web' ||
        claims.act.act !== undefined ||
        claims.req !== 'web' ||
        session_id !== `workspace_${claims.jti}` ||
        session_deadline !== maximumDeadline
      )
        return invalidGrant();
      const purpose = launchPurposes.find(([scope]) => scope === claims.scope)?.[1];
      const installation = BotRuntimeLinkSchema.safeParse({
        grantId: claims.sid,
        subject: claims.sub,
        purpose,
        target: claims.target,
        organizationId: claims.org ?? null,
      });
      if (!installation.success) return invalidGrant();
      link = installation.data;
      current = await runtime.validateLink(link);
    }
    if (current === 'unavailable') return temporarilyUnavailable();
    if (current !== 'valid') return invalidGrant();
    const id = session_id.slice('workspace_'.length);
    const pepper = await deps.pepper(id);
    if (pepper === null) return temporarilyUnavailable();
    const registered = await runtime.store.register({
      environment: runtime.config.environment,
      id,
      link,
      scope: claims.scope,
      issuedAt: new Date(claims.iat * 1000),
      kid,
      deadline: new Date(session_deadline * 1000),
      pepper,
    });
    if (registered === null || registered.status === 'pepper_unavailable')
      return temporarilyUnavailable();
    if (registered.status !== 'registered') return invalidGrant();
    return botRuntimeToken(runtime, id, pepper, now, true, link);
  } catch (error) {
    return failureResponse(error, 'bot_runtime_issue');
  }
}
