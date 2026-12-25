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

  /// A stored widget payload is a UTS child or not a widget credential.
  static func payloadKind(hasUts: Bool) -> String {
    return hasUts ? "uts" : "invalid"
  }

  /// A replacement the app started but has not configured yet keeps its wake
  /// from latching a refusal.
  static func replacementPending(
    pendingKey: String?,
    pendingScope: String?,
    key: String,
    scope: String,
    pendingAt: Double?,
    now: Double,
    ttl: Double
  ) -> Bool {
    guard pendingKey == key, pendingScope == scope, let pendingAt else { return false }
    let age = now - pendingAt
    return age >= 0 && age <= ttl
  }

  /// A refusal names the grant it retired. It wins over every state of that
  /// grant, including a locally expired one the exchange was about to replace,
  /// but a stored grant with another id is the issuer's replacement for the
  /// predecessor (`replaced`) and is not refused.
  static func prepare(
    refusedKey: String?,
    refusedScope: String?,
    refusedGrantId: String?,
    key: String,
    scope: String,
    storedGrantId: String?,
    stored: String?
  ) -> String {
    let state = stored ?? "exchange"
    guard refusedKey == key, refusedScope == scope else { return state }
    if let storedGrantId, let refusedGrantId, refusedGrantId != storedGrantId { return state }
    return "refused"
  }

  /// The recheck a configure makes under the store lock: a refusal for the
  /// grant being configured wins over it, while a refusal that names the
  /// predecessor the issuer just replaced does not.
  static func refused(
    refusedKey: String?,
    refusedScope: String?,
    refusedGrantId: String?,
    key: String?,
    scope: String?,
    grantId: String?
  ) -> Bool {
    guard let key, let scope, refusedKey == key, refusedScope == scope else { return false }
    // A record written before refusals named their grant still refuses.
    guard let refusedGrantId else { return true }
    return refusedGrantId == grantId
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

  /// RFC 9449 section 8: the nonce a `DPoP-Nonce` response header names for
  /// the issuer's next proof. A missing or blank header names none.
  static func dpopNonce(_ header: String?) -> String? {
    guard let header, !header.allSatisfy(\.isWhitespace) else { return nil }
    return header
  }

  /// Persisted DPoP nonces are short-lived and bounded so an issuer cannot
  /// grow the cache without limit or reuse an expired nonce forever.
  static let nonceTTL: Double = 24 * 60 * 60 * 1000
  static let nonceMaxEntries = 8
  static let nonceMaxLength = 512

  /// A persisted nonce is reusable only when it names this issuer, is not
  /// blank or oversized, and was recorded within its TTL.
  static func cachedDpopNonce(
    _ cache: [String: Any]?,
    issuer: String,
    now: Double,
    ttl: Double
  ) -> String? {
    guard let entry = cache?[issuer] as? [String: Any],
          let nonce = dpopNonce(entry["nonce"] as? String),
          nonce.count <= nonceMaxLength,
          let at = entry["at"] as? Double,
          at <= now, now - at <= ttl else { return nil }
    return nonce
  }

  /// Records the latest nonce for an issuer, pruning expired or malformed
  /// entries and evicting the oldest when the bounded cache is full.
  static func recordDpopNonce(
    _ cache: [String: Any]?,
    issuer: String,
    nonce: String,
    now: Double,
    ttl: Double,
    maxEntries: Int,
    maxLength: Int
  ) -> [String: Any] {
    let previous = cache ?? [:]
    guard let cleaned = dpopNonce(nonce), cleaned.count <= maxLength, maxEntries > 0 else {
      return previous
    }
    var entries: [String: Any] = [:]
    for (key, value) in previous {
      guard let entry = value as? [String: Any],
            let cached = cachedDpopNonce(previous, issuer: key, now: now, ttl: ttl),
            cached.count <= maxLength,
            cached == (entry["nonce"] as? String),
            let at = entry["at"] as? Double else { continue }
      entries[key] = ["nonce": cached, "at": at]
    }
    entries[issuer] = ["nonce": cleaned, "at": now]
    if entries.count > maxEntries {
      let oldest = entries.sorted { left, right in
        let leftAt = (left.value as? [String: Any])?["at"] as? Double ?? 0
        let rightAt = (right.value as? [String: Any])?["at"] as? Double ?? 0
        return leftAt == rightAt ? left.key < right.key : leftAt < rightAt
      }
      for (key, _) in oldest.prefix(entries.count - maxEntries) {
        entries.removeValue(forKey: key)
      }
    }
    return entries
  }

  /// Removes persisted DPoP nonces for one issuer, or every issuer when
  /// `issuer` is nil, so cleared widget credentials leave no cached proof state.
  static func invalidateDpopNonces(_ cache: [String: Any]?, issuer: String? = nil) -> [String: Any] {
    guard let cache, let issuer else { return [:] }
    var updated = cache
    updated.removeValue(forKey: issuer)
    return updated
  }

  /// The nonce a token response asks the next attempt to prove with, or nil
  /// when the response is final. Only a 400 `use_dpop_nonce` refusal that
  /// names a nonce is answered, and only once: a second refusal is final.
  static func nonceRetry(status: Int, error: String?, nonceHeader: String?, retried: Bool) -> String? {
    guard !retried, status == 400, error == "use_dpop_nonce" else { return nil }
    return dpopNonce(nonceHeader)
  }

  /// The claims of a token-endpoint DPoP proof. Every proof carries its own
  /// `jti` and `iat`, and names the server nonce only when the issuer gave one.
  static func proofClaims(htu: String, iat: Int, jti: String, nonce: String?) -> [String: Any] {
    var claims: [String: Any] = ["htm": "POST", "htu": htu, "iat": iat, "jti": jti]
    if let nonce = dpopNonce(nonce) { claims["nonce"] = nonce }
    return claims
  }
}
