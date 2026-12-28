import type { DirectByokProviderMetaId } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-meta';
import type {
  GatewayChatApiKind,
  Provider,
  ProviderApiUrlOverrides,
  ProviderResponseTransforms,
  TransformRequestContext,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type {
  ByokPrivateProviderId,
  GatewayAiSdkProvider,
  DirectByokModel,
  OpenRouterProvider,
} from '@kilocode/db/schema-types';
import type { OpenRouterInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';

export {
  DirectByokModelFlagSchema,
  DirectByokModelSchema,
  DirectByokModelArraySchema,
  type DirectByokModelFlag,
  type DirectByokModel,
} from '@kilocode/db/schema-types';

/**
 * Entry for the `/api/v1/providers` list and the provider policy screens, named after
 * `DIRECT_BYOK_PROVIDERS_META`. Data policy flags describe the whole request path, including any
 * upstream providers the service routes to.
 */
export type DirectByokProviderListing = {
  dataPolicy: Required<OpenRouterProvider['dataPolicy']>;
  /** ISO 3166-1 alpha-2 country of the company that operates the service. */
  headquarters: string;
  icon: NonNullable<OpenRouterProvider['icon']>;
};

/**
 * Upstream routing and authentication derived from a stored credential. Its key is always the
 * literal stored credential, never a Kilo server secret.
 */
export type DirectByokUpstream = Pick<
  Provider,
  | 'apiUrl'
  | 'apiUrlOverrides'
  | 'disableUrlSuffix'
  | 'apiKeyHeader'
  | 'awsBedrock'
  | 'supportedChatApis'
  | 'responseTransforms'
> & { apiKey: string };

export type DirectByokResolveUpstreamInput = {
  /** The decrypted credential stored for the provider. */
  credential: string;
  model: Pick<DirectByokModel, 'id' | 'endpoint'>;
  stream: boolean;
};

/** The AI SDK provider that serves a direct BYOK model; `openrouter` is the default. */
export type DirectByokAiSdkProvider = Exclude<GatewayAiSdkProvider, 'openrouter'>;

/**
 * A provider's AI SDK choice for one model. `aiSdkProvider: undefined` means Chat Completions,
 * which differs from the model-name classification a `null` choice falls back to.
 */
export type DirectByokAiSdkProviderChoice = {
  aiSdkProvider: DirectByokAiSdkProvider | undefined;
};

/**
 * What a direct BYOK transform receives: the request context, plus the served model with the
 * endpoint metadata its definition declares. The route that resolves the credential is the one
 * place that knows the model, so it always passes it.
 */
export type DirectByokTransformRequestContext = TransformRequestContext & {
  provider: Provider & { apiKey: string };
  directByokModel: Readonly<Pick<DirectByokModel, 'id' | 'endpoint'>>;
};

type DirectByokProviderBase = {
  /** models.dev provider key; omitted for providers models.dev does not list. */
  models_dev_id?: string;
  models: () => Promise<ReadonlyArray<DirectByokModel>>;
  transformRequest(context: DirectByokTransformRequestContext): void;
  /**
   * Builds the upstream for a request from the stored credential. Most providers
   * use `apiKeyUpstream`; cloud providers can derive regions or signed requests.
   * The upstream's `supportedChatApis` must match `getDirectByokModelChatApis`.
   */
  resolveUpstream(input: DirectByokResolveUpstreamInput): Promise<DirectByokUpstream>;
  /** The headers the Chat Completions client sends with the stored credential. */
  chatCompletionsHeaders(upstream: DirectByokUpstream): Record<string, string>;
  /**
   * The AI SDK provider this provider chooses for a model, or null to classify the model by name.
   * A choice is authoritative, including `Chat Completions` stated as `aiSdkProvider: undefined`.
   */
  getAiSdkProvider?(model: string): DirectByokAiSdkProviderChoice | null;
  /** The id the upstream knows `model` by, when it differs from `model.id`. */
  upstreamModelId?(model: DirectByokModel): string;
  /**
   * The model's own catalog mode, which overrides the key's (see `servesModelInCatalogMode`), or
   * undefined when the model follows the key.
   */
  catalogModeOverride?(model: Pick<DirectByokModel, 'id'>): boolean | undefined;
};

/**
 * The provider that organization provider allow-lists name for this service. A provider the
 * general provider list already has names it; any other provider gets its own listing under its
 * id, so allow-lists can name every direct BYOK provider.
 */
type StaticDirectByokProviderIdentity = {
  id: DirectByokProviderMetaId;
  private_provider?: undefined;
} & (
  | {
      /** The general provider list entry for the same service. */
      openrouter_inference_provider_id: OpenRouterInferenceProviderId;
      provider_listing?: undefined;
    }
  | {
      openrouter_inference_provider_id?: undefined;
      provider_listing: DirectByokProviderListing;
    }
);

/**
 * An organization's own private provider, built from its key (`ByokPrivateProviderDefinition`). Provider
 * allow-lists cannot name it, so only the organization's model policy applies to it.
 */
type PrivateProviderIdentity = {
  id: ByokPrivateProviderId;
  private_provider: { name: string };
  openrouter_inference_provider_id?: undefined;
  provider_listing?: undefined;
};

/**
 * The chat APIs are known without the credential, so routing can choose between keys, and the
 * BYOK routing preview can explain the choice, without decrypting any key.
 */
export type DirectByokProvider = DirectByokProviderBase &
  (StaticDirectByokProviderIdentity | PrivateProviderIdentity) &
  (
    | {
        /** The chat APIs the upstream serves every model over. */
        supportedChatApis: ReadonlyArray<GatewayChatApiKind>;
        getModelChatApi?: undefined;
        getModelChatApis?: undefined;
      }
    | {
        supportedChatApis?: undefined;
        /** The chat API clients call a model with, for providers where it varies per model. */
        getModelChatApi(model: DirectByokModel): GatewayChatApiKind;
        /** Every chat API the upstream serves the model over; only `getModelChatApi` when unset. */
        getModelChatApis?(model: DirectByokModel): ReadonlyArray<GatewayChatApiKind>;
      }
  );

/** A provider of `DIRECT_BYOK_PROVIDERS`, which every owner's keys can use. */
export type StaticDirectByokProvider = DirectByokProvider &
  StaticDirectByokProviderIdentity & {
    /** The upstream base URL declared by `apiKeyUpstream`. */
    apiUrl: string;
  };

/**
 * How a direct BYOK provider's model list reaches its runtime definition and the database snapshot:
 * static lists ship with the provider, openai-compatible lists should be fetched from the provider's
 * own model endpoint, and models-dev lists come from models.dev (optionally filtered by the
 * provider's own model endpoint).
 */
export type DirectByokModelSyncConfig =
  | { source: 'static' }
  | { source: 'openai-compatible'; modelsUrl?: string }
  | { source: 'models-dev'; modelsUrl?: string; fetchAvailableModels?: boolean };

/**
 * The credential as its own header, for an upstream that does not take a bearer token. Providers
 * that resolve their own upstream use this to state the same default.
 */
export function credentialHeaders(upstream: DirectByokUpstream): Record<string, string> {
  return upstream.apiKeyHeader ? { [upstream.apiKeyHeader]: upstream.apiKey } : {};
}

/**
 * The upstream of a provider that takes the stored credential as a bearer API key, with the chat
 * APIs it serves and the no-op request transform. Spread the result into the provider; a provider
 * that rewrites the request declares its own `transformRequest` after the spread.
 */
export function apiKeyUpstream(upstream: {
  apiUrl: string;
  apiUrlOverrides?: ProviderApiUrlOverrides;
  supportedChatApis: ReadonlyArray<GatewayChatApiKind>;
  responseTransforms: ProviderResponseTransforms | null;
}): Pick<DirectByokProvider, 'resolveUpstream' | 'transformRequest' | 'chatCompletionsHeaders'> & {
  supportedChatApis: ReadonlyArray<GatewayChatApiKind>;
  apiUrl: string;
} {
  return {
    apiUrl: upstream.apiUrl,
    supportedChatApis: upstream.supportedChatApis,
    transformRequest() {},
    chatCompletionsHeaders: credentialHeaders,
    async resolveUpstream({ credential }) {
      return {
        apiUrl: upstream.apiUrl,
        apiUrlOverrides: upstream.apiUrlOverrides ?? {},
        disableUrlSuffix: false,
        apiKey: credential,
        apiKeyHeader: null,
        supportedChatApis: upstream.supportedChatApis,
        responseTransforms: upstream.responseTransforms,
      };
    },
  };
}

/** The favicon a provider's own site serves, which the provider list shows next to its name. */
function faviconIcon(siteUrl: string): DirectByokProviderListing['icon'] {
  return {
    url: `https://t0.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=${siteUrl}&size=256`,
  };
}

/**
 * The listing a direct BYOK provider publishes: the policy flags and links it states, with the one
 * data policy every such listing shares supplied here.
 */
export function providerListing(listing: {
  siteUrl: string;
  headquarters: string;
  iconTreatment?: 'mono';
  noTraining: boolean;
  zdr: boolean;
  termsOfServiceURL: string;
  privacyPolicyURL: string;
}): DirectByokProviderListing {
  return {
    dataPolicy: {
      noTraining: listing.noTraining,
      zdr: listing.zdr,
      canPublish: false,
      termsOfServiceURL: listing.termsOfServiceURL,
      privacyPolicyURL: listing.privacyPolicyURL,
    },
    headquarters: listing.headquarters,
    icon: {
      ...faviconIcon(listing.siteUrl),
      ...(listing.iconTreatment && { treatment: listing.iconTreatment }),
    },
  };
}

export const COMPATIBLE_USER_AGENT = 'Kilo-Code/5.12';
