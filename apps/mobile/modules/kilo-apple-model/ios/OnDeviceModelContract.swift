// Generated from apps/mobile/src/lib/chat/on-device-model-contract.json. Do not edit by hand.

enum OnDeviceModelContract {
  static let statusAvailable = "available"
  static let statusDownloadable = "downloadable"
  static let statusDownloading = "downloading"
  static let statusUnavailable = "unavailable"
  static let keyStatus = "status"
  static let keyReason = "reason"
  static let keyModelId = "modelId"
  static let keyContextWindow = "contextWindow"
  static let keyMaxOutputTokens = "maxOutputTokens"
  static let keyMaxInputTokens = "maxInputTokens"
  static let keySystemInstructions = "systemInstructions"
  static let keyTokenCounting = "tokenCounting"
  static let keyImages = "images"
  static let keyMaxImages = "maxImages"
  static let keyTools = "tools"
  static let keyAccounting = "accounting"
  static let reasonAicoreIncompatible = "aicore_incompatible"
  static let reasonAppleIntelligenceDisabled = "apple_intelligence_disabled"
  static let reasonBackgroundUseBlocked = "background_use_blocked"
  static let reasonBatteryQuotaExceeded = "battery_quota_exceeded"
  static let reasonBusy = "busy"
  static let reasonCancelled = "cancelled"
  static let reasonCheckFailed = "check_failed"
  static let reasonContextExceeded = "context_exceeded"
  static let reasonContextWindowExceeded = "context_window_exceeded"
  static let reasonDeviceNotEligible = "device_not_eligible"
  static let reasonDownloadIncomplete = "download_incomplete"
  static let reasonEmptyResponse = "empty_response"
  static let reasonGenerationFailed = "generation_failed"
  static let reasonGenerationStopped = "generation_stopped"
  static let reasonGuardrailViolation = "guardrail_violation"
  static let reasonImagesUnsupported = "images_unsupported"
  static let reasonIncompleteResponse = "incomplete_response"
  static let reasonInsufficientStorage = "insufficient_storage"
  static let reasonInvalidImage = "invalid_image"
  static let reasonInvalidMaxTokens = "invalid_max_tokens"
  static let reasonInvalidRequest = "invalid_request"
  static let reasonInvalidResponse = "invalid_response"
  static let reasonModelDownloadRequired = "model_download_required"
  static let reasonModelDownloading = "model_downloading"
  static let reasonModelNotReady = "model_not_ready"
  static let reasonModelUnavailable = "model_unavailable"
  static let reasonModelsUnreadable = "models_unreadable"
  static let reasonNonAppendOnlyStream = "non_append_only_stream"
  static let reasonProviderError = "provider_error"
  static let reasonRateLimited = "rate_limited"
  static let reasonRefusal = "refusal"
  static let reasonReleased = "released"
  static let reasonRequestProcessingFailed = "request_processing_failed"
  static let reasonRequestTooSmall = "request_too_small"
  static let reasonResponseProcessingFailed = "response_processing_failed"
  static let reasonSystemUpdateRequired = "system_update_required"
  static let reasonTimeout = "timeout"
  static let reasonTokenCountUnavailable = "token_count_unavailable"
  static let reasonTokenGenerationFailed = "token_generation_failed"
  static let reasonToolCallUnmatched = "tool_call_unmatched"
  static let reasonToolRoundMissing = "tool_round_missing"
  static let reasonToolsClosed = "tools_closed"
  static let reasonTooManyImages = "too_many_images"
  static let reasonUnsupportedLanguage = "unsupported_language"
  static let reasonUnsupportedOs = "unsupported_os"

  static let availabilityStatuses = [
    statusAvailable,
    statusDownloadable,
    statusDownloading,
    statusUnavailable,
  ]
  static let availabilityKeys = [
    keyStatus,
    keyReason,
    keyModelId,
    keyContextWindow,
    keyMaxOutputTokens,
    keyMaxInputTokens,
    keySystemInstructions,
    keyTokenCounting,
    keyImages,
    keyMaxImages,
    keyTools,
    keyAccounting,
  ]
  static let optionalBooleanAbsentEqualsFalse = [keyImages, keyTools, keyAccounting]
  static let strictOptionalBooleanKeys = [keyTokenCounting]
}
