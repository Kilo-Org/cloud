import type {
  ByokPrivateBedrockEndpoint,
  ByokPrivateProviderReasoningFormat,
  ByokPrivateProviderType,
  ByokPrivateVertexModelFamily,
  CustomLlmApiKind,
  DirectByokModelFlag,
  ReasoningEffort,
  ReasoningOption,
} from '@kilocode/db/schema-types';

// Apart from the form helpers, so `private-provider-kind.ts` can use them without a cycle.

export type HeaderRow = { name: string; value: string };

/** An effort the upstream rejects and the effort sent instead; empty until chosen. */
export type EffortMapRow = { from: ReasoningEffort | ''; to: ReasoningEffort | '' };

export type PrivateModelRow = {
  /** A stable React key; not saved. */
  rowKey: string;
  id: string;
  internal_id: string;
  name: string;
  context_length: string;
  max_completion_tokens: string;
  /** Kept as stored, so flags the form does not edit, such as `recommended`, survive. */
  flags: DirectByokModelFlag[];
  /** Amazon Bedrock only; null takes the one the upstream id suggests (`suggestBedrockEndpoint`). */
  endpoint: ByokPrivateBedrockEndpoint | null;
  /** Google Vertex AI only; null takes the one the upstream id suggests (`suggestVertexFamily`). */
  family: ByokPrivateVertexModelFamily | null;
  /** Null follows the key's catalog mode. */
  serve_catalog_models: boolean | null;
  /** Standard providers only. Null follows the provider, including when it changes. */
  client_api: CustomLlmApiKind | null;
  reasoning_format: ByokPrivateProviderReasoningFormat | null;
  send_prompt_cache_key: boolean | null;
  send_max_completion_tokens: boolean | null;
  /** The request option overrides below replace the private provider's entirely; null follows it. */
  extra_headers: HeaderRow[] | null;
  /** JSON text; an empty override sends no extra body fields. */
  extra_body: string | null;
  /** One path per line. */
  remove_from_body: string | null;
  reasoning_effort_map: EffortMapRow[] | null;
  /** Null guesses the options from the model ID. */
  reasoning_options: ReasoningOption[] | null;
};

/**
 * The form holds the connection settings of every type, so switching the type keeps what was
 * entered; `buildPrivateProviderDefinition` saves only the ones the chosen type has.
 */
export type PrivateProviderForm = {
  type: ByokPrivateProviderType;
  name: string;
  base_url: string;
  /** Amazon Bedrock. */
  region: string;
  /** Google Vertex AI. */
  project: string;
  location: string;
  api_kinds: CustomLlmApiKind[];
  client_api: CustomLlmApiKind;
  reasoning_format: ByokPrivateProviderReasoningFormat;
  send_prompt_cache_key: boolean;
  send_max_completion_tokens: boolean;
  disable_url_suffix: boolean;
  extra_headers: HeaderRow[];
  /** JSON text; empty sets none. */
  extra_body: string;
  /** One path per line. */
  remove_from_body: string;
  reasoning_effort_map: EffortMapRow[];
  models: PrivateModelRow[];
};
