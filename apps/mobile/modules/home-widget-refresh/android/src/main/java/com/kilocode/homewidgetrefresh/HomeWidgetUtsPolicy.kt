package com.kilocode.homewidgetrefresh

/**
 * Pure decisions of the Home widget UTS child grant, shared by the app module
 * and the background worker.
 */
internal object HomeWidgetUtsPolicy {
  /**
   * The stored grant's replacement state. A record without an expiry is not
   * trusted; an expiry that has passed asks the app for a replacement instead of
   * latching a refusal.
   */
  fun status(refreshExpiresAt: Long?, refreshLimited: Boolean, now: Long, replacementMargin: Long): String {
    if (refreshExpiresAt == null) return "refused"
    if (refreshExpiresAt <= now) return "exchange"
    return if (refreshLimited || refreshExpiresAt - now > replacementMargin) "reuse" else "exchange"
  }

  /**
   * Whether a renewal's remaining refresh lifetime is inside the replacement
   * margin, so the persisted grant marks itself replacement-limited. The
   * renewal path and policy share this predicate and one margin constant.
   */
  fun refreshLimited(refreshExpiresAt: Long, now: Long, replacementMargin: Long): Boolean =
    refreshExpiresAt - now < replacementMargin

  /** A stored widget payload is a UTS child or not a widget credential. */
  fun payloadKind(hasUts: Boolean): String = if (hasUts) "uts" else "invalid"

  /** A replacement the app started but has not configured yet keeps its wake from latching a refusal. */
  fun replacementPending(
    pendingKey: String?, pendingScope: String?, key: String, scope: String, pendingAt: Long?, now: Long, ttl: Long,
  ): Boolean = pendingKey == key && pendingScope == scope && pendingAt != null && now - pendingAt in 0..ttl

  /**
   * A refusal names the grant it retired. It wins over every state of that
   * grant, including a locally expired one the exchange was about to replace,
   * but a stored grant with another id is the issuer's replacement for the
   * predecessor (`replaced`) and is not refused.
   */
  fun prepare(
    refusedKey: String?,
    refusedScope: String?,
    refusedGrantId: String?,
    key: String,
    scope: String,
    storedGrantId: String?,
    stored: String?,
  ): String {
    val state = stored ?: "exchange"
    if (refusedKey != key || refusedScope != scope) return state
    if (storedGrantId != null && refusedGrantId != null && refusedGrantId != storedGrantId) return state
    return "refused"
  }

  /**
   * The recheck a configure makes under the store lock: a refusal for the grant
   * being configured wins over it, while a refusal that names the predecessor the
   * issuer just replaced does not.
   */
  fun refused(
    refusedKey: String?,
    refusedScope: String?,
    refusedGrantId: String?,
    key: String?,
    scope: String?,
    grantId: String?,
  ): Boolean {
    if (key == null || scope == null || refusedKey != key || refusedScope != scope) return false
    // A record written before refusals named their grant still refuses.
    if (refusedGrantId == null) return true
    return refusedGrantId == grantId
  }

  /**
   * Whether the stored record can still refresh: a cached access token inside
   * the renewal margin, or a refresh token that has not expired. When neither is
   * usable the widget keeps its last snapshot and waits for the app.
   */
  fun canRefresh(accessExpiresAt: Long, refreshExpiresAt: Long, now: Long, renewalMargin: Long): Boolean =
    accessExpiresAt > now + renewalMargin || refreshExpiresAt > now

  /**
   * RFC 9449 section 8: the nonce a `DPoP-Nonce` response header names for the
   * issuer's next proof. A missing or blank header names none.
   */
  fun dpopNonce(header: String?): String? = header?.takeUnless { it.isBlank() }

  /**
   * The nonce a token response asks the next attempt to prove with, or null when
   * the response is final. Only a 400 `use_dpop_nonce` refusal that names a nonce
   * is answered, and only once: a second refusal is final.
   */
  fun nonceRetry(status: Int, error: String?, nonceHeader: String?, retried: Boolean): String? =
    if (retried || status != 400 || error != "use_dpop_nonce") null else dpopNonce(nonceHeader)

  /**
   * The claims of a token-endpoint DPoP proof. Every proof carries its own `jti`
   * and `iat`, and names the server nonce only when the issuer gave one.
   */
  fun proofClaims(htu: String, iat: Long, jti: String, nonce: String?): Map<String, Any> {
    val claims = linkedMapOf<String, Any>("htm" to "POST", "htu" to htu, "iat" to iat, "jti" to jti)
    dpopNonce(nonce)?.let { claims["nonce"] = it }
    return claims
  }
}
