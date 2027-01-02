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
  static let visibleKey = "artifactsVisible"
  static let mirrorFencedKey = "artifactsMirrorFenced"
  static let visibleLockFileName = "artifacts-provider-visible.lock"

  static func nowMs(_ now: Date = Date()) -> Double {
    now.timeIntervalSince1970 * 1000
  }

  static func normalizedIntervalMs(_ intervalMs: Double) -> Double {
    max(0, intervalMs)
  }

  /**
   Whether a background window's grace period has elapsed. Negative elapsed
   time and an interval at or below zero are both expired, so the mirror stays
   withheld until foreground visibility or unlock clears the window.
   */
  static func isGracePeriodExpired(
    now: Date = Date(),
    backgroundedAtMs: Double,
    intervalMs: Double
  ) -> Bool {
    let elapsed = nowMs(now) - backgroundedAtMs
    return elapsed < 0 || elapsed >= normalizedIntervalMs(intervalMs)
  }
}
