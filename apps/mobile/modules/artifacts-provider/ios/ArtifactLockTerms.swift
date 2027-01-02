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
  static let backgroundedBootIdKey = "artifactsBackgroundedBootId"
  static let visibleKey = "artifactsVisible"
  static let clearFencedKey = "artifactsClearFenced"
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

  /**
   Identity of the current boot, shared across the app and the File Provider
   extension processes and changed by every reboot. Returns `nil` when it
   cannot be read so callers fail closed.
   */
  static func bootId() -> String? {
    var buffer = [CChar](repeating: 0, count: 64)
    var size = buffer.count
    if sysctlbyname("kern.bootsessionuuid", &buffer, &size, nil, 0) == 0,
      size > 0,
      let value = buffer.withUnsafeBufferPointer({ pointer -> String? in
        guard let baseAddress = pointer.baseAddress else {
          return nil
        }
        return String(cString: baseAddress)
      }),
      !value.isEmpty
    {
      return value
    }
    var bootTime = timeval()
    var bootTimeSize = MemoryLayout<timeval>.size
    guard sysctlbyname("kern.boottime", &bootTime, &bootTimeSize, nil, 0) == 0,
      bootTime.tv_sec != 0 || bootTime.tv_usec != 0
    else {
      return nil
    }
    return "\(bootTime.tv_sec).\(bootTime.tv_usec)"
  }

  static func normalizedIntervalMs(_ intervalMs: Double) -> Double {
    max(0, intervalMs)
  }

  static func hasBackgroundedWindow(in defaults: UserDefaults) -> Bool {
    defaults.object(forKey: backgroundedAtMsKey) != nil
      || defaults.object(forKey: backgroundedAtMonotonicMsKey) != nil
      || defaults.object(forKey: backgroundedBootIdKey) != nil
  }

  /**
   Records a background window with wall-clock and monotonic timestamps plus
   the boot that recorded it. If the monotonic clock or boot identity cannot be
   read those keys are removed instead, leaving the window incomplete so every
   reader fails closed.
   */
  static func recordBackgroundedWindow(
    in defaults: UserDefaults,
    now: Date = Date(),
    monotonicNowMs: Double? = ArtifactLockTerms.monotonicNowMs(),
    bootId: String? = ArtifactLockTerms.bootId()
  ) {
    defaults.set(nowMs(now), forKey: backgroundedAtMsKey)
    if let monotonicNowMs, monotonicNowMs.isFinite, monotonicNowMs >= 0,
      let bootId, !bootId.isEmpty
    {
      defaults.set(monotonicNowMs, forKey: backgroundedAtMonotonicMsKey)
      defaults.set(bootId, forKey: backgroundedBootIdKey)
    } else {
      defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)
      defaults.removeObject(forKey: backgroundedBootIdKey)
    }
  }

  static func clearBackgroundedWindow(in defaults: UserDefaults) {
    defaults.removeObject(forKey: backgroundedAtMsKey)
    defaults.removeObject(forKey: backgroundedAtMonotonicMsKey)
    defaults.removeObject(forKey: backgroundedBootIdKey)
  }

  /**
   Whether a background window's grace period has elapsed. The window must
   belong to the current boot, and both the wall-clock and monotonic elapsed
   times must be finite and within `[0, intervalMs)`. Missing or non-finite
   timestamps, a mismatched or missing boot identity, a non-finite interval,
   negative elapsed time and an interval at or below zero are all expired, so
   the mirror stays withheld until foreground visibility or unlock clears the
   window.
   */
  static func isGracePeriodExpired(
    now: Date = Date(),
    monotonicNowMs: Double? = ArtifactLockTerms.monotonicNowMs(),
    backgroundedAtMs: Double,
    backgroundedAtMonotonicMs: Double?,
    intervalMs: Double,
    backgroundedBootId: String?,
    bootId: String? = ArtifactLockTerms.bootId()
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
    guard
      let backgroundedBootId,
      let bootId,
      !backgroundedBootId.isEmpty,
      backgroundedBootId == bootId
    else {
      return true
    }
    return wallElapsed < 0 || wallElapsed >= interval
      || monotonicElapsed < 0 || monotonicElapsed >= interval
  }
}
