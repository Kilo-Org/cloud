// Generated from apps/mobile/src/lib/chat/on-device-model-contract.json. Do not edit by hand.

internal object OnDeviceModelContract {
  const val STATUS_AVAILABLE = "available"
  const val STATUS_DOWNLOADABLE = "downloadable"
  const val STATUS_DOWNLOADING = "downloading"
  const val STATUS_UNAVAILABLE = "unavailable"
  const val KEY_STATUS = "status"
  const val KEY_REASON = "reason"
  const val KEY_MODEL_ID = "modelId"
  const val KEY_CONTEXT_WINDOW = "contextWindow"
  const val KEY_MAX_OUTPUT_TOKENS = "maxOutputTokens"
  const val KEY_MAX_INPUT_TOKENS = "maxInputTokens"
  const val KEY_SYSTEM_INSTRUCTIONS = "systemInstructions"
  const val KEY_TOKEN_COUNTING = "tokenCounting"
  const val KEY_IMAGES = "images"
  const val KEY_MAX_IMAGES = "maxImages"
  const val KEY_TOOLS = "tools"
  const val KEY_ACCOUNTING = "accounting"
  const val REASON_AICORE_INCOMPATIBLE = "aicore_incompatible"
  const val REASON_APPLE_INTELLIGENCE_DISABLED = "apple_intelligence_disabled"
  const val REASON_BACKGROUND_USE_BLOCKED = "background_use_blocked"
  const val REASON_BATTERY_QUOTA_EXCEEDED = "battery_quota_exceeded"
  const val REASON_BUSY = "busy"
  const val REASON_CANCELLED = "cancelled"
  const val REASON_CHECK_FAILED = "check_failed"
  const val REASON_CONTEXT_EXCEEDED = "context_exceeded"
  const val REASON_CONTEXT_WINDOW_EXCEEDED = "context_window_exceeded"
  const val REASON_DEVICE_NOT_ELIGIBLE = "device_not_eligible"
  const val REASON_DOWNLOAD_INCOMPLETE = "download_incomplete"
  const val REASON_EMPTY_RESPONSE = "empty_response"
  const val REASON_GENERATION_FAILED = "generation_failed"
  const val REASON_GENERATION_STOPPED = "generation_stopped"
  const val REASON_GUARDRAIL_VIOLATION = "guardrail_violation"
  const val REASON_IMAGES_UNSUPPORTED = "images_unsupported"
  const val REASON_INCOMPLETE_RESPONSE = "incomplete_response"
  const val REASON_INSUFFICIENT_STORAGE = "insufficient_storage"
  const val REASON_INVALID_IMAGE = "invalid_image"
  const val REASON_INVALID_MAX_TOKENS = "invalid_max_tokens"
  const val REASON_INVALID_REQUEST = "invalid_request"
  const val REASON_INVALID_RESPONSE = "invalid_response"
  const val REASON_MODEL_DOWNLOAD_REQUIRED = "model_download_required"
  const val REASON_MODEL_DOWNLOADING = "model_downloading"
  const val REASON_MODEL_NOT_READY = "model_not_ready"
  const val REASON_MODEL_UNAVAILABLE = "model_unavailable"
  const val REASON_MODELS_UNREADABLE = "models_unreadable"
  const val REASON_NON_APPEND_ONLY_STREAM = "non_append_only_stream"
  const val REASON_PROVIDER_ERROR = "provider_error"
  const val REASON_RATE_LIMITED = "rate_limited"
  const val REASON_REFUSAL = "refusal"
  const val REASON_RELEASED = "released"
  const val REASON_REQUEST_PROCESSING_FAILED = "request_processing_failed"
  const val REASON_REQUEST_TOO_SMALL = "request_too_small"
  const val REASON_RESPONSE_PROCESSING_FAILED = "response_processing_failed"
  const val REASON_SYSTEM_UPDATE_REQUIRED = "system_update_required"
  const val REASON_TIMEOUT = "timeout"
  const val REASON_TOKEN_COUNT_UNAVAILABLE = "token_count_unavailable"
  const val REASON_TOKEN_GENERATION_FAILED = "token_generation_failed"
  const val REASON_TOOL_CALL_UNMATCHED = "tool_call_unmatched"
  const val REASON_TOOL_ROUND_MISSING = "tool_round_missing"
  const val REASON_TOOLS_CLOSED = "tools_closed"
  const val REASON_TOO_MANY_IMAGES = "too_many_images"
  const val REASON_UNSUPPORTED_LANGUAGE = "unsupported_language"
  const val REASON_UNSUPPORTED_OS = "unsupported_os"

  val availabilityStatuses = listOf(
    STATUS_AVAILABLE,
    STATUS_DOWNLOADABLE,
    STATUS_DOWNLOADING,
    STATUS_UNAVAILABLE,
  )
  val availabilityKeys = listOf(
    KEY_STATUS,
    KEY_REASON,
    KEY_MODEL_ID,
    KEY_CONTEXT_WINDOW,
    KEY_MAX_OUTPUT_TOKENS,
    KEY_MAX_INPUT_TOKENS,
    KEY_SYSTEM_INSTRUCTIONS,
    KEY_TOKEN_COUNTING,
    KEY_IMAGES,
    KEY_MAX_IMAGES,
    KEY_TOOLS,
    KEY_ACCOUNTING,
  )
  val optionalBooleanAbsentEqualsFalse = listOf(KEY_IMAGES, KEY_TOOLS, KEY_ACCOUNTING)
  val strictOptionalBooleanKeys = listOf(KEY_TOKEN_COUNTING)
}
