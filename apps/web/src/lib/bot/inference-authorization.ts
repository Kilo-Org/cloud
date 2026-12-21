import 'server-only';
import { z } from 'zod';
import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { utsDeploymentEnvironment } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import {
  UTS_WORK_GRANT_REFRESH_MARGIN_SECONDS,
  exchangeUtsWorkGrant,
} from './uts-work-grant-exchange';

const inference = {
  slack: 'kilo-gateway:slack.inference',
  github: 'kilo-gateway:github-bot.inference',
} as const;
/**
 * The Gateway's refusal body. `access_denied` is the refusal a bot grant gets once its link is no
 * longer live, the only refusal of that class on this route.
 */
const GatewayRefusalSchema = z.strictObject({
  success: z.literal(false),
  error: z.string().optional(),
});
const gatewayPath = '/api/v1';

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
  if (platform !== 'slack' && platform !== 'github') return null;
  const scope = inference[platform];
  if (adapter !== platform || (process.env.KILO_STS_WORKLOAD ?? 'web') !== 'web') {
    throw unavailable();
  }
  const deploymentEnvironment = utsDeploymentEnvironment();
  if (deploymentEnvironment === null) throw unavailable();
  const environment = deploymentEnvironment;
  const resource = resourceOriginOf(environment, KILO_GATEWAY_AUDIENCE) ?? '';
  if (!resource) throw unavailable();
  if (!providerAccountId) throw new BotInferenceReconnectRequired();
  const binding = { platform, integrationId, providerAccountId, subject, organizationId } as const;
  const target = `installation:${integrationId}`;
  const baseURL = `${resource}${gatewayPath}`;

  async function exchange() {
    const signal = AbortSignal.timeout(CONTROL_PLANE_UPSTREAM_BUDGET_MS);
    const { accessToken, expiresAt } = await exchangeUtsWorkGrant({
      binding,
      environment,
      resource,
      scope,
      target,
      audience: KILO_GATEWAY_AUDIENCE,
      subject,
      organizationId,
      signal,
      reconnectRequired: BotInferenceReconnectRequired,
      unavailable,
    });
    return { value: accessToken, expiresAt };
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
      if (held.expiresAt <= Date.now() / 1000 + UTS_WORK_GRANT_REFRESH_MARGIN_SECONDS) {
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
