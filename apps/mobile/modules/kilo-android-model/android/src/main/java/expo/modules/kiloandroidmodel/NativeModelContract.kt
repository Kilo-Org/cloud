package expo.modules.kiloandroidmodel

/**
 * Mirror of plugins/native-model-contract.json. The drift test keeps this
 * catalog, the Swift mirror and the TypeScript contract in sync.
 */
internal object NativeModelContract {
  val availabilityKeys = setOf(
    "status",
    "reason",
    "modelId",
    "contextWindow",
    "maxOutputTokens",
    "maxInputTokens",
    "systemInstructions",
    "tokenCounting",
    "images",
    "maxImages",
    "tools",
    "accounting"
  )

  val requiredKeys = setOf(
    "status",
    "modelId",
    "contextWindow",
    "maxOutputTokens",
    "systemInstructions"
  )

  val unavailableKeys = setOf(
    "status",
    "reason",
    "modelId",
    "contextWindow",
    "maxOutputTokens",
    "maxInputTokens",
    "systemInstructions"
  )

  const val STATUS_AVAILABLE = "available"
  const val STATUS_UNAVAILABLE = "unavailable"
  const val STATUS_DOWNLOADABLE = "downloadable"
  const val STATUS_DOWNLOADING = "downloading"

  val statuses = setOf(
    STATUS_AVAILABLE,
    STATUS_UNAVAILABLE,
    STATUS_DOWNLOADABLE,
    STATUS_DOWNLOADING
  )

  val optionalBooleanDefaults = mapOf(
    "images" to false,
    "tools" to false,
    "accounting" to false
  )

  val strictOptionalBooleans = setOf("tokenCounting")
  val unknownNumbers = setOf("maxInputTokens")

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
  const val REASON_MISSING_TERMINAL_EVENT = "missing_terminal_event"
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
  const val REASON_TOO_MANY_IMAGES = "too_many_images"
  const val REASON_TOOL_CALL_UNMATCHED = "tool_call_unmatched"
  const val REASON_TOOL_ROUND_MISSING = "tool_round_missing"
  const val REASON_TOOLS_CLOSED = "tools_closed"
  const val REASON_TOOLS_REFUSED = "tools_refused"
  const val REASON_UNSUPPORTED_LANGUAGE = "unsupported_language"
  const val REASON_UNSUPPORTED_OS = "unsupported_os"

  val reasons = setOf(
    REASON_AICORE_INCOMPATIBLE,
    REASON_APPLE_INTELLIGENCE_DISABLED,
    REASON_BACKGROUND_USE_BLOCKED,
    REASON_BATTERY_QUOTA_EXCEEDED,
    REASON_BUSY,
    REASON_CANCELLED,
    REASON_CHECK_FAILED,
    REASON_CONTEXT_EXCEEDED,
    REASON_CONTEXT_WINDOW_EXCEEDED,
    REASON_DEVICE_NOT_ELIGIBLE,
    REASON_DOWNLOAD_INCOMPLETE,
    REASON_EMPTY_RESPONSE,
    REASON_GENERATION_FAILED,
    REASON_GENERATION_STOPPED,
    REASON_GUARDRAIL_VIOLATION,
    REASON_IMAGES_UNSUPPORTED,
    REASON_INCOMPLETE_RESPONSE,
    REASON_INSUFFICIENT_STORAGE,
    REASON_INVALID_IMAGE,
    REASON_INVALID_MAX_TOKENS,
    REASON_INVALID_REQUEST,
    REASON_INVALID_RESPONSE,
    REASON_MISSING_TERMINAL_EVENT,
    REASON_MODEL_DOWNLOAD_REQUIRED,
    REASON_MODEL_DOWNLOADING,
    REASON_MODEL_NOT_READY,
    REASON_MODEL_UNAVAILABLE,
    REASON_MODELS_UNREADABLE,
    REASON_NON_APPEND_ONLY_STREAM,
    REASON_PROVIDER_ERROR,
    REASON_RATE_LIMITED,
    REASON_REFUSAL,
    REASON_RELEASED,
    REASON_REQUEST_PROCESSING_FAILED,
    REASON_REQUEST_TOO_SMALL,
    REASON_RESPONSE_PROCESSING_FAILED,
    REASON_SYSTEM_UPDATE_REQUIRED,
    REASON_TIMEOUT,
    REASON_TOKEN_COUNT_UNAVAILABLE,
    REASON_TOKEN_GENERATION_FAILED,
    REASON_TOO_MANY_IMAGES,
    REASON_TOOL_CALL_UNMATCHED,
    REASON_TOOL_ROUND_MISSING,
    REASON_TOOLS_CLOSED,
    REASON_TOOLS_REFUSED,
    REASON_UNSUPPORTED_LANGUAGE,
    REASON_UNSUPPORTED_OS
  )
}
