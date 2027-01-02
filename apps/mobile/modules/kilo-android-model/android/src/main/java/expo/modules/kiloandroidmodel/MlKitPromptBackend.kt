package expo.modules.kiloandroidmodel

import android.graphics.BitmapFactory
import android.util.Base64
import androidx.annotation.RequiresApi
import com.google.mlkit.genai.common.DownloadStatus
import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.common.GenAiException
import com.google.mlkit.genai.prompt.Candidate
import com.google.mlkit.genai.prompt.GenerateContentRequest
import com.google.mlkit.genai.prompt.Generation
import com.google.mlkit.genai.prompt.ImagePart
import kotlinx.coroutines.CancellationException
import com.google.mlkit.genai.prompt.TextPart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * Loaded only on API 26+. Never move ML Kit types into the Expo bridge.
 * Maven evidence: genai-prompt beta2 and genai-common beta3 both declare min26,
 * contain no startup components, and publish Kotlin metadata 2.2.
 * beta3/beta4 prompt instead require Kotlin 2.3 metadata. No compiler bypass.
 */
@RequiresApi(26)
internal class MlKitPromptBackend : PromptBackend {
  private val model = Generation.getClient()

  override suspend fun availability(): Map<String, Any> {
    val status = model.checkStatus()
    val name = statusName(status)
    if (status == FeatureStatus.UNAVAILABLE) {
      return unavailableAvailability(OnDeviceModelContract.REASON_MODEL_UNAVAILABLE, name)
    }
    val metadata = mutableMapOf<String, Any>(
      OnDeviceModelContract.KEY_MODEL_ID to "",
      OnDeviceModelContract.KEY_CONTEXT_WINDOW to 0
    )
    try {
      metadata[OnDeviceModelContract.KEY_MODEL_ID] = model.getBaseModelName()
      // getTokenLimit covers input plus output, but input alone must stay under
      // the documented 4000. Advertise the smaller window so the harness
      // compacts before a request could exceed the input limit.
      metadata[OnDeviceModelContract.KEY_CONTEXT_WINDOW] = minOf(
        model.getTokenLimit(),
        MAX_INPUT_TOKENS + 1
      )
    } catch (error: CancellationException) {
      throw error
    } catch (error: Exception) {
      // Preserve the observed downloadable/downloading status even if AICore
      // cannot provide metadata before assets have finished downloading.
      metadata[OnDeviceModelContract.KEY_REASON] = classify(error)
    }
    return metadata + mapOf(
      OnDeviceModelContract.KEY_STATUS to name,
      OnDeviceModelContract.KEY_MAX_OUTPUT_TOKENS to MAX_OUTPUT_TOKENS,
      OnDeviceModelContract.KEY_MAX_INPUT_TOKENS to MAX_INPUT_TOKENS,
      // beta2 has no SystemInstruction request field, on any model version.
      OnDeviceModelContract.KEY_SYSTEM_INSTRUCTIONS to false,
      // ML Kit has no image capability query. The Prompt API reads an image
      // with text on every device it supports; beta2 takes one per request.
      OnDeviceModelContract.KEY_IMAGES to true,
      OnDeviceModelContract.KEY_MAX_IMAGES to MAX_IMAGES
    )
  }

  override suspend fun download(emit: (Map<String, Any>) -> Unit) {
    when (model.checkStatus()) {
      FeatureStatus.UNAVAILABLE -> throw ModelFailure(OnDeviceModelContract.REASON_MODEL_UNAVAILABLE)
      FeatureStatus.AVAILABLE -> {
        emit(mapOf("status" to "available"))
        return
      }
    }
    var completed = false
    var total = 0L
    var lastPercent = NO_PROGRESS
    model.download().collect { status ->
      currentCoroutineContext().ensureActive()
      when (status) {
        is DownloadStatus.DownloadStarted -> {
          total = status.bytesToDownload
          lastPercent = displayedPercent(0L, total)
          emit(progress(0L, total))
        }
        is DownloadStatus.DownloadProgress -> {
          val percent = displayedPercent(status.totalBytesDownloaded, total)
          if (percent != lastPercent) {
            lastPercent = percent
            emit(progress(status.totalBytesDownloaded, total))
          }
        }
        DownloadStatus.DownloadCompleted -> {
          completed = true
          emit(mapOf("status" to "available"))
        }
        is DownloadStatus.DownloadFailed -> throw status.e
      }
    }
    if (!completed) throw ModelFailure(OnDeviceModelContract.REASON_DOWNLOAD_INCOMPLETE)
  }

  override suspend fun countTokens(request: ModelRequest): Int {
    requireAvailable()
    return model.countTokens(nativeRequest(request, request.maxTokens, imageOf(request))).totalTokens
  }

  override suspend fun generate(
    request: ModelRequest,
    emit: (String) -> Unit
  ): Map<String, Any> {
    // Availability, token-limit metadata, image decoding, and token counting are
    // independent ML Kit calls. Launch them concurrently, gated on availability,
    // so a model status failure remains authoritative and skips speculative work.
    val (image, inputTokens, tokenLimit) = runPreflight(
      availability = { requireAvailable() },
      decode = { imageOf(request) },
      count = { decoded ->
        // countTokens measures input only, so the output ceiling does not change it.
        model.countTokens(nativeRequest(request, request.maxTokens, decoded)).totalTokens
      },
      limit = { model.getTokenLimit() }
    )
    val room = tokenLimit.toLong() - inputTokens
    if (inputTokens > MAX_INPUT_TOKENS || room < 1) {
      throw ModelFailure(OnDeviceModelContract.REASON_CONTEXT_EXCEEDED)
    }
    // The requested ceiling is a wall, not a target: fit the answer in what the
    // total limit leaves after this input instead of refusing the request.
    val nativeRequest = nativeRequest(request, minOf(request.maxTokens.toLong(), room).toInt(), image)
    var finishReason: Int? = null
    model.generateContentStream(nativeRequest).collect { chunk ->
      currentCoroutineContext().ensureActive()
      val candidate = chunk.candidates.singleOrNull()
        ?: throw ModelFailure(OnDeviceModelContract.REASON_INVALID_RESPONSE)
      // Documented stream values contain new text, not cumulative snapshots.
      if (candidate.text.isNotEmpty()) emit(candidate.text)
      candidate.finishReason?.let { finishReason = it }
    }
    currentCoroutineContext().ensureActive()
    val stop = when (finishReason) {
      Candidate.FinishReason.STOP -> "end"
      Candidate.FinishReason.MAX_TOKENS -> "maxTokens"
      // OTHER is not documented as a refusal; never fabricate that classification.
      Candidate.FinishReason.OTHER -> throw ModelFailure(OnDeviceModelContract.REASON_GENERATION_STOPPED)
      else -> throw ModelFailure(OnDeviceModelContract.REASON_INCOMPLETE_RESPONSE)
    }
    // CountTokensResponse measures input, not provider-reported generated usage.
    // Do not count an output TextPart and misrepresent input framing as output tokens.
    return mapOf("stop" to stop, "inputTokens" to inputTokens, "usageSource" to "counted")
  }

  private suspend fun requireAvailable() {
    when (model.checkStatus()) {
      FeatureStatus.AVAILABLE -> Unit
      FeatureStatus.DOWNLOADABLE ->
        throw ModelFailure(OnDeviceModelContract.REASON_MODEL_DOWNLOAD_REQUIRED)
      FeatureStatus.DOWNLOADING -> throw ModelFailure(OnDeviceModelContract.REASON_MODEL_DOWNLOADING)
      else -> throw ModelFailure(OnDeviceModelContract.REASON_MODEL_UNAVAILABLE)
    }
  }

  // JavaScript sends at most MAX_IMAGES and turns older ones into a text marker.
  private suspend fun imageOf(request: ModelRequest): ImagePart? {
    val images = request.messages.flatMap { it.images }
    if (images.size > MAX_IMAGES) throw ModelFailure(OnDeviceModelContract.REASON_TOO_MANY_IMAGES)
    val image = images.singleOrNull() ?: return null
    val bitmap = withContext(Dispatchers.Default) {
      val bytes = try {
        Base64.decode(image.data, Base64.DEFAULT)
      } catch (error: IllegalArgumentException) {
        null
      }
      bytes?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
    } ?: throw ModelFailure(OnDeviceModelContract.REASON_INVALID_IMAGE)
    return ImagePart(bitmap)
  }

  private fun nativeRequest(
    request: ModelRequest,
    maxTokens: Int,
    image: ImagePart?
  ): GenerateContentRequest {
    // beta2's actual request API accepts TextPart, or one ImagePart with a
    // TextPart, not role-bearing messages. Render all supplied roles and text
    // explicitly, with JSON escaping so a message cannot become a structural
    // turn. This is prompt rendering only: there is no retained conversation,
    // context shifting, or native tool engine.
    val messages = JSONArray()
    request.messages.forEach { message ->
      val entry = JSONObject().put("role", message.role).put("text", message.text)
      if (message.images.isNotEmpty()) entry.put("attachedImage", true)
      messages.put(entry)
    }
    val transcript = JSONObject()
      .put("system", request.system)
      .put("messages", messages)
    val imageNote = if (image == null) "" else "The attached image was shared with the " +
      "message whose attachedImage field is true. "
    val text = "Continue the supplied conversation as the assistant. Follow the system " +
      "instructions in the system field. The messages array is the complete ordered " +
      "conversation history; role identifies each speaker. " + imageNote + "Return only " +
      "the next assistant message, not JSON or a transcript.\n" + transcript.toString()
    val builder = if (image == null) {
      GenerateContentRequest.Builder(TextPart(text))
    } else {
      GenerateContentRequest.Builder(image, TextPart(text))
    }
    return builder.apply {
      candidateCount = 1
      maxOutputTokens = maxTokens
    }.build()
  }

  private fun displayedPercent(downloaded: Long, total: Long): Int =
    if (total <= 0) {
      NO_PROGRESS
    } else {
      (downloaded.coerceIn(0L, total) * 100 / total).toInt().coerceIn(0, 100)
    }

  private fun progress(downloaded: Long, total: Long): Map<String, Any> =
    if (total > 0) {
      mapOf("status" to "downloading", "bytesDownloaded" to downloaded, "bytesToDownload" to total)
    } else {
      mapOf("status" to "downloading", "bytesDownloaded" to downloaded)
    }

  override fun classify(error: Throwable): String {
    if (error is ModelFailure) return error.reason
    return when ((error as? GenAiException)?.errorCode) {
      GenAiException.ErrorCode.BUSY -> OnDeviceModelContract.REASON_BUSY
      GenAiException.ErrorCode.PER_APP_BATTERY_USE_QUOTA_EXCEEDED ->
        OnDeviceModelContract.REASON_BATTERY_QUOTA_EXCEEDED
      GenAiException.ErrorCode.BACKGROUND_USE_BLOCKED ->
        OnDeviceModelContract.REASON_BACKGROUND_USE_BLOCKED
      GenAiException.ErrorCode.CANCELLED -> OnDeviceModelContract.REASON_CANCELLED
      GenAiException.ErrorCode.NOT_AVAILABLE -> OnDeviceModelContract.REASON_MODEL_UNAVAILABLE
      GenAiException.ErrorCode.REQUEST_TOO_LARGE -> OnDeviceModelContract.REASON_CONTEXT_EXCEEDED
      GenAiException.ErrorCode.REQUEST_TOO_SMALL -> OnDeviceModelContract.REASON_REQUEST_TOO_SMALL
      GenAiException.ErrorCode.NOT_ENOUGH_DISK_SPACE ->
        OnDeviceModelContract.REASON_INSUFFICIENT_STORAGE
      GenAiException.ErrorCode.NEEDS_SYSTEM_UPDATE ->
        OnDeviceModelContract.REASON_SYSTEM_UPDATE_REQUIRED
      GenAiException.ErrorCode.AICORE_INCOMPATIBLE ->
        OnDeviceModelContract.REASON_AICORE_INCOMPATIBLE
      GenAiException.ErrorCode.REQUEST_PROCESSING_ERROR ->
        OnDeviceModelContract.REASON_REQUEST_PROCESSING_FAILED
      GenAiException.ErrorCode.RESPONSE_PROCESSING_ERROR ->
        OnDeviceModelContract.REASON_RESPONSE_PROCESSING_FAILED
      GenAiException.ErrorCode.RESPONSE_GENERATION_ERROR ->
        OnDeviceModelContract.REASON_GENERATION_FAILED
      else -> OnDeviceModelContract.REASON_PROVIDER_ERROR
    }
  }

  override fun close() = model.close()

  private fun statusName(status: Int): String = when (status) {
    FeatureStatus.AVAILABLE -> OnDeviceModelContract.STATUS_AVAILABLE
    FeatureStatus.DOWNLOADABLE -> OnDeviceModelContract.STATUS_DOWNLOADABLE
    FeatureStatus.DOWNLOADING -> OnDeviceModelContract.STATUS_DOWNLOADING
    else -> OnDeviceModelContract.STATUS_UNAVAILABLE
  }

  internal companion object {
    // Public Prompt guide: input must be under 4000, output range is 1..4096.
    // https://developers.google.com/ml-kit/genai/prompt/android/get-started
    private const val MAX_INPUT_TOKENS = 3999
    // The request parser in PromptBackend.kt bounds maxTokens with this one value.
    const val MAX_OUTPUT_TOKENS = 4096
    // beta2 GenerateContentRequest.Builder takes at most one ImagePart. Multiple
    // images in one request need beta3 (release notes, July 14, 2026).
    private const val MAX_IMAGES = 1
    // Sentinel for indeterminate progress; real displayed percentages are 0..100.
    private const val NO_PROGRESS = -1
  }
}
