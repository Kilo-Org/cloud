// Pure decisions of the Home widget UTS child grant. The widget target compiles
// this file on its own, so it uses no platform framework.
enum HomeWidgetUtsPolicy {
  /// The stored child grant's replacement state. A record without an expiry is
  /// not trusted; an expiry that has passed asks the app for a replacement
  /// instead of latching a refusal.
  static func status(
    refreshExpiresAt: Double?,
    refreshLimited: Bool,
    now: Double,
    replacementMargin: Double
  ) -> String {
    guard let expiry = refreshExpiresAt else { return "refused" }
    guard expiry > now else { return "exchange" }
    return refreshLimited || expiry - now > replacementMargin ? "reuse" : "exchange"
  }

  /// A refusal recorded for this key and scope wins over every grant state,
  /// including an expired grant the exchange was about to replace.
  static func prepare(
    refusedKey: String?,
    refusedScope: String?,
    key: String,
    scope: String,
    stored: String?
  ) -> String {
    refused(refusedKey: refusedKey, refusedScope: refusedScope, key: key, scope: scope)
      ? "refused" : stored ?? "exchange"
  }

  /// The recheck a configure makes under the store lock: a refusal that landed
  /// while the exchange was in flight wins over the replacement it produced.
  static func refused(
    refusedKey: String?,
    refusedScope: String?,
    key: String?,
    scope: String?
  ) -> Bool {
    guard let key, let scope else { return false }
    return refusedKey == key && refusedScope == scope
  }

  /// Whether the stored record can still refresh: a cached access token inside
  /// the renewal margin, or a refresh token that has not expired. When neither
  /// is usable the widget keeps its last snapshot and waits for the app.
  static func canRefresh(
    accessExpiresAt: Double,
    refreshExpiresAt: Double,
    now: Double,
    renewalMargin: Double
  ) -> Bool {
    accessExpiresAt > now + renewalMargin || refreshExpiresAt > now
  }
}
