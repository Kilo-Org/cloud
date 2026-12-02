import * as z from 'zod';

export const proxyErrorTypeSchema = z.enum([
  'invalid_path',
  'invalid_request',
  'temporarily_unavailable',
  'usage_limit_exceeded',
  'top_up_in_progress',
  'data_collection_required',
  'api_kind_not_supported',
  'byok_error',
  'context_length_exceeded',
  'model_not_allowed',
  'unavailable_model',
  'model_not_found',
  'unsupported_field',
  'authentication_required',
  'missing_client_ip',
  'rate_limit_exceeded',
  'account_restricted',
  'paid_model_auth_required',
  'unsupported_fim_model',
  'unsupported_edit_model',
  'insufficient_credits',
  'provider_not_allowed',
  'byok_key_required',
  'upstream_error',
  'no_free_models_available',
  'organization_auto_configuration',
  'direct_byok_catalog_only',
  'custom_router',
  'auto_routing_unavailable',
  'invalid_auto_decision',
  'upstream_disconnect',
  'client_disconnect',
  'guardrail_blocked',
  'guardrail_unavailable',
  'secure_proxy_credential_misconfigured',
  'provider_credentials_unavailable',
]);

export type ProxyErrorType = z.infer<typeof proxyErrorTypeSchema>;

export const ProxyErrorType = proxyErrorTypeSchema.enum;
