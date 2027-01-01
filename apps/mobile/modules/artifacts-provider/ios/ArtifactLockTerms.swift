import Darwin
import Foundation

/**
 Shared Biometric App Lock terms for the Files-app location.

 Compiled into both the app module (`ArtifactsProviderModule.swift`) and the
 File Provider extension (`ArtifactsFileProviderExtension.swift`): the app
 process writes these keys into the shared app group defaults and the extension
 reads them, and both sides evaluate the same background grace-period window.
 */
enum ArtifactLockTerms {
  static let lockEnabledKey = "artifactsLockEnabled"
  static let lockIntervalMsKey = "artifactsLockIntervalMs"
  static let backgroundedAtMsKey = "artifactsBackgroundedAtMs"
  static let backgroundedAtMonotonicMsKey = "artifactsBackgroundedAtMonotonicMs"
  static let visibleKey = "artifactsVisible"
  static let visibleLockFileName = "artifacts-provider-visible.lock"

  static func nowMs(_ now: Date = Date()) -> Double {
    now.timeIntervalSince1970 * 1000
  }

  /**
   Monotonic time that advances during sleep, is shared across the app and the
   File Provider extension processes, and ignores wall-clock and NTP changes.
   Returns `nil` when the clock cannot be read so callers fail closed.
   */
  static func monotonicNowMs() -> Double? {
    let nanoseconds = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
    guard nanoseconds != 0 else {
      return nil
    }
    return Double(nanoseconds) / 1_000_000
  }

  static func normalizedIntervalMs(_ intervalMs: Double) -> Double {
    max(0, intervalMs)
  }

  static func hasBackgroundedWindow(in defaults: UserDefaults) -> Bool {
    defaults.object(forKey: backgroundedAtMsKey) != nil
      || defaults.object(forKey: backgroundedAtMonotonicMsKey) != nil
  }

  /**
   Records a background window with both wall-clock and monotonic timestamps.
   If the monotonic clock cannot be read the monotonic key is removed instead,
   leaving the window incomplete so every reader fails closed.
   */
  static func recordBackgroundedWindow(
    in defaults: UserDefaults,
    now: Date = Date(),
    monotonicNowMs: Double? = ArtifactLockTerms.monotonicNowMs()
  ) {
    defaults.set(nowMs(now), forKey: backgroundedAtMsKey)
    if let monotonicNowMs, monotonicNowMs.isFinite, monotonicNowMs >= 0 {
      defaults.set(monotonicNowMs, forKey: backgroundedAtMonotonicMsKey)
    } else {
      defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)
    }
  }

  static func clearBackgroundedWindow(in defaults: UserDefaults) {
    defaults.removeObject(forKey: backgroundedAtMsKey)
    defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)
  }

  /**
   Whether a background window's grace period has elapsed. Both the wall-clock
   and monotonic elapsed times must be finite and within `[0, intervalMs)`.
   Missing or non-finite timestamps, a non-finite interval, negative elapsed
   time and an interval at or below zero are all expired, so the mirror stays
   withheld until foreground visibility or unlock clears the window.
   */
  static func isGracePeriodExpired(
    now: Date = Date(),
    monotonicNowMs: Double? = ArtifactLockTerms.monotonicNowMs(),
    backgroundedAtMs: Double,
    backgroundedAtMonotonicMs: Double?,
    intervalMs: Double
  ) -> Bool {
    guard intervalMs.isFinite else {
      return true
    }
    let interval = normalizedIntervalMs(intervalMs)
    let wallElapsed = nowMs(now) - backgroundedAtMs
    guard backgroundedAtMs.isFinite, wallElapsed.isFinite else {
      return true
    }
    guard
      let backgroundedAtMonotonicMs,
      let monotonicNowMs,
      backgroundedAtMonotonicMs.isFinite,
      monotonicNowMs.isFinite
    else {
      return true
    }
    let monotonicElapsed = monotonicNowMs - backgroundedAtMonotonicMs
    guard monotonicElapsed.isFinite else {
      return true
    }
    return wallElapsed < 0 || wallElapsed >= interval
      || monotonicElapsed < 0 || monotonicElapsed >= interval
  }
}
