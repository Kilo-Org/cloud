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
   * A refusal recorded for this key and scope wins over every grant state,
   * including an expired grant the exchange was about to replace.
   */
  fun prepare(refusedKey: String?, refusedScope: String?, key: String, scope: String, stored: String?): String =
    if (refused(refusedKey, refusedScope, key, scope)) "refused" else (stored ?: "exchange")

  /**
   * The recheck a configure makes under the store lock: a refusal that landed
   * while the exchange was in flight wins over the replacement it produced.
   */
  fun refused(refusedKey: String?, refusedScope: String?, key: String?, scope: String?): Boolean =
    key != null && scope != null && refusedKey == key && refusedScope == scope

  /**
   * Whether the stored record can still refresh: a cached access token inside
   * the renewal margin, or a refresh token that has not expired. When neither is
   * usable the widget keeps its last snapshot and waits for the app.
   */
  fun canRefresh(accessExpiresAt: Long, refreshExpiresAt: Long, now: Long, renewalMargin: Long): Boolean =
    accessExpiresAt > now + renewalMargin || refreshExpiresAt > now
}
