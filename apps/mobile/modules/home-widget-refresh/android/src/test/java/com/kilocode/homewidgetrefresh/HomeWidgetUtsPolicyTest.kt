package com.kilocode.homewidgetrefresh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Home widget's UTS child-grant decisions, on the JVM.
 *
 * The widget refresh runs without the app, so these decisions decide whether a
 * background wake replaces the grant, observes a refusal, or stands down.
 */
class HomeWidgetUtsPolicyTest {
  private val now = 1_000L
  private val margin = 7L * 86_400 * 1_000

  @Test
  fun `a locally expired grant asks for a replacement`() {
    assertEquals("exchange", HomeWidgetUtsPolicy.status(now - 1, false, now, margin))
    assertEquals("reuse", HomeWidgetUtsPolicy.status(now + margin + 1, false, now, margin))
    assertEquals("exchange", HomeWidgetUtsPolicy.status(now + 1_000, false, now, margin))
    assertEquals("reuse", HomeWidgetUtsPolicy.status(now + margin + 1, true, now, margin))
  }

  @Test
  fun `a record without an expiry is refused`() {
    assertEquals("refused", HomeWidgetUtsPolicy.status(null, false, now, margin))
  }

  @Test
  fun `a payload is a UTS child or a legacy bearer`() {
    // A stored payload is a UTS child, a legacy bearer, or neither: only the
    // UTS child is a credential this client sends.
    assertTrue(HomeWidgetUtsPolicy.payloadKind(true, false) == "uts")
    assertTrue(HomeWidgetUtsPolicy.payloadKind(true, true) == "uts")
    assertTrue(HomeWidgetUtsPolicy.payloadKind(false, true) == "legacy")
    assertTrue(HomeWidgetUtsPolicy.payloadKind(false, false) == "invalid")

    // A replacement in flight keeps a predecessor's refusal from latching,
    // including when its response is lost before configure.
    assertTrue(HomeWidgetUtsPolicy.replacementPending("k", "s", "k", "s", now - 1_000, now, 300_000))
    assertFalse(HomeWidgetUtsPolicy.replacementPending("k", "s", "k", "s", now - 301_000, now, 300_000))
    assertFalse(HomeWidgetUtsPolicy.replacementPending("k", "s", "k", "other", now, now, 300_000))
    assertFalse(HomeWidgetUtsPolicy.replacementPending(null, null, "k", "s", null, now, 300_000))
  }

  @Test
  fun `a matching refusal wins over an expired grant of the same child`() {
    val key = "native:production:key"
    assertEquals(
      "refused",
      HomeWidgetUtsPolicy.prepare(key, "scope", "child-a", key, "scope", "child-a", "exchange"),
    )
    assertEquals(
      "exchange",
      HomeWidgetUtsPolicy.prepare("native:production:other", "scope", "child-a", key, "scope", "child-a", "exchange"),
    )
    assertEquals(
      "exchange",
      HomeWidgetUtsPolicy.prepare(key, "other-scope", "child-a", key, "scope", "child-a", "exchange"),
    )
    assertEquals("exchange", HomeWidgetUtsPolicy.prepare(null, null, null, key, "scope", null, null))
    assertEquals("reuse", HomeWidgetUtsPolicy.prepare(null, null, null, key, "scope", "child-a", "reuse"))
  }

  @Test
  fun `a refusal for the replaced predecessor does not refuse the replacement`() {
    val key = "native:production:key"
    assertEquals(
      "reuse",
      HomeWidgetUtsPolicy.prepare(key, "scope", "child-a", key, "scope", "child-b", "reuse"),
    )
    assertEquals(
      "exchange",
      HomeWidgetUtsPolicy.prepare(key, "scope", "child-a", key, "scope", "child-b", "exchange"),
    )
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", "child-a", key, "scope", "child-b"))
  }

  @Test
  fun `the configure recheck names the grant it refuses`() {
    val key = "native:production:key"
    assertTrue(HomeWidgetUtsPolicy.refused(key, "scope", "child-a", key, "scope", "child-a"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", "child-a", key, "scope", "child-b"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", "child-a", key, "replaced", "child-a"))
    assertFalse(HomeWidgetUtsPolicy.refused(null, null, null, key, "scope", "child-a"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", "child-a", null, "scope", "child-a"))
    // A record written before refusals named their grant still refuses.
    assertTrue(HomeWidgetUtsPolicy.refused(key, "scope", null, key, "scope", "child-b"))
  }

  @Test
  fun `wakes stop only when access and refresh are both unusable`() {
    val renewalMargin = 30_000L
    assertFalse(HomeWidgetUtsPolicy.canRefresh(now - 1, now - 1, now, renewalMargin))
    assertTrue(HomeWidgetUtsPolicy.canRefresh(now + 60_000, now - 1, now, renewalMargin))
    assertTrue(HomeWidgetUtsPolicy.canRefresh(now - 1, now + 1, now, renewalMargin))
    assertFalse(HomeWidgetUtsPolicy.canRefresh(0, 0, now, renewalMargin))
  }
}
