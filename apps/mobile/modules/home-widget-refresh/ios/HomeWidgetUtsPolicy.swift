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

  /// Whether a renewal's remaining refresh lifetime is inside the replacement
  /// margin, so the persisted grant marks itself replacement-limited. The
  /// renewal path and policy share this predicate and one margin constant.
  static func refreshLimited(
    refreshExpiresAt: Double,
    now: Double,
    replacementMargin: Double
  ) -> Bool {
    refreshExpiresAt - now < replacementMargin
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

  /// The nonce a token response asks the next attempt to prove with, or nil
  /// when the response is final. Only a 400 `use_dpop_nonce` refusal that
  /// names a nonce is answered, and only once: a second refusal is final.
  static func nonceRetry(status: Int, error: String?, nonceHeader: String?, retried: Bool) -> String? {
    guard !retried, status == 400, error == "use_dpop_nonce" else { return nil }
    return dpopNonce(nonceHeader)
  }

  /// The bounded lifetime of a persisted DPoP nonce: the server rotates its
  /// nonce buckets every five minutes, so two buckets cover any cold wake that
  /// can still reuse the latest value.
  static let dpopNonceTTL: Double = 10 * 60 * 1000

  /// The most issuers whose nonces may be persisted at once.
  static let maxDpopNonceIssuers = 2

  /// The longest server nonce accepted into memory or the App Group store.
  static let maxDpopNonceLength = 512

  /// The production UTS issuer; callers add any other validated environment
  /// issuer through `allowed`.
  static let productionDpopIssuer = "https://uts.kiloapps.io"

  /// Only validated UTS issuers may carry persisted DPoP nonces.
  static func isValidDpopIssuer(_ issuer: String, allowed: Set<String> = []) -> Bool {
    issuer == productionDpopIssuer || allowed.contains(issuer)
  }

  /// A usable nonce is non-blank and inside the length bound.
  static func validDpopNonce(_ nonce: String?) -> String? {
    guard let nonce, !nonce.isEmpty, nonce.count <= maxDpopNonceLength,
          !nonce.allSatisfy(\.isWhitespace) else { return nil }
    return nonce
  }

  /// The nonce stored for a validated issuer when it is neither expired nor
  /// future-skewed. A fresh process loads the same persisted map through this.
  static func cachedDpopNonce(
    _ stored: [String: Any]?,
    issuer: String,
    now: Double,
    allowed: Set<String> = []
  ) -> String? {
    guard isValidDpopIssuer(issuer, allowed: allowed),
          let entry = stored?[issuer] as? [String: Any],
          let nonce = validDpopNonce(entry["nonce"] as? String),
          let at = entry["at"] as? Double,
          at <= now,
          now - at <= dpopNonceTTL else { return nil }
    return nonce
  }

  /// Drops entries for unknown issuers, expired or future-skewed timestamps,
  /// and out-of-bound nonces while keeping the remaining stored shape.
  static func prunedDpopNonces(
    _ stored: [String: Any],
    now: Double,
    allowed: Set<String> = []
  ) -> [String: Any] {
    var result: [String: Any] = [:]
    for (issuer, raw) in stored {
      guard isValidDpopIssuer(issuer, allowed: allowed),
            let entry = raw as? [String: Any],
            let nonce = validDpopNonce(entry["nonce"] as? String),
            let at = entry["at"] as? Double,
            at <= now,
            now - at <= dpopNonceTTL else { continue }
      result[issuer] = ["nonce": nonce, "at": at] as [String: Any]
    }
    return result
  }

  /// Applies a server nonce update to the stored map: prunes stale entries,
  /// removes the issuer when no usable replacement is given, and keeps at most
  /// `maxDpopNonceIssuers` most recent entries.
  static func updatedDpopNonces(
    _ stored: [String: Any],
    issuer: String,
    nonce: String?,
    now: Double,
    allowed: Set<String> = []
  ) -> [String: Any] {
    var result = prunedDpopNonces(stored, now: now, allowed: allowed)
    guard isValidDpopIssuer(issuer, allowed: allowed) else { return result }
    if let nonce = validDpopNonce(nonce) {
      result[issuer] = ["nonce": nonce, "at": now] as [String: Any]
    } else {
      result.removeValue(forKey: issuer)
    }
    if result.count > maxDpopNonceIssuers {
      let kept = result.sorted { left, right in
        let leftAt = (left.value as? [String: Any])?["at"] as? Double ?? 0
        let rightAt = (right.value as? [String: Any])?["at"] as? Double ?? 0
        if leftAt != rightAt { return leftAt > rightAt }
        return left.key < right.key
      }.prefix(maxDpopNonceIssuers)
      result = Dictionary(uniqueKeysWithValues: kept.map { ($0.key, $0.value) })
    }
    return result
  }

  /// The claims of a token-endpoint DPoP proof. Every proof carries its own
  /// `jti` and `iat`, and names the server nonce only when the issuer gave one.
  static func proofClaims(htu: String, iat: Int, jti: String, nonce: String?) -> [String: Any] {
    var claims: [String: Any] = ["htm": "POST", "htu": htu, "iat": iat, "jti": jti]
    if let nonce = dpopNonce(nonce) { claims["nonce"] = nonce }
    return claims
  }
}
