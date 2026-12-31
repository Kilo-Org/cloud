// Pure decisions for rebuilding Home widget redraw phases from the shared
// redraw timeline. The refresh store compiles this file alongside its own.
enum HomeWidgetTimelinePolicy {
  /// Only happy/stale snapshots expire offline; empty/waiting frames stay
  /// locked in that state even after the snapshot's expiry.
  static func expiryApplies(status: String?) -> Bool {
    status == "happy" || status == "stale"
  }

  /// Adds the expiry frame whenever the offline expiry policy applies and the
  /// timeline lacks it, including timelines that already carry other redraw
  /// boundaries. Older producers without a redraw timeline take the same path.
  static func addingExpiryFrame(
    _ phases: [[String: Any]],
    home: [String: Any],
    status: String?,
    expires: Double?,
    now: Double
  ) -> [[String: Any]] {
    guard expiryApplies(status: status), let expires, expires > now,
          !phases.contains(where: { ($0["at"] as? Double) == expires }) else { return phases }
    var result = phases
    let retained = result.last?["home"] as? [String: Any] ?? home
    result.append(["at": expires, "home": retained])
    result.sort { ($0["at"] as? Double ?? 0) < ($1["at"] as? Double ?? 0) }
    return result
  }

  /// A frame renders expired only when the snapshot's offline expiry policy
  /// applies and the frame is at or after the expiry.
  static func isExpired(at: Double, status: String?, expires: Double?) -> Bool {
    guard expiryApplies(status: status), let expires else { return false }
    return at >= expires
  }
}
