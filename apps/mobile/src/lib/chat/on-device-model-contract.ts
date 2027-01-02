// Generated from apps/mobile/src/lib/chat/on-device-model-contract.json. Do not edit by hand.

export const ON_DEVICE_STATUS = {
  available: 'available',
  downloadable: 'downloadable',
  downloading: 'downloading',
  unavailable: 'unavailable',
} as const;

export type OnDeviceModelStatus = (typeof ON_DEVICE_STATUS)[keyof typeof ON_DEVICE_STATUS];

export const ON_DEVICE_AVAILABILITY_KEYS = [
  'status',
  'reason',
  'modelId',
  'contextWindow',
  'maxOutputTokens',
  'maxInputTokens',
  'systemInstructions',
  'tokenCounting',
  'images',
  'maxImages',
  'tools',
  'accounting',
] as const;

export type OnDeviceAvailabilityKey = (typeof ON_DEVICE_AVAILABILITY_KEYS)[number];

export const ON_DEVICE_OPTIONAL_BOOLEAN_DEFAULTS = {
  tokenCounting: 'strict',
  images: false,
  tools: false,
  accounting: false,
} as const;

export const ON_DEVICE_MODEL_REASONS = {
  aicore_incompatible: 'aicore_incompatible',
  apple_intelligence_disabled: 'apple_intelligence_disabled',
  background_use_blocked: 'background_use_blocked',
  battery_quota_exceeded: 'battery_quota_exceeded',
  busy: 'busy',
  cancelled: 'cancelled',
  check_failed: 'check_failed',
  context_exceeded: 'context_exceeded',
  context_window_exceeded: 'context_window_exceeded',
  device_not_eligible: 'device_not_eligible',
  download_incomplete: 'download_incomplete',
  empty_response: 'empty_response',
  generation_failed: 'generation_failed',
  generation_stopped: 'generation_stopped',
  guardrail_violation: 'guardrail_violation',
  images_unsupported: 'images_unsupported',
  incomplete_response: 'incomplete_response',
  insufficient_storage: 'insufficient_storage',
  invalid_image: 'invalid_image',
  invalid_max_tokens: 'invalid_max_tokens',
  invalid_request: 'invalid_request',
  invalid_response: 'invalid_response',
  model_download_required: 'model_download_required',
  model_downloading: 'model_downloading',
  model_not_ready: 'model_not_ready',
  model_unavailable: 'model_unavailable',
  models_unreadable: 'models_unreadable',
  non_append_only_stream: 'non_append_only_stream',
  provider_error: 'provider_error',
  rate_limited: 'rate_limited',
  refusal: 'refusal',
  released: 'released',
  request_processing_failed: 'request_processing_failed',
  request_too_small: 'request_too_small',
  response_processing_failed: 'response_processing_failed',
  system_update_required: 'system_update_required',
  timeout: 'timeout',
  token_count_unavailable: 'token_count_unavailable',
  token_generation_failed: 'token_generation_failed',
  tool_call_unmatched: 'tool_call_unmatched',
  tool_round_missing: 'tool_round_missing',
  tools_closed: 'tools_closed',
  too_many_images: 'too_many_images',
  unsupported_language: 'unsupported_language',
  unsupported_os: 'unsupported_os',
} as const;

export type OnDeviceModelReason =
  (typeof ON_DEVICE_MODEL_REASONS)[keyof typeof ON_DEVICE_MODEL_REASONS];
