import 'server-only';
import { decodeJwt } from 'jose';
import {
  OAuthErrorSchema,
  resourceOriginOf,
  TokenExchangeResponseSchema,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_TOKEN_PATH,
  UTS_WORK_GRANT_TOKEN_TYPE,
  UtsAccessTokenClaimsSchema,
} from '@kilocode/uts-contracts';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { lookupBotGrant, type BotPlatform } from '@/lib/bot-grants';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

const exchangeRequest = { audience: 'uts', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE } as const;
const refreshMarginSeconds = 15;

export type BotWorkGrantToken = { value: string; expiresAt: number; resource: string };

type BotWorkGrantExchangeInput = {
  platform: BotPlatform;
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
  audience: string;
  scope: string;
  reconnectError: new () => Error;
  unavailableError: () => Error;
};

/**
 * Exchange one linked bot installation's work grant for a single-use access token and validate
 * the full claim set. Issuer-confirmed `invalid_grant` maps to the caller's reconnect error; every
 * other failure maps to its unavailable error without leaking response or credential data.
 */
export async function exchangeBotWorkGrant(
  input: BotWorkGrantExchangeInput
): Promise<BotWorkGrantToken> {
  const {
    platform,
    integrationId,
    providerAccountId,
    subject,
    organizationId,
    audience,
    scope,
    reconnectError,
    unavailableError,
  } = input;
  if ((process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web') {
    throw unavailableError();
  }
  const environment = utsDeploymentEnvironment();
  if (environment === null) throw unavailableError();
  const resource = resourceOriginOf(environment, audience) ?? '';
  if (!resource) throw unavailableError();
  const { issuer } = UTS_ENDPOINTS[environment];
  if (!providerAccountId) throw new reconnectError();
  const target = `installation:${integrationId}`;
  const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  try {
    const grantId = await untilAborted(
      lookupBotGrant({ platform, integrationId, providerAccountId, subject, organizationId }),
      signal,
      unavailableError
    );
    if (!grantId) throw new reconnectError();
    const caller = await untilAborted(
      stsCallerToken(environment, exchangeRequest),
      signal,
      unavailableError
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
        throw new reconnectError();
      }
      throw unavailableError();
    }
    const token = TokenExchangeResponseSchema.parse(body);
    const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(token.access_token));
    if (
      token.scope !== scope ||
      claims.iss !== issuer ||
      claims.env !== environment ||
      claims.aud !== audience ||
      claims.scope !== scope ||
      claims.client_id !== 'kilo-web' ||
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
      claims.exp <= Date.now() / 1000 + refreshMarginSeconds
    ) {
      throw unavailableError();
    }
    return { value: token.access_token, expiresAt: claims.exp, resource };
  } catch (error) {
    if (error instanceof reconnectError) throw error;
    // Do not propagate response bodies, form data, or Authorization headers into SDK errors.
    throw unavailableError();
  }
}
