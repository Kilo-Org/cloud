import 'server-only';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import {
  botInferenceScopeForPlatform,
  KILO_GATEWAY_AUDIENCE,
  parseBotInferenceScope,
  OAuthErrorSchema,
  resourceOriginOf,
  TokenExchangeResponseSchema,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_TOKEN_EXCHANGE_STS_SCOPE,
  UTS_TOKEN_PATH,
  UTS_WORK_GRANT_TOKEN_TYPE,
  UtsAccessTokenClaimsSchema,
  UtsInstallationTargetSchema,
} from '@kilocode/uts-contracts';
import { stsCallerToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { lookupBotGrant } from '@/lib/bot-grants';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';

const exchangeRequest = { audience: 'uts', scope: UTS_TOKEN_EXCHANGE_STS_SCOPE } as const;
/**
 * The Gateway's refusal body. `access_denied` is the refusal a bot grant gets once its link is no
 * longer live, the only refusal of that class on this route.
 */
const GatewayRefusalSchema = z.strictObject({
  success: z.literal(false),
  error: z.string().optional(),
});
const gatewayPath = '/api/v1';
const refreshMarginSeconds = 15;

export class BotInferenceReconnectRequired extends Error {
  constructor() {
    super('Reconnect your Kilo account for this installation, then mention Kilo again.');
  }
}

function unavailable(): Error {
  return new Error('Bot inference authorization is unavailable. Please try again.');
}

export async function botInferenceAuthorization(input: {
  platform: string;
  adapter: string;
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
}): Promise<{ baseURL: string; fetch: typeof fetch } | null> {
  const { platform, adapter, integrationId, providerAccountId, subject, organizationId } = input;
  const inferenceScope = botInferenceScopeForPlatform(platform);
  if (inferenceScope === null) return null;
  const botScope = parseBotInferenceScope(inferenceScope);
  if (botScope === null) return null;
  const scope: string = inferenceScope;
  if (adapter !== platform || (process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web') {
    throw unavailable();
  }
  const deploymentEnvironment = utsDeploymentEnvironment();
  if (deploymentEnvironment === null) throw unavailable();
  const environment = deploymentEnvironment;
  const resource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE) ?? '';
  if (!resource) throw unavailable();
  const { issuer } = UTS_ENDPOINTS[environment];
  if (!providerAccountId) throw new BotInferenceReconnectRequired();
  const parsedTarget = UtsInstallationTargetSchema.safeParse(`installation:${integrationId}`);
  if (!parsedTarget.success) throw new BotInferenceReconnectRequired();
  const binding = {
    platform: botScope.platform,
    integrationId,
    providerAccountId,
    subject,
    organizationId,
  } as const;
  const target = parsedTarget.data;
  const baseURL = `${resource}${gatewayPath}`;

  async function exchange() {
    const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    try {
      const grantId = await untilAborted(lookupBotGrant(binding), signal, unavailable);
      if (!grantId) throw new BotInferenceReconnectRequired();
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
          throw new BotInferenceReconnectRequired();
        }
        throw unavailable();
      }
      const token = TokenExchangeResponseSchema.parse(body);
      const claims = UtsAccessTokenClaimsSchema.parse(decodeJwt(token.access_token));
      if (
        token.scope !== scope ||
        claims.iss !== issuer ||
        claims.env !== environment ||
        claims.aud !== KILO_GATEWAY_AUDIENCE ||
        claims.scope !== scope ||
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
      return { value: token.access_token, expiresAt: claims.exp };
    } catch (error) {
      if (error instanceof BotInferenceReconnectRequired) throw error;
      // Do not propagate response bodies, form data, or Authorization headers into SDK errors.
      throw unavailable();
    }
  }

  let held = await exchange();
  let renewal: Promise<void> | undefined;
  return {
    baseURL,
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.url !== `${baseURL}/chat/completions` || request.method !== 'POST')
        throw unavailable();
      request.signal.throwIfAborted();
      if (held.expiresAt <= Date.now() / 1000 + refreshMarginSeconds) {
        renewal ??= exchange()
          .then(token => {
            held = token;
          })
          .finally(() => {
            renewal = undefined;
          });
        await untilAborted(renewal, request.signal);
      }
      request.headers.set('authorization', `Bearer ${held.value}`);
      const response = await fetch(request, { redirect: 'error', cache: 'no-store' });
      // A grant retired between the exchange and this request, or during a later step that reuses
      // the cached credential, is refused here rather than at UTS. Reconnect; never sign legacy.
      if (response.status === 403) {
        // Inspect a copy: the caller (and the SDK) must still read the response we return.
        const refusal = GatewayRefusalSchema.safeParse(
          await readTextWithinBudget(
            response.clone(),
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            4_096,
            request.signal
          )
            .then(body => JSON.parse(body) as unknown)
            .catch(() => undefined)
        );
        if (refusal.success && refusal.data.error === 'access_denied') {
          throw new BotInferenceReconnectRequired();
        }
      }
      return response;
    },
  };
}
