package expo.modules.kiloandroidmodel

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PreflightTest {
  @Test
  fun `availability failure wins without running speculative work`() {
    var uncaught: Throwable? = null
    var decodeCalls = 0
    var countCalls = 0
    var limitCalls = 0
    val handler = CoroutineExceptionHandler { _, error -> uncaught = error }
    runBlocking(handler) {
      val failure = try {
        runPreflight(
          availability = { throw ModelFailure("model_download_required") },
          decode = {
            decodeCalls++
            throw ModelFailure("invalid_image")
          },
          count = {
            countCalls++
            1
          },
          limit = {
            limitCalls++
            throw IllegalStateException("limit")
          }
        )
        null
      } catch (error: ModelFailure) {
        error
      }
      assertEquals("model_download_required", failure?.reason)
    }
    assertEquals(0, decodeCalls)
    assertEquals(0, countCalls)
    assertEquals(0, limitCalls)
    assertNull(uncaught)
  }

  @Test
  fun `speculative failure propagates after availability succeeds`() {
    var uncaught: Throwable? = null
    val handler = CoroutineExceptionHandler { _, error -> uncaught = error }
    runBlocking(handler) {
      val failure = try {
        runPreflight(
          availability = {},
          decode = { throw ModelFailure("invalid_image") },
          count = { 1 },
          limit = { 100 }
        )
        null
      } catch (error: ModelFailure) {
        error
      }
      assertEquals("invalid_image", failure?.reason)
    }
    assertNull(uncaught)
  }

  @Test
  fun `speculative work runs concurrently after availability succeeds`() = runBlocking {
    val decodeStarted = CompletableDeferred<Unit>()
    val limitStarted = CompletableDeferred<Unit>()
    val result = withTimeout(1_000) {
      runPreflight(
        availability = {},
        decode = {
          decodeStarted.complete(Unit)
          limitStarted.await()
          "image"
        },
        count = { decoded -> decoded.length },
        limit = {
          limitStarted.complete(Unit)
          decodeStarted.await()
          100
        }
      )
    }
    assertEquals(Triple("image", 5, 100), result)
  }
}
