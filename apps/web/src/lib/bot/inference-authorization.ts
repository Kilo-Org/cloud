import 'server-only';
import { z } from 'zod';
import {
  BOT_INFERENCE_SCOPES,
  BOT_SESSION_APPLICATIONS,
  KILO_GATEWAY_AUDIENCE,
  type BotSessionApplication,
} from '@kilocode/uts-contracts';
import {
  CONTROL_PLANE_UPSTREAM_BUDGET_MS,
  readTextWithinBudget,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import { exchangeBotWorkGrant, type BotWorkGrantToken } from './work-grant-authorization';
import {
  cachedInferenceToken,
  evictInferenceToken,
  inFlightInferenceExchange,
  inferenceBindingKey,
  startInferenceExchange,
  type InferenceBinding,
} from './inference-token-cache';

export { clearBotInferenceTokenCache, evictBotInferenceTokens } from './inference-token-cache';

const inference = Object.fromEntries(
  (Object.keys(BOT_SESSION_APPLICATIONS) as BotSessionApplication[]).flatMap(application => {
    const scope = BOT_INFERENCE_SCOPES[application];
    if (scope === null) return [];
    return [[BOT_SESSION_APPLICATIONS[application].platform, scope] as const];
  })
) as Partial<Record<'slack' | 'github', string>>;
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
  if (!scope || adapter !== platform) {
    throw unavailable();
  }

  const binding: InferenceBinding = {
    platform,
    integrationId,
    providerAccountId,
    subject,
    organizationId,
  };
  const key = inferenceBindingKey(binding);

  const exchange = () =>
    exchangeBotWorkGrant({
      platform,
      integrationId,
      providerAccountId,
      subject,
      organizationId,
      audience: KILO_GATEWAY_AUDIENCE,
      scope,
      reconnectError: BotInferenceReconnectRequired,
      unavailableError: unavailable,
    });

  const tokenForBinding = (): Promise<BotWorkGrantToken> => {
    const cached = cachedInferenceToken(key);
    if (cached) return Promise.resolve(cached);
    const inFlight = inFlightInferenceExchange(key);
    if (inFlight) return inFlight;
    return startInferenceExchange(key, binding, exchange);
  };

  const held = await tokenForBinding();
  const baseURL = `${held.resource}${gatewayPath}`;
  return {
    baseURL,
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.url !== `${baseURL}/chat/completions` || request.method !== 'POST')
        throw unavailable();
      request.signal.throwIfAborted();
      const token = await untilAborted(tokenForBinding(), request.signal);
      request.headers.set('authorization', `Bearer ${token.value}`);
      const response = await fetch(request, { redirect: 'error', cache: 'no-store' });
      // A grant retired between the exchange and this request, or during a later step that reuses
      // the cached credential, is refused here rather than at UTS. Reconnect; never sign legacy.
      if (response.status === 401) {
        evictInferenceToken(key, token.value);
        throw new BotInferenceReconnectRequired();
      }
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
        if (
          refusal.success &&
          (refusal.data.error === 'access_denied' || refusal.data.error === 'invalid_token')
        ) {
          evictInferenceToken(key, token.value);
          throw new BotInferenceReconnectRequired();
        }
      }
      return response;
    },
  };
}
