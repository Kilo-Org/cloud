package com.kilocode.homewidgetrefresh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

class HomeWidgetRevocationQueueTest {
  @Test
  fun `batch commit removes revoked grants and keeps failed or concurrently queued ones`() {
    val partial = HomeWidgetRevocationQueue.commit(
      snapshot = setOf("revoked", "failed", "queued"),
      revoked = setOf("revoked"),
      failed = true,
      interrupted = false,
    )
    assertEquals(setOf("failed", "queued"), partial.remaining)
    assertTrue(partial.write)
    assertFalse(partial.remove)
    assertTrue(partial.retry)

    val drained = HomeWidgetRevocationQueue.commit(
      snapshot = setOf("revoked"),
      revoked = setOf("revoked"),
      failed = false,
      interrupted = false,
    )
    assertTrue(drained.remaining.isEmpty())
    assertTrue(drained.write)
    assertTrue(drained.remove)
    assertFalse(drained.retry)
  }

  @Test
  fun `all-failed pass skips storage changes`() {
    assertTrue(HomeWidgetRevocationQueue.skipCommit(emptySet(), failed = true, interrupted = false))
    assertFalse(HomeWidgetRevocationQueue.skipCommit(setOf("ok"), failed = true, interrupted = true))
    assertFalse(HomeWidgetRevocationQueue.skipCommit(emptySet(), failed = false, interrupted = false))
  }

  @Test
  fun `empty queue reports no work and no failure`() {
    val result = HomeWidgetRevocationQueue.drain(emptyList()) { error("must not revoke") }
    assertTrue(result.revoked.isEmpty())
    assertFalse(result.failed)
    assertFalse(result.interrupted)
  }

  @Test
  fun `single grant succeeds and failure is reported without throwing`() {
    val ok = HomeWidgetRevocationQueue.drain(listOf("grant-1")) { it == "grant-1" }
    assertEquals(setOf("grant-1"), ok.revoked)
    assertFalse(ok.failed)
    assertFalse(ok.interrupted)

    val declined = HomeWidgetRevocationQueue.drain(listOf("grant-1")) { false }
    assertTrue(declined.revoked.isEmpty())
    assertTrue(declined.failed)

    val thrown = HomeWidgetRevocationQueue.drain(listOf("grant-1")) { throw IllegalStateException("offline") }
    assertTrue(thrown.revoked.isEmpty())
    assertTrue(thrown.failed)
    assertFalse(thrown.interrupted)
  }

  @Test
  fun `multi-grant drain runs with bounded concurrency`() {
    val ids = (1..12).map { "grant-$it" }
    val active = AtomicInteger(0)
    val peak = AtomicInteger(0)
    val started = CountDownLatch(HomeWidgetRevocationQueue.MAX_CONCURRENCY)
    val release = CountDownLatch(1)
    val outcome = AtomicReference<HomeWidgetRevocationQueue.Result>()
    val drainer = Thread {
      outcome.set(
        HomeWidgetRevocationQueue.drain(ids) {
          val now = active.incrementAndGet()
          peak.updateAndGet { maxOf(it, now) }
          started.countDown()
          release.await(2, TimeUnit.SECONDS)
          active.decrementAndGet()
          true
        },
      )
    }
    drainer.start()
    try {
      assertTrue(started.await(2, TimeUnit.SECONDS))
      assertEquals(HomeWidgetRevocationQueue.MAX_CONCURRENCY, peak.get())
    } finally {
      release.countDown()
    }
    drainer.join(3_000)
    assertFalse(drainer.isAlive)
    val result = requireNotNull(outcome.get())
    assertEquals(ids.toSet(), result.revoked)
    assertFalse(result.failed)
    assertFalse(result.interrupted)
    assertTrue(peak.get() <= HomeWidgetRevocationQueue.MAX_CONCURRENCY)
  }

  @Test
  fun `isolates declined grants and thrown exceptions while keeping successful revocations`() {
    val ids = listOf("ok-1", "declined", "boom", "ok-2")
    val result = HomeWidgetRevocationQueue.drain(ids) { id ->
      when (id) {
        "declined" -> false
        "boom" -> throw IllegalStateException("offline")
        else -> true
      }
    }
    assertEquals(setOf("ok-1", "ok-2"), result.revoked)
    assertTrue(result.failed)
    assertFalse(result.interrupted)
  }

  @Test
  fun `interruption in a batch keeps successful grants and reports interruption`() {
    val result = HomeWidgetRevocationQueue.drain(listOf("ok-1", "cancelled", "ok-2")) { id ->
      if (id == "cancelled") throw InterruptedException("cancelled") else true
    }
    assertEquals(setOf("ok-1", "ok-2"), result.revoked)
    assertTrue(result.failed)
    assertTrue(result.interrupted)
  }

  @Test
  fun `already interrupted caller skips revocations and reports interruption`() {
    val calls = AtomicInteger(0)
    try {
      Thread.currentThread().interrupt()
      val result = HomeWidgetRevocationQueue.drain(listOf("grant-1", "grant-2")) {
        calls.incrementAndGet()
        true
      }
      assertEquals(0, calls.get())
      assertTrue(result.revoked.isEmpty())
      assertTrue(result.failed)
      assertTrue(result.interrupted)
      assertTrue(Thread.currentThread().isInterrupted)
    } finally {
      Thread.interrupted()
    }
  }

  @Test
  fun `interrupting the caller cancels queued work and captures a started grant that succeeds anyway`() {
    val ids = (1..6).map { "grant-$it" }
    val started = ConcurrentHashMap.newKeySet<String>()
    val startedLatch = CountDownLatch(HomeWidgetRevocationQueue.MAX_CONCURRENCY)
    val interruptedLatch = CountDownLatch(HomeWidgetRevocationQueue.MAX_CONCURRENCY)
    val release = CountDownLatch(1)
    val outcome = AtomicReference<HomeWidgetRevocationQueue.Result>()
    val callerInterrupted = AtomicBoolean(false)
    val drainer = Thread {
      val result = HomeWidgetRevocationQueue.drain(ids) { id ->
        started.add(id)
        startedLatch.countDown()
        try {
          release.await(5, TimeUnit.SECONDS)
        } catch (_: InterruptedException) {
          interruptedLatch.countDown()
          // A blocking request that ignores cancellation still completes and must be recorded.
          release.await(5, TimeUnit.SECONDS)
        }
        true
      }
      callerInterrupted.set(Thread.currentThread().isInterrupted)
      outcome.set(result)
    }
    drainer.start()
    try {
      assertTrue(startedLatch.await(2, TimeUnit.SECONDS))
      assertEquals(HomeWidgetRevocationQueue.MAX_CONCURRENCY, started.size)
      drainer.interrupt()
      assertTrue(interruptedLatch.await(2, TimeUnit.SECONDS))
      drainer.join(250)
      assertTrue(drainer.isAlive)
      assertEquals(HomeWidgetRevocationQueue.MAX_CONCURRENCY, started.size)
    } finally {
      release.countDown()
      drainer.join(3_000)
    }
    assertFalse(drainer.isAlive)
    val result = requireNotNull(outcome.get())
    assertEquals(started, result.revoked)
    assertTrue(result.failed)
    assertTrue(result.interrupted)
    assertTrue(callerInterrupted.get())
  }

  @Test
  fun `interrupting the caller cancels in-flight grants and keeps completed ones`() {
    val followerStarted = CountDownLatch(1)
    val workerInterrupted = CountDownLatch(1)
    val release = CountDownLatch(1)
    val outcome = AtomicReference<HomeWidgetRevocationQueue.Result>()
    val callerInterrupted = AtomicBoolean(false)
    val drainer = Thread {
      val result = HomeWidgetRevocationQueue.drain(
        listOf("slow", "done", "hold-1", "hold-2", "follower"),
      ) { id ->
        when (id) {
          "done" -> true
          else -> {
            if (id == "follower") followerStarted.countDown()
            try {
              release.await(5, TimeUnit.SECONDS)
              false
            } catch (error: InterruptedException) {
              workerInterrupted.countDown()
              throw error
            }
          }
        }
      }
      callerInterrupted.set(Thread.currentThread().isInterrupted)
      outcome.set(result)
    }
    drainer.start()
    try {
      assertTrue(followerStarted.await(2, TimeUnit.SECONDS))
      drainer.interrupt()
      drainer.join(3_000)
      assertFalse(drainer.isAlive)
      assertTrue(workerInterrupted.await(2, TimeUnit.SECONDS))
    } finally {
      release.countDown()
      drainer.interrupt()
      drainer.join(1_000)
    }
    val result = requireNotNull(outcome.get())
    assertEquals(setOf("done"), result.revoked)
    assertTrue(result.failed)
    assertTrue(result.interrupted)
    assertTrue(callerInterrupted.get())
  }

  @Test
  fun `single-grant interruption restores the calling thread interrupt status`() {
    try {
      val result = HomeWidgetRevocationQueue.drain(listOf("grant-1")) {
        throw InterruptedException("cancelled")
      }
      assertTrue(result.revoked.isEmpty())
      assertTrue(result.failed)
      assertTrue(result.interrupted)
      assertTrue(Thread.currentThread().isInterrupted)
    } finally {
      Thread.interrupted()
    }
  }
}
