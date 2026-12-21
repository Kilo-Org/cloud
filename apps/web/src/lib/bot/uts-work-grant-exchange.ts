import 'server-only';
import { decodeJwt } from 'jose';
import {
  OAuthErrorSchema,
  TokenExchangeResponseSchema,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_TOKEN_PATH,
  UTS_WORK_GRANT_TOKEN_TYPE,
  UtsAccessTokenClaimsSchema,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { lookupBotGrant } from '@/lib/bot-grants';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

const exchangeRequest = { audience: 'uts', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE } as const;
export const UTS_WORK_GRANT_REFRESH_MARGIN_SECONDS = 15;

type BotGrantBinding = Parameters<typeof lookupBotGrant>[0];

export async function exchangeUtsWorkGrant<TReconnect extends Error>(input: {
  binding: BotGrantBinding;
  environment: UtsEnvironment;
  resource: string;
  scope: string;
  target: string;
  audience: string;
  clientId?: string;
  subject: string;
  organizationId: string | null;
  signal: AbortSignal;
  reconnectRequired: new () => TReconnect;
  unavailable: () => Error;
}): Promise<{ accessToken: string; expiresAt: number }> {
  const {
    binding,
    environment,
    resource,
    scope,
    target,
    audience,
    clientId,
    subject,
    organizationId,
    signal,
    reconnectRequired,
    unavailable,
  } = input;
  const { issuer } = UTS_ENDPOINTS[environment];
  try {
    const grantId = await untilAborted(lookupBotGrant(binding), signal, unavailable);
    if (!grantId) throw new reconnectRequired();
    const caller = await untilAborted(
      stsCallerToken(environment, exchangeRequest),
      signal,
      unavailable
    );
    const response = await fetch(`${issuer}${UTS_TOKEN_PATH}`, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: { authorization: `Bearer ${caller}` },
      body: new URLSearchParams({
        grant_type: UTS_GRANT_TYPES.tokenExchange,
        subject_token: grantId,
        subject_token_type: UTS_WORK_GRANT_TOKEN_TYPE,
        resource,
        scope,
        target,
      }),
    });
    const body: unknown = JSON.parse(
      await readTextWithinBudget(
        response,
        CONTROL_PLANE_UPSTREAM_BUDGET_MS,
        CONTROL_PLANE_UPSTREAM_BUDGET_MS,
        16_384,
        signal
      )
    );
    if (!response.ok) {
      if (
        response.status === 400 &&
        OAuthErrorSchema.safeParse(body).data?.error === 'invalid_grant'
      ) {
        throw new reconnectRequired();
      }
      throw unavailable();
    }
    const token = TokenExchangeResponseSchema.parse(body);
    const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(token.access_token));
    if (
      token.scope !== scope ||
      claims.iss !== issuer ||
      claims.env !== environment ||
      claims.aud !== audience ||
      claims.scope !== scope ||
      (clientId !== undefined && claims.client_id !== clientId) ||
      claims.sub !== subject ||
      claims.org !== (organizationId ?? undefined) ||
      claims.sid !== grantId ||
      claims.target !== target ||
      claims.workflow_grant !== true ||
      claims.workflow_root !== undefined ||
      claims.bot_user !== undefined ||
      claims.act?.sub !== 'web' ||
      claims.act.act !== undefined ||
      claims.req !== 'web' ||
      claims.exp <= Date.now() / 1000 + UTS_WORK_GRANT_REFRESH_MARGIN_SECONDS
    ) {
      throw unavailable();
    }
    return { accessToken: token.access_token, expiresAt: claims.exp };
  } catch (error) {
    if (error instanceof reconnectRequired) throw error;
    // Do not propagate response bodies, form data, or Authorization headers into SDK errors.
    throw unavailable();
  }
}
