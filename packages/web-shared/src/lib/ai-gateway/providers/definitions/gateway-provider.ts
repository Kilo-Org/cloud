import type {
  GatewayChatApiKind,
  Provider,
  ProviderType,
  ServerSecretApiKey,
  TransformRequestContext,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  providerApiKeyHeaderValue,
  type ProviderApiKeyFormat,
} from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

/**
 * Resolve the key at send time and validate it before any transport can report its contents.
 * SDKs that construct their own Authorization header get the original key in the default raw
 * format. An enrolled name whose read fails rejects; it never falls back to the environment.
 */
export async function resolveProviderApiKey(
  apiKey: Provider['apiKey'],
  format: ProviderApiKeyFormat = 'raw'
): Promise<string> {
  const key =
    typeof apiKey === 'string'
      ? apiKey
      : apiKey.serverSecret === 'AI_GATEWAY_PROVIDER_API_KEY'
        ? await readServerSecret(apiKey.serverSecret, () =>
            getEnvVariable('VERCEL_AI_GATEWAY_API_KEY')
          )
        : await readServerSecret(apiKey.serverSecret).catch(() => {
            throw new Error('OpenRouter credential unavailable');
          });
  return providerApiKeyHeaderValue(key, format);
}

/** The APIs OpenRouter and Vercel serve, Kilo's gateways; neither serves Gemini's `generateContent`. */
export const KILO_GATEWAY_CHAT_APIS: ReadonlyArray<GatewayChatApiKind> = [
  'chat_completions',
  'responses',
  'messages',
];

export function defineGatewayProvider<
  const Type extends ProviderType,
  const ApiUrl extends string,
>(definition: {
  type: Type;
  apiUrl: ApiUrl;
  /** The Kilo key, read per request rather than when this module loads. */
  apiKey: string | ServerSecretApiKey;
  /**
   * Runs on every request this provider serves, before it reaches the upstream. Omitting it leaves
   * requests unchanged.
   */
  transformRequest?: (context: TransformRequestContext) => void | Promise<void>;
}) {
  const requestTransform = definition.transformRequest;
  const provider = {
    type: definition.type,
    apiUrl: definition.apiUrl,
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: definition.apiKey,
    apiKeyHeader: null,
    supportedChatApis: KILO_GATEWAY_CHAT_APIS,
    responseTransforms: null,
    async transformRequest(context: TransformRequestContext) {
      await requestTransform?.(context);
    },
  } as const;
  // Checking the computed value keeps `type` at its literal type. A `satisfies` clause on the
  // object literal itself widens it to `ProviderType`.
  return provider satisfies Provider;
}

/**
 * Serves a base gateway definition with a caller-supplied key. The base is left untouched; the
 * result is a copy that keeps every routing field of the base.
 */
export function withApiKey(base: Provider, apiKey: string): Provider {
  return { ...base, apiKey };
}
