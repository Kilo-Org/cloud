/** Stable on-device status codes shared by the Apple, Android, and GGUF providers. */
export const NATIVE_MODEL_STATUSES = {
  available: 'available',
  unavailable: 'unavailable',
  downloadable: 'downloadable',
  downloading: 'downloading',
} as const;

export type NativeModelStatus = (typeof NATIVE_MODEL_STATUSES)[keyof typeof NATIVE_MODEL_STATUSES];

/**
 * Stable on-device reason codes. These wire values are preserved for backward
 * compatibility and mirrored by `ModelReason` in Kotlin and `AppleModelReason`
 * in Swift.
 */
export const NATIVE_MODEL_REASONS = {
  aicoreIncompatible: 'aicore_incompatible',
  appleIntelligenceDisabled: 'apple_intelligence_disabled',
  backgroundUseBlocked: 'background_use_blocked',
  batteryQuotaExceeded: 'battery_quota_exceeded',
  busy: 'busy',
  cancelled: 'cancelled',
  checkFailed: 'check_failed',
  contextExceeded: 'context_exceeded',
  contextWindowExceeded: 'context_window_exceeded',
  deviceNotEligible: 'device_not_eligible',
  downloadIncomplete: 'download_incomplete',
  emptyResponse: 'empty_response',
  generationFailed: 'generation_failed',
  generationStopped: 'generation_stopped',
  guardrailViolation: 'guardrail_violation',
  imagesUnsupported: 'images_unsupported',
  incompleteResponse: 'incomplete_response',
  insufficientStorage: 'insufficient_storage',
  invalidImage: 'invalid_image',
  invalidMaxTokens: 'invalid_max_tokens',
  invalidRequest: 'invalid_request',
  invalidResponse: 'invalid_response',
  missingTerminalEvent: 'missing_terminal_event',
  modelDownloadRequired: 'model_download_required',
  modelDownloading: 'model_downloading',
  modelNotReady: 'model_not_ready',
  modelUnavailable: 'model_unavailable',
  modelsUnreadable: 'models_unreadable',
  nonAppendOnlyStream: 'non_append_only_stream',
  providerError: 'provider_error',
  rateLimited: 'rate_limited',
  refusal: 'refusal',
  released: 'released',
  requestProcessingFailed: 'request_processing_failed',
  requestTooSmall: 'request_too_small',
  responseProcessingFailed: 'response_processing_failed',
  systemUpdateRequired: 'system_update_required',
  timeout: 'timeout',
  tokenCountUnavailable: 'token_count_unavailable',
  tokenGenerationFailed: 'token_generation_failed',
  tooManyImages: 'too_many_images',
  toolCallUnmatched: 'tool_call_unmatched',
  toolRoundMissing: 'tool_round_missing',
  toolsClosed: 'tools_closed',
  toolsRefused: 'tools_refused',
  unsupportedLanguage: 'unsupported_language',
  unsupportedOs: 'unsupported_os',
  unsupportedSchema: 'unsupported_schema',
} as const;

/** What an on-device provider says about itself. Reasons are stable codes, never raw text. */
export type NativeAvailability = {
  readonly status: NativeModelStatus;
  readonly reason?: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly systemInstructions: boolean;
  readonly tokenCounting?: boolean;
  /** The model reads image parts. Absent means it reads none. */
  readonly images?: boolean;
  /** The most images one request can carry. Absent means no fixed limit. */
  readonly maxImages?: number;
  /** True when the module runs the harness tool loop. Absent means text only. */
  readonly tools?: boolean;
  /** True when the module accepts request accounting identity on resumed tool results. */
  readonly accounting?: boolean;
};

/** Every availability key, exhaustively checked against the type above. */
export const NATIVE_AVAILABILITY_KEYS = {
  status: true,
  reason: true,
  modelId: true,
  contextWindow: true,
  maxOutputTokens: true,
  systemInstructions: true,
  tokenCounting: true,
  images: true,
  maxImages: true,
  tools: true,
  accounting: true,
} as const satisfies Record<keyof NativeAvailability, true>;

const AVAILABILITY_KEY_LIST = Object.keys(NATIVE_AVAILABILITY_KEYS) as (keyof NativeAvailability)[];

/** True only when both answers agree on every availability key. */
export function sameAvailability(a: NativeAvailability, b: NativeAvailability): boolean {
  return AVAILABILITY_KEY_LIST.every(key => a[key] === b[key]);
}

/** The canonical payload for a provider that cannot serve a request. */
export function unavailableAvailability(
  reason: string,
  status: NativeModelStatus = NATIVE_MODEL_STATUSES.unavailable
): NativeAvailability {
  return {
    status,
    reason,
    modelId: '',
    contextWindow: 0,
    maxOutputTokens: 0,
    systemInstructions: false,
    tokenCounting: false,
    images: false,
    tools: false,
    accounting: false,
  };
}
