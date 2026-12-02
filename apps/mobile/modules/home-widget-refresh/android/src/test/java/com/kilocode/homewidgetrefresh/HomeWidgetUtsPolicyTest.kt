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
    assertEquals("exchange", HomeWidgetUtsPolicy.status(now + margin + 1, true, now, margin))
  }

  @Test
  fun `a record without an expiry is refused`() {
    assertEquals("refused", HomeWidgetUtsPolicy.status(null, false, now, margin))
  }

  @Test
  fun `a matching refusal wins over an expired grant`() {
    val key = "native:production:key"
    assertEquals(
      "refused",
      HomeWidgetUtsPolicy.prepare(key, "scope", key, "scope", "exchange"),
    )
    assertEquals(
      "exchange",
      HomeWidgetUtsPolicy.prepare("native:production:other", "scope", key, "scope", "exchange"),
    )
    assertEquals(
      "exchange",
      HomeWidgetUtsPolicy.prepare(key, "other-scope", key, "scope", "exchange"),
    )
    assertEquals("exchange", HomeWidgetUtsPolicy.prepare(null, null, key, "scope", null))
    assertEquals("reuse", HomeWidgetUtsPolicy.prepare(null, null, key, "scope", "reuse"))
  }

  @Test
  fun `the configure recheck names only its own key and scope`() {
    val key = "native:production:key"
    assertTrue(HomeWidgetUtsPolicy.refused(key, "scope", key, "scope"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", key, "replaced"))
    assertFalse(HomeWidgetUtsPolicy.refused(null, null, key, "scope"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", null, "scope"))
    assertFalse(HomeWidgetUtsPolicy.refused(key, "scope", key, null))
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
