// Compiles and runs with the compiler alone:
// swiftc -parse-as-library ios/HomeWidgetTimelinePolicy.swift tests/HomeWidgetTimelinePolicyTests.swift
@main struct HomeWidgetTimelinePolicyTests {
  static func main() {
    let now = 1_000.0
    let expires = 2_000.0
    let home: [String: Any] = ["status": "content"]
    let retained: [String: Any] = ["status": "content", "primaryTitle": "Retained"]
    let redraw: [[String: Any]] = [
      ["at": now, "home": home],
      ["at": 3_000.0, "home": retained],
    ]

    // Only happy/stale snapshots expire offline; empty/waiting forever stay locked.
    precondition(HomeWidgetTimelinePolicy.expiryApplies(status: "happy"))
    precondition(HomeWidgetTimelinePolicy.expiryApplies(status: "stale"))
    for status in ["empty", "waiting", "expired", "privacy", "signed_out", nil] {
      precondition(!HomeWidgetTimelinePolicy.expiryApplies(status: status))
    }

    // A happy/stale redraw timeline that lacks the expiry frame gets it at the
    // sorted boundary, retaining the last frame's presentation.
    for status in ["happy", "stale"] {
      let withExpiry = HomeWidgetTimelinePolicy.addingExpiryFrame(
        redraw, home: home, status: status, expires: expires, now: now
      )
      precondition(withExpiry.count == 3)
      precondition(withExpiry.compactMap { $0["at"] as? Double } == [now, expires, 3_000.0])
      precondition(
        ((withExpiry[1]["home"] as? [String: Any])?["primaryTitle"] as? String) == "Retained"
      )
    }

    // An already-present expiry boundary is not duplicated.
    let existing: [[String: Any]] = [
      ["at": now, "home": home],
      ["at": expires, "home": home],
    ]
    precondition(HomeWidgetTimelinePolicy.addingExpiryFrame(
      existing, home: home, status: "happy", expires: expires, now: now
    ).count == 2)

    // A past expiry or no expiry appends nothing.
    precondition(HomeWidgetTimelinePolicy.addingExpiryFrame(
      redraw, home: home, status: "happy", expires: now, now: now
    ).count == 2)
    precondition(HomeWidgetTimelinePolicy.addingExpiryFrame(
      redraw, home: home, status: "happy", expires: nil, now: now
    ).count == 2)

    // Empty/waiting snapshots never gain an expiry frame, even when midnight is
    // before or after the snapshot's expiry.
    let midnight = 3_000.0
    for status in ["empty", "waiting", nil] {
      precondition(HomeWidgetTimelinePolicy.addingExpiryFrame(
        redraw, home: home, status: status, expires: expires, now: now
      ).count == 2)
      precondition(!HomeWidgetTimelinePolicy.isExpired(at: midnight, status: status, expires: expires))
      precondition(!HomeWidgetTimelinePolicy.isExpired(at: expires, status: status, expires: expires))
    }

    // Happy/stale frames flip exactly at the expiry boundary.
    for status in ["happy", "stale"] {
      precondition(!HomeWidgetTimelinePolicy.isExpired(at: expires - 1, status: status, expires: expires))
      precondition(HomeWidgetTimelinePolicy.isExpired(at: expires, status: status, expires: expires))
      precondition(HomeWidgetTimelinePolicy.isExpired(at: midnight, status: status, expires: expires))
    }
    precondition(!HomeWidgetTimelinePolicy.isExpired(at: midnight, status: "happy", expires: nil))

    print("HomeWidgetTimelinePolicy: all checks passed")
  }
}
