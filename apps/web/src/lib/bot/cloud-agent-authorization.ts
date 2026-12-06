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
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { lookupBotGrant, type BotPlatform } from '@/lib/bot-grants';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

const audience = 'cloud-agent-next';
const sessions = {
  slack: {
    launch: 'cloud-agent-next:slack.session.launch',
    continue: 'cloud-agent-next:slack.session.continue',
  },
  github: {
    launch: 'cloud-agent-next:github-bot.session.launch',
    continue: 'cloud-agent-next:github-bot.session.continue',
  },
  discord: {
    launch: 'cloud-agent-next:discord.session.launch',
    continue: 'cloud-agent-next:discord.session.continue',
  },
} as const satisfies Record<BotPlatform, { launch: string; continue: string }>;
const exchangeRequest = { audience: 'uts', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE } as const;
const refreshMarginSeconds = 15;

export class BotCloudAgentReconnectRequired extends Error {
  constructor() {
    super('Reconnect your Kilo account for this installation, then mention Kilo again.');
  }
}

function unavailable(): Error {
  return new Error('Bot Cloud Agent authorization is unavailable. Please try again.');
}

/**
 * Mint the single-use Cloud Agent bearer for one bot launch or continuation.
 * A launch token is minted once and presented unchanged to both prepare and
 * initiate: the receiver derives the workspace from its signed token ID, so
 * reminting between the two calls would start a different session.
 * Returns null for a platform without a Cloud Agent bot grant (Linear), which
 * keeps the workflow-token sender.
 */
type BotCloudAgentTokenInput = {
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
  operation: 'launch' | 'continue';
};

/** A platform with a Cloud Agent bot grant always mints one. */
export async function botCloudAgentToken(
  input: BotCloudAgentTokenInput & { platform: 'slack' | 'github' | 'discord' }
): Promise<string>;
/** Any other platform keeps the workflow-token sender, so the mint returns null. */
export async function botCloudAgentToken(
  input: BotCloudAgentTokenInput & { platform: string }
): Promise<string | null>;
export async function botCloudAgentToken(input: {
  platform: string;
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
  operation: 'launch' | 'continue';
}): Promise<string | null> {
  const { platform, integrationId, providerAccountId, subject, organizationId, operation } = input;
  if (platform !== 'slack' && platform !== 'github' && platform !== 'discord') return null;
  const config = sessions[platform];
  if ((process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web') {
    throw unavailable();
  }
  const environment = utsDeploymentEnvironment();
  if (environment === null || environment === 'staging') throw unavailable();
  const resource = resourceOriginOf(environment, audience) ?? '';
  if (!resource) throw unavailable();
  const { issuer } = UTS_ENDPOINTS[environment];
  const localSts = environment === 'development' ? getEnvVariable('STS_URL') : undefined;
  if (
    localSts !== undefined &&
    !/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(localSts)
  ) {
    throw unavailable();
  }
  if (!providerAccountId) throw new BotCloudAgentReconnectRequired();
  const scope = config[operation];
  const target = `installation:${integrationId}`;
  const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
  try {
    const grantId = await untilAborted(
      lookupBotGrant({ platform, integrationId, providerAccountId, subject, organizationId }),
      signal,
      unavailable
    );
    if (!grantId) throw new BotCloudAgentReconnectRequired();
    const caller = await untilAborted(
      localSts === undefined
        ? stsServiceToken('production', exchangeRequest)
        : stsServiceTokenFrom(localSts, exchangeRequest),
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
        throw new BotCloudAgentReconnectRequired();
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
      throw unavailable();
    }
    return token.access_token;
  } catch (error) {
    if (error instanceof BotCloudAgentReconnectRequired) throw error;
    // Do not propagate response bodies, form data, or Authorization headers into SDK errors.
    throw unavailable();
  }
}
