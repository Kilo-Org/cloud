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
const refreshMarginSeconds = 15;
const maxCachedTokens = 1024;

type InferenceBinding = {
  platform: 'slack' | 'github';
  integrationId: string;
  providerAccountId: string | undefined;
  subject: string;
  organizationId: string | null;
};

type CachedToken = {
  token: BotWorkGrantToken;
  expiresAtMs: number;
  binding: InferenceBinding;
};

type InFlightExchange = {
  promise: Promise<BotWorkGrantToken>;
  binding: InferenceBinding;
};

const tokenCache = new Map<string, CachedToken>();
const inFlightExchanges = new Map<string, InFlightExchange>();

function bindingKey(binding: InferenceBinding): string {
  return JSON.stringify([
    binding.platform,
    binding.integrationId,
    binding.providerAccountId ?? null,
    binding.subject,
    binding.organizationId ?? null,
  ]);
}

function readCachedToken(key: string): BotWorkGrantToken | undefined {
  const entry = tokenCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAtMs) {
    tokenCache.delete(key);
    return undefined;
  }
  tokenCache.delete(key);
  tokenCache.set(key, entry);
  return entry.token;
}

function cacheToken(key: string, binding: InferenceBinding, token: BotWorkGrantToken): void {
  const expiresAtMs = (token.expiresAt - refreshMarginSeconds) * 1000;
  if (expiresAtMs <= Date.now()) return;
  tokenCache.delete(key);
  tokenCache.set(key, { token, expiresAtMs, binding });
  while (tokenCache.size > maxCachedTokens) {
    const oldest = tokenCache.keys().next().value;
    if (oldest === undefined) break;
    tokenCache.delete(oldest);
  }
}

function evictKey(key: string): void {
  tokenCache.delete(key);
  inFlightExchanges.delete(key);
}

type InferenceBindingFilter = {
  platform?: string;
  integrationId?: string;
  providerAccountId?: string;
  subject?: string;
  organizationId?: string | null;
};

function matchesBinding(binding: InferenceBinding, filter: InferenceBindingFilter): boolean {
  if (filter.platform !== undefined && binding.platform !== filter.platform) return false;
  if (filter.integrationId !== undefined && binding.integrationId !== filter.integrationId) {
    return false;
  }
  if (
    filter.providerAccountId !== undefined &&
    binding.providerAccountId !== filter.providerAccountId
  ) {
    return false;
  }
  if (filter.subject !== undefined && binding.subject !== filter.subject) return false;
  if (filter.organizationId !== undefined && binding.organizationId !== filter.organizationId) {
    return false;
  }
  return true;
}

export function evictBotInferenceTokens(filter: InferenceBindingFilter): void {
  for (const [key, entry] of tokenCache) {
    if (matchesBinding(entry.binding, filter)) tokenCache.delete(key);
  }
  for (const [key, entry] of inFlightExchanges) {
    if (matchesBinding(entry.binding, filter)) inFlightExchanges.delete(key);
  }
}

export function clearBotInferenceTokenCache(): void {
  tokenCache.clear();
  inFlightExchanges.clear();
}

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
  const key = bindingKey(binding);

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
    const cached = readCachedToken(key);
    if (cached) return Promise.resolve(cached);
    const inFlight = inFlightExchanges.get(key);
    if (inFlight) return inFlight.promise;
    let promise: Promise<BotWorkGrantToken>;
    promise = exchange()
      .then(token => {
        if (inFlightExchanges.get(key)?.promise === promise) {
          cacheToken(key, binding, token);
        }
        return token;
      })
      .finally(() => {
        if (inFlightExchanges.get(key)?.promise === promise) inFlightExchanges.delete(key);
      });
    inFlightExchanges.set(key, { promise, binding });
    return promise;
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
          evictKey(key);
          throw new BotInferenceReconnectRequired();
        }
      }
      return response;
    },
  };
}
