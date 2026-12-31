package com.kilocode.homewidgetrefresh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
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
  fun `renewal marks a grant limited only strictly inside the replacement margin`() {
    assertTrue(HomeWidgetUtsPolicy.refreshLimited(now + margin - 1, now, margin))
    assertFalse(HomeWidgetUtsPolicy.refreshLimited(now + margin, now, margin))
    assertFalse(HomeWidgetUtsPolicy.refreshLimited(now + margin + 1, now, margin))
    assertEquals("reuse", HomeWidgetUtsPolicy.status(now + margin, false, now, margin))
    assertEquals("exchange", HomeWidgetUtsPolicy.status(now + margin, true, now, margin))
  }

  @Test
  fun `a record without an expiry is refused`() {
    assertEquals("refused", HomeWidgetUtsPolicy.status(null, false, now, margin))
  }

  @Test
  fun `a payload is a UTS child or not a credential`() {
    // Only the UTS child is a credential this client stores or sends.
    assertTrue(HomeWidgetUtsPolicy.payloadKind(true) == "uts")
    assertTrue(HomeWidgetUtsPolicy.payloadKind(false) == "invalid")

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

  @Test
  fun `a use_dpop_nonce refusal naming a nonce is answered with it`() {
    assertEquals("nonce-1", HomeWidgetUtsPolicy.nonceRetry(400, "use_dpop_nonce", "nonce-1", false))
  }

  @Test
  fun `a use_dpop_nonce refusal without a nonce is final`() {
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "use_dpop_nonce", null, false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "use_dpop_nonce", "", false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "use_dpop_nonce", "  ", false))
  }

  @Test
  fun `another status or error keeps its own handling`() {
    assertNull(HomeWidgetUtsPolicy.nonceRetry(401, "use_dpop_nonce", "nonce-1", false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(200, "", "nonce-1", false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "invalid_grant", "nonce-1", false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "", "nonce-1", false))
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, null, "nonce-1", false))
  }

  @Test
  fun `a second use_dpop_nonce refusal is final`() {
    assertNull(HomeWidgetUtsPolicy.nonceRetry(400, "use_dpop_nonce", "nonce-2", true))
  }

  @Test
  fun `a response header names a nonce only when it is not blank`() {
    assertEquals("nonce-1", HomeWidgetUtsPolicy.dpopNonce("nonce-1"))
    assertNull(HomeWidgetUtsPolicy.dpopNonce(null))
    assertNull(HomeWidgetUtsPolicy.dpopNonce(""))
    assertNull(HomeWidgetUtsPolicy.dpopNonce(" \t"))
  }

  @Test
  fun `a proof names the server nonce only when the issuer gave one`() {
    val htu = "https://uts.kiloapps.io/token"
    assertEquals(
      mapOf("htm" to "POST", "htu" to htu, "iat" to 1_700L, "jti" to "jti-1", "nonce" to "nonce-1"),
      HomeWidgetUtsPolicy.proofClaims(htu, 1_700L, "jti-1", "nonce-1"),
    )
    for (absent in listOf(null, "", " ")) {
      assertEquals(
        mapOf("htm" to "POST", "htu" to htu, "iat" to 1_700L, "jti" to "jti-2"),
        HomeWidgetUtsPolicy.proofClaims(htu, 1_700L, "jti-2", absent),
      )
    }
  }
}
