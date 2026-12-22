import { addCacheBreakpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/request-helpers';
import type {
  CustomLlmApiConfig,
  CustomLlmAwsBedrockCredentials,
  CustomLlmSecureProxyCredentials,
} from '@kilocode/db';
import {
  ReasoningDetailsTransform,
  type GatewayChatApiKind,
  type Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { removeConfiguredRequestFields } from '@kilocode/web-shared/lib/ai-gateway/providers/delete-at-path';
import { removeOverriddenClientEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/request-helpers';
import { sanitizeJsonRefToolResults } from '@kilocode/web-shared/lib/ai-gateway/providers/sanitize-json-ref-tool-results';
import { generateProviderSpecificHash } from '@kilocode/web-shared/lib/ai-gateway/providerHash';
import { applyReasoningEffortMap } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/reasoning-effort-map';
import { applyMistralDefaultReasoningEffort } from '@kilocode/web-shared/lib/ai-gateway/providers/mistral';

export type DirectUpstreamAuth =
  | { type: 'api_key'; apiKey: string; apiKeyHeader: 'x-api-key' | null }
  | { type: 'secure_proxy'; credentials: CustomLlmSecureProxyCredentials }
  | { type: 'aws_bedrock'; credentials: CustomLlmAwsBedrockCredentials };

function resolveRouting(
  upstream: CustomLlmApiConfig,
  auth: DirectUpstreamAuth
): Pick<Provider, 'apiUrl' | 'apiKey' | 'apiKeyHeader' | 'secureProxy' | 'awsBedrock'> {
  switch (auth.type) {
    case 'api_key':
      return { apiUrl: upstream.base_url, apiKey: auth.apiKey, apiKeyHeader: auth.apiKeyHeader };
    case 'aws_bedrock':
      return {
        apiUrl: upstream.base_url,
        apiKey: '',
        apiKeyHeader: null,
        awsBedrock: auth.credentials,
      };
    case 'secure_proxy':
      return {
        apiUrl: auth.credentials.config.url,
        apiKey: '',
        apiKeyHeader: null,
        secureProxy: {
          url: upstream.base_url,
          upstreamAuthHeaders: auth.credentials.config.extra_headers ?? {},
        },
      };
  }
}

export function buildDirectProvider(
  type: 'custom' | 'custom-public' | 'partner',
  supportedChatApis: ReadonlyArray<GatewayChatApiKind>,
  upstream: CustomLlmApiConfig,
  auth: DirectUpstreamAuth
): Provider {
  return {
    type,
    ...resolveRouting(upstream, auth),
    apiUrlOverrides: {},
    disableUrlSuffix: upstream.disable_url_suffix ?? false,
    supportedChatApis,
    responseTransforms: upstream.reasoning_details_transform ?? null,
    async transformRequest(context) {
      if (upstream.reasoning_details_transform === ReasoningDetailsTransform.MistralThinking) {
        applyMistralDefaultReasoningEffort(context.request);
      }
      applyReasoningEffortMap(context.request, upstream.reasoning_effort_map);
      const body = context.request.body as Record<string, unknown>;
      removeConfiguredRequestFields(body, upstream.remove_from_body);
      if (upstream.reasoning_details_transform) {
        removeOverriddenClientEffort(context.request, upstream.extra_body);
      }
      Object.assign(body, upstream.extra_body ?? {});
      if (upstream.extra_headers) {
        Object.assign(context.extraHeaders, upstream.extra_headers);
      }
      if (upstream.user_hash_as_mt_user_id) {
        for (const key of Object.keys(context.extraHeaders)) {
          if (key.toLowerCase() === 'mt-user-id') {
            delete context.extraHeaders[key];
          }
        }
        context.extraHeaders['Mt-User-Id'] =
          'kilo:' + generateProviderSpecificHash(context.kilo_user_id, context.provider);
      }
      if (upstream.internal_id === undefined) {
        delete body.model;
      } else {
        body.model = upstream.internal_id;
      }
      if (upstream.add_cache_breakpoints) {
        addCacheBreakpoints(context.request);
      }
      if (upstream.sanitize_ref_fields) {
        sanitizeJsonRefToolResults(context.request);
      }
    },
  };
}
