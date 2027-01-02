package expo.modules.kiloandroidmodel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DeltaCoalescerTest {
  @Test
  fun `empty chunks are ignored without scheduling a flush`() {
    val coalescer = DeltaCoalescer()
    val outcome = coalescer.append("")
    assertNull(outcome.flushed)
    assertNull(outcome.immediate)
    assertFalse(outcome.scheduleFlush)
    assertEquals(0, coalescer.receivedChunks)
    assertEquals(0, coalescer.emittedBatches)
    assertFalse(coalescer.hasPending)
    assertFalse(coalescer.isFlushScheduled)
  }

  @Test
  fun `burst coalesces into one batch preserving order and unicode`() {
    val coalescer = DeltaCoalescer()
    val chunks = listOf("Hel", "lo ", "🌊", "!", " 再见")
    var scheduled = 0
    for (chunk in chunks) {
      val outcome = coalescer.append(chunk)
      assertNull(outcome.flushed)
      assertNull(outcome.immediate)
      if (outcome.scheduleFlush) scheduled++
    }
    assertEquals(1, scheduled)
    assertTrue(coalescer.isFlushScheduled)
    assertEquals(chunks.joinToString(""), coalescer.flush())
    assertEquals(1, coalescer.emittedBatches)
    assertFalse(coalescer.isFlushScheduled)
    assertNull(coalescer.flush())
    assertEquals(chunks.size, coalescer.receivedChunks)
  }

  @Test
  fun `exact capacity batch flushes immediately as one string`() {
    val coalescer = DeltaCoalescer(maxBufferedChars = 10)
    val first = coalescer.append("12345")
    assertNull(first.flushed)
    assertNull(first.immediate)
    assertTrue(first.scheduleFlush)
    val second = coalescer.append("67890")
    assertEquals("1234567890", second.flushed)
    assertNull(second.immediate)
    assertFalse(second.scheduleFlush)
    assertFalse(coalescer.hasPending)
    assertFalse(coalescer.isFlushScheduled)
    assertEquals(1, coalescer.emittedBatches)
  }

  @Test
  fun `overflow flushes whole earlier chunks before retaining the new chunk`() {
    val coalescer = DeltaCoalescer(maxBufferedChars = 8)
    val first = coalescer.append("abc")
    assertTrue(first.scheduleFlush)
    val second = coalescer.append("def")
    assertNull(second.flushed)
    assertFalse(second.scheduleFlush)
    // Adding this whole chunk would exceed the cap, so the earlier batch flushes
    // first instead of splitting the chunk across the boundary.
    val third = coalescer.append("ghij")
    assertEquals("abcdef", third.flushed)
    assertNull(third.immediate)
    assertTrue(third.scheduleFlush)
    assertEquals("ghij", coalescer.flush())
    assertEquals(2, coalescer.emittedBatches)
  }

  @Test
  fun `oversized chunk flushes pending then emits immediately without retention`() {
    val coalescer = DeltaCoalescer(maxBufferedChars = 8)
    coalescer.append("ab")
    val outcome = coalescer.append("0123456789")
    assertEquals("ab", outcome.flushed)
    assertEquals("0123456789", outcome.immediate)
    assertFalse(outcome.scheduleFlush)
    assertFalse(coalescer.hasPending)
    assertFalse(coalescer.isFlushScheduled)
    assertEquals(2, coalescer.emittedBatches)
    assertNull(coalescer.flush())
  }

  @Test
  fun `cancel discards pending text and clears the scheduled flag`() {
    val coalescer = DeltaCoalescer()
    val outcome = coalescer.append("pending text")
    assertTrue(outcome.scheduleFlush)
    coalescer.cancel()
    assertFalse(coalescer.hasPending)
    assertFalse(coalescer.isFlushScheduled)
    assertNull(coalescer.flush())
    assertEquals(0, coalescer.emittedBatches)
  }

  @Test
  fun `work count collapses a burst into one batch`() {
    // 800 * 5 = 4,000 chars stays within the 4,096-char buffer cap.
    val chunks = 800
    val coalescer = DeltaCoalescer()
    var emitted = 0
    for (index in 0 until chunks) {
      val outcome = coalescer.append("token")
      if (outcome.flushed != null) emitted++
      if (outcome.immediate != null) emitted++
      if (index == chunks - 1) {
        if (coalescer.flush() != null) emitted++
      }
    }
    assertEquals(chunks, coalescer.receivedChunks)
    assertEquals(1, emitted)
    assertEquals(1, coalescer.emittedBatches)
  }
}
