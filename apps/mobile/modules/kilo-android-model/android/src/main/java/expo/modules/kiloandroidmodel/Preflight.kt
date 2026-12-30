package expo.modules.kiloandroidmodel

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.supervisorScope

/**
 * Runs availability alongside speculative preflight work, but gates the
 * speculative calls on readiness so a status failure returns fast without
 * invoking ML Kit. Each speculative child captures its failure so an
 * unlaunched or unawaited result cannot escape to the coroutine exception
 * handler; the authoritative failure is rethrown in await order after
 * readiness succeeds.
 */
internal suspend fun <I, T> runPreflight(
  availability: suspend () -> Unit,
  decode: suspend () -> I,
  count: suspend (I) -> T,
  limit: suspend () -> Int
): Triple<I, T, Int> = supervisorScope {
  val readiness = async { availability() }
  val decoded = async {
    capture {
      readiness.await()
      decode()
    }
  }
  val limitValue = async {
    capture {
      readiness.await()
      limit()
    }
  }
  val counted = async {
    capture {
      readiness.await()
      count(decoded.await().getOrThrow())
    }
  }
  readiness.await()
  Triple(decoded.await().getOrThrow(), counted.await().getOrThrow(), limitValue.await().getOrThrow())
}

private suspend fun <T> capture(block: suspend () -> T): Result<T> =
  try {
    Result.success(block())
  } catch (error: CancellationException) {
    throw error
  } catch (error: Throwable) {
    Result.failure(error)
  }
