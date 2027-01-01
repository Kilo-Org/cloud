#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif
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
  static let backgroundedAtBootTimeMsKey = "artifactsBackgroundedAtBootTimeMs"
  static let visibleKey = "artifactsVisible"
  static let visibleLockFileName = "artifacts-provider-visible.lock"

  /** How far the boot instant may drift before the window fails closed. */
  static let bootTimeToleranceMs: Double = 2_000

  static func nowMs(_ now: Date = Date()) -> Double {
    now.timeIntervalSince1970 * 1000
  }

  /**
   A system-wide monotonic clock that keeps counting while the device sleeps:
   `CLOCK_MONOTONIC` on Darwin and `CLOCK_BOOTTIME` on Glibc. Returns nil when
   the clock cannot be read so callers fail closed.
   */
  static func monotonicNowMs() -> Double? {
    var timestamp = timespec()
    #if canImport(Darwin)
    guard clock_gettime(CLOCK_MONOTONIC, &timestamp) == 0 else {
      return nil
    }
    #elseif canImport(Glibc)
    guard clock_gettime(CLOCK_BOOTTIME, &timestamp) == 0 else {
      return nil
    }
    #else
    return nil
    #endif
    let milliseconds =
      Double(timestamp.tv_sec) * 1000 + Double(timestamp.tv_nsec) / 1_000_000
    return milliseconds.isFinite && milliseconds >= 0 ? milliseconds : nil
  }

  static func normalizedIntervalMs(_ intervalMs: Double) -> Double {
    max(0, intervalMs)
  }

  /** Whether any part of a background window is persisted. */
  static func hasBackgroundWindow(in defaults: UserDefaults) -> Bool {
    defaults.object(forKey: backgroundedAtMsKey) != nil
      || defaults.object(forKey: backgroundedAtMonotonicMsKey) != nil
      || defaults.object(forKey: backgroundedAtBootTimeMsKey) != nil
  }

  /**
   Records a new background window unless one already exists. The monotonic and
   boot-time anchors are written before the wall-clock marker, so a partial
   write fails closed instead of producing a wall-clock-only window.
   */
  static func recordBackgroundWindow(in defaults: UserDefaults, now: Date = Date()) {
    guard !hasBackgroundWindow(in: defaults) else {
      return
    }
    let wallMs = nowMs(now)
    if let monotonicMs = monotonicNowMs() {
      defaults.set(monotonicMs, forKey: backgroundedAtMonotonicMsKey)
      defaults.set(wallMs - monotonicMs, forKey: backgroundedAtBootTimeMsKey)
    }
    defaults.set(wallMs, forKey: backgroundedAtMsKey)
  }

  /** Removes every persisted part of the current background window. */
  static func clearBackgroundWindow(in defaults: UserDefaults) {
    defaults.removeObject(forKey: backgroundedAtMsKey)
    defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)
    defaults.removeObject(forKey: backgroundedAtBootTimeMsKey)
  }

  /**
   Whether the persisted background window's grace period has elapsed. Fails
   closed when any anchor is missing or non-finite (including legacy
   wall-clock-only windows), when the monotonic clock moved backward, or when
   the boot instant drifted beyond `bootTimeToleranceMs`.
   */
  static func isGracePeriodExpired(
    in defaults: UserDefaults,
    now: Date = Date(),
    intervalMs: Double,
    currentMonotonicMs: Double? = monotonicNowMs()
  ) -> Bool {
    let wallMs = (defaults.object(forKey: backgroundedAtMsKey) as? NSNumber)?.doubleValue
    let monotonicMs =
      (defaults.object(forKey: backgroundedAtMonotonicMsKey) as? NSNumber)?.doubleValue
    let bootTimeMs =
      (defaults.object(forKey: backgroundedAtBootTimeMsKey) as? NSNumber)?.doubleValue
    return isGracePeriodExpired(
      now: now,
      backgroundedAtMs: wallMs,
      backgroundedAtMonotonicMs: monotonicMs,
      backgroundedAtBootTimeMs: bootTimeMs,
      intervalMs: intervalMs,
      currentMonotonicMs: currentMonotonicMs
    )
  }

  /**
   Explicit-input expiry check. Elapsed time comes solely from the monotonic
   clock, so wall-clock adjustments cannot extend or reopen the window; any
   unreadable or inconsistent input fails closed.
   */
  static func isGracePeriodExpired(
    now: Date = Date(),
    backgroundedAtMs: Double?,
    backgroundedAtMonotonicMs: Double?,
    backgroundedAtBootTimeMs: Double?,
    intervalMs: Double,
    currentMonotonicMs: Double? = monotonicNowMs()
  ) -> Bool {
    guard
      let currentMonotonicMs,
      let backgroundedAtMs,
      let backgroundedAtMonotonicMs,
      let backgroundedAtBootTimeMs,
      currentMonotonicMs.isFinite,
      backgroundedAtMs.isFinite,
      backgroundedAtMonotonicMs.isFinite,
      backgroundedAtBootTimeMs.isFinite,
      intervalMs.isFinite
    else {
      return true
    }
    let elapsed = currentMonotonicMs - backgroundedAtMonotonicMs
    guard elapsed.isFinite, elapsed >= 0 else {
      return true
    }
    let currentBootTimeMs = nowMs(now) - currentMonotonicMs
    guard currentBootTimeMs.isFinite else {
      return true
    }
    guard abs(currentBootTimeMs - backgroundedAtBootTimeMs) <= bootTimeToleranceMs else {
      return true
    }
    return elapsed >= normalizedIntervalMs(intervalMs)
  }
}
