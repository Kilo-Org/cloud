import * as z from 'zod';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { FraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import type { OpenAiChatGptOwner } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { ClaudeBillingOwner } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  CustomLlmApiKindSchema,
  ReasoningDetailsTransform,
  type CustomLlmApiKind,
  type CustomLlmAwsBedrockCredentials,
  type GatewayAiSdkProvider,
  type DirectByokModel,
  type ReasoningDetailsTransform as ReasoningDetailsTransformType,
} from '@kilocode/db/schema-types';

export { ReasoningDetailsTransform };

export const ProviderTypeSchema = z.enum([
  'openrouter',
  'direct-byok',
  'mistral',
  'vercel',
  'openai-chatgpt',
  'claude-billing',
  'custom',
  'custom-public',
  'partner',
  'dev-tools',
]);

export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export type BYOKResult = {
  decryptedAPIKey: string;
  providerId: UserByokProviderId;
  /** Set when the owner reordered their keys; see `BYOK_KEY_ORDER`. */
  priority?: number;
};

export type TransformRequestContext = {
  provider: Provider;
  model: string;
  /**
   * The direct BYOK model the route serves, with the endpoint metadata its definition declares.
   * Only a direct BYOK route sets it.
   */
  directByokModel?: Readonly<Pick<DirectByokModel, 'id' | 'endpoint'>>;
  request: GatewayRequest;
  originalHeaders: FraudDetectionHeaders;
  extraHeaders: Record<string, string>;
  userByok: BYOKResult[] | null;
  kilo_user_id: string;
  organization_id: string | null;
  session_id: string | null;
};

export type GatewayChatApiKind = GatewayRequest['kind'];

export const GatewayChatApiKindSchema = CustomLlmApiKindSchema;

/** The APIs custom LLMs and private providers name are exactly the gateway's request kinds. */
export type GatewayChatApiKindMatchesCustomLlmApiKind = [GatewayChatApiKind] extends [
  CustomLlmApiKind,
]
  ? [CustomLlmApiKind] extends [GatewayChatApiKind]
    ? true
    : never
  : never;

const _gatewayChatApiKindIsExact: GatewayChatApiKindMatchesCustomLlmApiKind = true;
void _gatewayChatApiKindIsExact;

/**
 * The `opencode.ai_sdk_provider` that tells clients to use each API. Clients that do not know a
 * value, such as `google` in current Kilo clients, use Chat Completions.
 */
export const AI_SDK_PROVIDER_FOR_CHAT_API = {
  chat_completions: undefined,
  messages: 'anthropic',
  responses: 'openai',
  generate_content: 'google',
} as const satisfies Record<GatewayChatApiKind, GatewayAiSdkProvider | undefined>;

/** The API clients use for a model listed with `aiSdkProvider`. */
export function getChatApiForAiSdkProvider(
  aiSdkProvider: GatewayAiSdkProvider | undefined
): GatewayChatApiKind {
  switch (aiSdkProvider) {
    case 'anthropic':
      return 'messages';
    case 'openai':
      return 'responses';
    case 'google':
      return 'generate_content';
    case 'openrouter':
    case undefined:
      return 'chat_completions';
  }
}

export type ProviderApiUrlOverrides = Readonly<Partial<Record<GatewayChatApiKind, string>>>;

export type ProviderResponseTransforms = ReasoningDetailsTransformType;

export type SecureProxyRoute = {
  /** Proxy endpoint URL, used as-is. */
  url: string;
  /** Upstream authentication headers, applied by the proxy instead of the API key. */
  upstreamAuthHeaders: Record<string, string>;
};

/**
 * A Kilo-owned gateway key, named rather than held: `resolveProviderApiKey` reads it per request,
 * only on a request that sends it.
 */
export type ServerSecretApiKey = {
  serverSecret: 'OPENROUTER_API_KEY' | 'AI_GATEWAY_PROVIDER_API_KEY';
};

export type Provider = {
  type: ProviderType;
  inferenceProviderId?: string;
  /**
   * The ChatGPT connection that serves this provider. Set only on the delegated
   * "Sign in with ChatGPT" route, and it names the exact connection that paid
   * for the request.
   */
  chatGptOwner?: OpenAiChatGptOwner;
  /**
   * The key id of the stored ChatGPT credential this provider sends, so a refusal can
   * disable that exact credential. Set together with `chatGptOwner`.
   */
  chatGptCredentialKeyId?: string;
  /**
   * The Claude billing connection that serves this provider. Set only on the
   * Claude billing route; it names whose Claude organization pays.
   */
  claudeBillingOwner?: ClaudeBillingOwner;
  /** Anthropic's user profile for `claudeBillingOwner`; every billed request names it. */
  claudeBillingUserProfileId?: string;
  claudeBillingConnectedAt?: string;
  /** The caller's key that serves a direct BYOK provider (`getDirectByokKeyLabel`). */
  directByokKeyLabel?: string;
  /**
   * The id model-specific request fixes classify the request by, such as the Claude tool schema
   * repairs, when the requested id does not name the served model: the upstream id of a private
   * provider model requested under its private provider id, which the organization names freely.
   */
  modelFamilyId?: string;
  apiUrl: string;
  apiUrlOverrides: ProviderApiUrlOverrides;
  disableUrlSuffix: boolean;
  /** A literal key (BYOK, custom, local fake), or the Kilo gateway key read per request. */
  apiKey: string | ServerSecretApiKey;
  /** Uses bearer authorization unless the provider requires an x-api-key header. */
  apiKeyHeader: 'x-api-key' | null;
  /**
   * Sends the request through apps/ai-gateway-secure-proxy. `apiUrl` and
   * `disableUrlSuffix` then describe the upstream behind the proxy, and
   * `apiKey` is unused: the proxy is authenticated with an STS service token.
   */
  secureProxy?: SecureProxyRoute;
  /** Signs each request with AWS SigV4 for Amazon Bedrock; `apiKey` is then unused. */
  awsBedrock?: CustomLlmAwsBedrockCredentials;
  supportedChatApis: ReadonlyArray<GatewayChatApiKind>;
  responseTransforms: ProviderResponseTransforms | null;
  transformRequest(context: TransformRequestContext): Promise<void>;
};
