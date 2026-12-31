package expo.modules.kiloandroidmodel

internal object ModelStatus {
  const val AVAILABLE = "available"
  const val UNAVAILABLE = "unavailable"
  const val DOWNLOADABLE = "downloadable"
  const val DOWNLOADING = "downloading"
}

internal object ModelReason {
  const val AICORE_INCOMPATIBLE = "aicore_incompatible"
  const val APPLE_INTELLIGENCE_DISABLED = "apple_intelligence_disabled"
  const val BACKGROUND_USE_BLOCKED = "background_use_blocked"
  const val BATTERY_QUOTA_EXCEEDED = "battery_quota_exceeded"
  const val BUSY = "busy"
  const val CANCELLED = "cancelled"
  const val CHECK_FAILED = "check_failed"
  const val CONTEXT_EXCEEDED = "context_exceeded"
  const val CONTEXT_WINDOW_EXCEEDED = "context_window_exceeded"
  const val DEVICE_NOT_ELIGIBLE = "device_not_eligible"
  const val DOWNLOAD_INCOMPLETE = "download_incomplete"
  const val EMPTY_RESPONSE = "empty_response"
  const val GENERATION_FAILED = "generation_failed"
  const val GENERATION_STOPPED = "generation_stopped"
  const val GUARDRAIL_VIOLATION = "guardrail_violation"
  const val IMAGES_UNSUPPORTED = "images_unsupported"
  const val INCOMPLETE_RESPONSE = "incomplete_response"
  const val INSUFFICIENT_STORAGE = "insufficient_storage"
  const val INVALID_IMAGE = "invalid_image"
  const val INVALID_MAX_TOKENS = "invalid_max_tokens"
  const val INVALID_REQUEST = "invalid_request"
  const val INVALID_RESPONSE = "invalid_response"
  const val MISSING_TERMINAL_EVENT = "missing_terminal_event"
  const val MODEL_DOWNLOAD_REQUIRED = "model_download_required"
  const val MODEL_DOWNLOADING = "model_downloading"
  const val MODEL_NOT_READY = "model_not_ready"
  const val MODEL_UNAVAILABLE = "model_unavailable"
  const val MODELS_UNREADABLE = "models_unreadable"
  const val NON_APPEND_ONLY_STREAM = "non_append_only_stream"
  const val PROVIDER_ERROR = "provider_error"
  const val RATE_LIMITED = "rate_limited"
  const val REFUSAL = "refusal"
  const val RELEASED = "released"
  const val REQUEST_PROCESSING_FAILED = "request_processing_failed"
  const val REQUEST_TOO_SMALL = "request_too_small"
  const val RESPONSE_PROCESSING_FAILED = "response_processing_failed"
  const val SYSTEM_UPDATE_REQUIRED = "system_update_required"
  const val TIMEOUT = "timeout"
  const val TOKEN_COUNT_UNAVAILABLE = "token_count_unavailable"
  const val TOKEN_GENERATION_FAILED = "token_generation_failed"
  const val TOO_MANY_IMAGES = "too_many_images"
  const val TOOL_CALL_UNMATCHED = "tool_call_unmatched"
  const val TOOL_ROUND_MISSING = "tool_round_missing"
  const val TOOLS_CLOSED = "tools_closed"
  const val TOOLS_REFUSED = "tools_refused"
  const val UNSUPPORTED_LANGUAGE = "unsupported_language"
  const val UNSUPPORTED_OS = "unsupported_os"
  const val UNSUPPORTED_SCHEMA = "unsupported_schema"
}

internal interface PromptBackend {
  suspend fun availability(): Map<String, Any>
  suspend fun download(emit: (Map<String, Any>) -> Unit)
  suspend fun countTokens(request: ModelRequest): Int
  suspend fun generate(request: ModelRequest, emit: (String) -> Unit): Map<String, Any>
  fun classify(error: Throwable): String
  fun close()
}

internal class ModelFailure(val reason: String) : Exception(reason)

/**
 * The availability payload of a provider that cannot serve a request: no model
 * identity and no budget to advertise, only [reason] and the reported [status].
 */
internal fun unavailableAvailability(
  reason: String,
  status: String = ModelStatus.UNAVAILABLE
): Map<String, Any> = mapOf(
  "status" to status,
  "reason" to reason,
  "modelId" to "",
  "contextWindow" to 0,
  "maxOutputTokens" to 0,
  "systemInstructions" to false,
  "tokenCounting" to false,
  "images" to false,
  "tools" to false,
  "accounting" to false
)

/** A base64 image as JavaScript sends it. The backend decodes it off the main thread. */
internal data class ModelImage(val media: String, val data: String)

internal data class ModelMessage(
  val role: String,
  val text: String,
  val images: List<ModelImage> = emptyList()
)

internal data class ModelRequest(
  val system: String,
  val messages: List<ModelMessage>,
  val maxTokens: Int
) {
  companion object {
    fun parse(value: Map<String, Any?>): ModelRequest {
      val system = value["system"] as? String ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
      val rawMessages = value["messages"] as? List<*> ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
      if (rawMessages.isEmpty()) throw ModelFailure(ModelReason.INVALID_REQUEST)
      val messages = rawMessages.map { item ->
        val message = item as? Map<*, *> ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        val role = message["role"] as? String ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        val text = message["text"] as? String ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        if (role != "user" && role != "assistant") throw ModelFailure(ModelReason.INVALID_REQUEST)
        ModelMessage(role, text, parseImages(message["images"], role))
      }
      val tokens = (value["maxTokens"] as? Number)?.toDouble()
        ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
      // The backend that serves the request owns the output range it advertises.
      if (!tokens.isFinite() || tokens < 1 || tokens % 1.0 != 0.0 ||
        tokens > MlKitPromptBackend.MAX_OUTPUT_TOKENS
      ) {
        throw ModelFailure(ModelReason.INVALID_MAX_TOKENS)
      }
      return ModelRequest(system, messages, tokens.toInt())
    }

    // Only a user message carries images, and only as a list of media/data pairs.
    private fun parseImages(value: Any?, role: String): List<ModelImage> {
      if (value == null) return emptyList()
      val items = value as? List<*> ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
      if (items.isNotEmpty() && role != "user") throw ModelFailure(ModelReason.INVALID_REQUEST)
      return items.map { item ->
        val image = item as? Map<*, *> ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        val media = image["media"] as? String ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        val data = image["data"] as? String ?: throw ModelFailure(ModelReason.INVALID_REQUEST)
        if (!media.startsWith("image/") || data.isEmpty()) throw ModelFailure(ModelReason.INVALID_IMAGE)
        ModelImage(media, data)
      }
    }
  }
}
