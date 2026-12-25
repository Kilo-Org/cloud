package com.kilocode.homewidgetrefresh

import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Runs queued grant revocations with bounded concurrency, isolating failures so one bad grant
 * never aborts its siblings. The caller persists the returned revoked IDs in a single batch once
 * every started revocation settles.
 */
internal object HomeWidgetRevocationQueue {
  const val MAX_CONCURRENCY = 4

  data class Result(
    val revoked: Set<String>,
    val failed: Boolean,
    val interrupted: Boolean,
  )

  data class Commit(
    val remaining: Set<String>,
    val write: Boolean,
    val remove: Boolean,
    val retry: Boolean,
  )

  private enum class Outcome { REVOKED, FAILED, INTERRUPTED }

  private class Task(val id: String) {
    @Volatile var outcome: Outcome? = null
  }

  /** A pass with no successful revocation leaves storage untouched and asks WorkManager to retry. */
  fun skipCommit(revoked: Set<String>, failed: Boolean, interrupted: Boolean): Boolean {
    return revoked.isEmpty() && (failed || interrupted)
  }

  /**
   * Folds this pass's successful revocations into the latest queue snapshot. Grants queued while
   * revocations were in flight stay in `remaining`, and a non-empty remainder asks WorkManager for
   * another pass.
   */
  fun commit(
    snapshot: Set<String>,
    revoked: Set<String>,
    failed: Boolean,
    interrupted: Boolean,
  ): Commit {
    val remaining = mutableSetOf<String>()
    for (id in snapshot) {
      if (!revoked.contains(id)) remaining.add(id)
    }
    val write = revoked.isNotEmpty()
    return Commit(
      remaining,
      write,
      write && remaining.isEmpty(),
      failed || interrupted || remaining.isNotEmpty(),
    )
  }

  fun drain(ids: Collection<String>, revoke: (String) -> Boolean): Result {
    if (ids.isEmpty()) return Result(emptySet(), failed = false, interrupted = false)
    if (ids.size == 1) return drainOne(ids.first(), revoke)
    if (Thread.currentThread().isInterrupted) {
      return Result(emptySet(), failed = true, interrupted = true)
    }

    val tasks = ids.map { Task(it) }
    val executor = Executors.newFixedThreadPool(minOf(MAX_CONCURRENCY, tasks.size))
    var interrupted = false
    try {
      for (task in tasks) {
        executor.execute {
          val outcome = runCatching { revoke(task.id) }.fold(
            onSuccess = { ok ->
              if (ok) {
                Outcome.REVOKED
              } else if (Thread.currentThread().isInterrupted) {
                Thread.currentThread().interrupt()
                Outcome.INTERRUPTED
              } else {
                Outcome.FAILED
              }
            },
            onFailure = { error ->
              if (error is InterruptedException || Thread.currentThread().isInterrupted) {
                Thread.currentThread().interrupt()
                Outcome.INTERRUPTED
              } else {
                Outcome.FAILED
              }
            },
          )
          task.outcome = outcome
        }
      }
      executor.shutdown()
      // Always account for every started revocation before snapshotting the batch. On interruption
      // this cancels queued work, interrupts running revocations, and keeps waiting for started
      // workers so a late success is not left queued for a duplicate request.
      while (true) {
        try {
          if (executor.awaitTermination(Long.MAX_VALUE, TimeUnit.NANOSECONDS)) break
        } catch (_: InterruptedException) {
          interrupted = true
          executor.shutdownNow()
        }
      }
      if (Thread.currentThread().isInterrupted) interrupted = true
    } finally {
      executor.shutdownNow()
      if (interrupted) Thread.currentThread().interrupt()
    }

    val revoked = LinkedHashSet<String>()
    var failed = interrupted
    var anyInterrupted = interrupted
    for (task in tasks) {
      when (task.outcome) {
        Outcome.REVOKED -> revoked.add(task.id)
        Outcome.FAILED -> failed = true
        Outcome.INTERRUPTED -> {
          failed = true
          anyInterrupted = true
        }
        null -> failed = true
      }
    }
    return Result(revoked, failed, anyInterrupted)
  }

  private fun drainOne(id: String, revoke: (String) -> Boolean): Result {
    if (Thread.currentThread().isInterrupted) {
      return Result(emptySet(), failed = true, interrupted = true)
    }
    return runCatching { revoke(id) }.fold(
      onSuccess = { ok ->
        if (Thread.currentThread().isInterrupted) {
          Thread.currentThread().interrupt()
          Result(if (ok) setOf(id) else emptySet(), failed = true, interrupted = true)
        } else if (ok) {
          Result(setOf(id), failed = false, interrupted = false)
        } else {
          Result(emptySet(), failed = true, interrupted = false)
        }
      },
      onFailure = { error ->
        val wasInterrupted = error is InterruptedException || Thread.currentThread().isInterrupted
        if (wasInterrupted) Thread.currentThread().interrupt()
        Result(emptySet(), failed = true, interrupted = wasInterrupted)
      },
    )
  }
}
