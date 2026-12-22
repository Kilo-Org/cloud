import 'server-only';
import { z } from 'zod';
import {
  BOT_INFERENCE_SCOPES,
  BOT_SESSION_APPLICATIONS,
  KILO_GATEWAY_AUDIENCE,
  type BotRuntimePlatform,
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
) as Partial<Record<BotRuntimePlatform, string>>;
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
  const botPlatform = Object.hasOwn(inference, platform)
    ? (platform as BotRuntimePlatform)
    : undefined;
  if (botPlatform === undefined) return null;
  const scope = inference[botPlatform];
  if (!scope) return null;
  if (adapter !== platform) {
    throw unavailable();
  }

  const binding: InferenceBinding = {
    platform: botPlatform,
    integrationId,
    providerAccountId,
    subject,
    organizationId,
  };
  const key = inferenceBindingKey(binding);

  const exchange = () =>
    exchangeBotWorkGrant({
      platform: botPlatform,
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
      if (input instanceof Request) {
        const method = (init?.method ?? input.method).toUpperCase();
        if (input.url !== `${baseURL}/chat/completions` || method !== 'POST') throw unavailable();
        (init?.signal ?? input.signal).throwIfAborted();
      }
      // A caller-supplied Request is disturbed when wrapped below, so keep an untouched copy for
      // the retry. URL/init callers can reconstruct the request directly.
      const retrySeed =
        input instanceof Request && init?.body === undefined ? input.clone() : undefined;
      const request = new Request(input, init);
      if (request.url !== `${baseURL}/chat/completions` || request.method !== 'POST')
        throw unavailable();
      request.signal.throwIfAborted();

      const send = (target: Request, tokenValue: string) => {
        target.headers.set('authorization', `Bearer ${tokenValue}`);
        return fetch(target, { redirect: 'error', cache: 'no-store' });
      };

      // A refusal can mean the link was retired or relinked behind a warm instance's cache.
      // Inspect a copy so the caller still reads any response we return.
      const isRefusal = async (response: Response, signal: AbortSignal): Promise<boolean> => {
        if (response.status === 401) return true;
        if (response.status !== 403) return false;
        const refusal = GatewayRefusalSchema.safeParse(
          await readTextWithinBudget(
            response.clone(),
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            CONTROL_PLANE_UPSTREAM_BUDGET_MS,
            4_096,
            signal
          )
            .then(body => JSON.parse(body) as unknown)
            .catch(() => undefined)
        );
        return (
          refusal.success &&
          (refusal.data.error === 'access_denied' || refusal.data.error === 'invalid_token')
        );
      };

      const token = await untilAborted(tokenForBinding(), request.signal);
      const response = await send(request, token.value);
      if (!(await isRefusal(response, request.signal))) return response;

      // Drop the rejected credential and re-exchange once so a relink behind another warm
      // instance is picked up transparently. Only a refusal of the fresh credential, or a grant
      // lookup that no longer resolves, requires the user to reconnect.
      evictInferenceToken(key, token.value);
      let retry: Request;
      try {
        retry = retrySeed ? new Request(retrySeed, init) : new Request(input, init);
      } catch {
        throw new BotInferenceReconnectRequired();
      }
      retry.signal.throwIfAborted();
      const fresh = await untilAborted(tokenForBinding(), retry.signal);
      const retried = await send(retry, fresh.value);
      if (await isRefusal(retried, retry.signal)) {
        evictInferenceToken(key, fresh.value);
        throw new BotInferenceReconnectRequired();
      }
      return retried;
    },
  };
}
