package com.kilocode.artifactsprovider

import android.content.Context
import android.content.SharedPreferences
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import java.util.concurrent.Executors

/**
 * Biometric App Lock terms for the exported [ArtifactsDocumentsProvider].
 *
 * DocumentsUI can query the provider in a headless process while the app is
 * cold, locked, or backgrounded past the lock interval. The provider therefore
 * asks this store whether the mirror must stay withheld before reading or
 * serving the manifest.
 *
 * The switch, interval and backgrounded timestamp persist in
 * [SharedPreferences]; the visibility flag deliberately does not. A fresh
 * process starts hidden and, while the persisted switch is absent, withheld:
 * an install that has never been told the lock's settled terms must not serve
 * the mirror before the app has read its preference.
 */
object ArtifactsLockStore {
  private const val PREFERENCES_NAME = "artifacts-provider-lock"
  private const val KEY_LOCK_ENABLED = "lock_enabled"
  private const val KEY_LOCK_INTERVAL_MS = "lock_interval_ms"
  private const val KEY_BACKGROUNDED_AT_ELAPSED_MS = "backgrounded_at_elapsed_ms"
  private const val KEY_BACKGROUNDED_BOOT_COUNT = "backgrounded_boot_count"
  /** Legacy wall-clock window key; treated as withheld until cleared. */
  private const val KEY_BACKGROUNDED_AT_MS = "backgrounded_at_ms"
  private const val KEY_CLEAR_FENCED = "clear_fenced"
  private const val WRITE_ATTEMPTS = 2

  private val stateLock = Any()
  private val writes = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "artifacts-lock-store").apply { isDaemon = true }
  }

  private var loaded = false
  private var visible = false
  private var foreground = true
  /** Persisted switch, or `null` until this install has received settled terms. */
  private var lockEnabled: Boolean? = null
  private var lockIntervalMs = 0L
  private var backgroundedAtElapsedMs: Long? = null
  private var backgroundedBootCount: Int? = null
  private var legacyBackgroundedWindow = false
  private var persistenceFailed = false
  private var clearFenced = false
  private var clearFencePersistenceFailed = false

  private data class LockSnapshot(
    val enabled: Boolean?,
    val intervalMs: Long,
    val backgroundedAtElapsedMs: Long?,
    val backgroundedBootCount: Int?,
    val clearFenced: Boolean,
  )

  fun setLock(context: Context, enabled: Boolean, intervalMs: Long) {
    val normalized = intervalMs.coerceAtLeast(0L)
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      lockEnabled = enabled
      lockIntervalMs = normalized
      when {
        !enabled -> clearBackgroundWindowLocked()
        // The app left the foreground while the lock was still off or its
        // terms were unsettled. Enabling it now must still close the window
        // once the interval has passed.
        !foreground -> if (!hasBackgroundWindowLocked()) {
          backgroundedAtElapsedMs = SystemClock.elapsedRealtime()
          backgroundedBootCount = readBootCount(context)
          legacyBackgroundedWindow = false
        }
        // In the foreground no background window is running.
        else -> clearBackgroundWindowLocked()
      }
      persistLocked(context)
    }
  }

  /**
   * Updates the process-local visibility flag. The flag is not persisted. A
   * foreground `true` closes a window left over from a process killed in the
   * background, but a late update that lands after the activity has
   * backgrounded must not erase the running window.
   */
  fun setVisible(context: Context, visible: Boolean) {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      this.visible = visible
      if (visible && foreground && hasBackgroundWindowLocked()) {
        clearBackgroundWindowLocked()
        if (lockEnabled == true) {
          persistLocked(context)
        }
      }
    }
  }

  fun recordBackgrounded(
    context: Context,
    now: Long = SystemClock.elapsedRealtime(),
    bootCount: Int? = null,
  ) {
    val effectiveBootCount = bootCount ?: readBootCount(context)
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      foreground = false
      // Remember the transition even while the lock is off or unsettled: if
      // the lock is enabled later during this background stay, the window
      // still starts from here.
      backgroundedAtElapsedMs = now
      backgroundedBootCount = effectiveBootCount
      legacyBackgroundedWindow = false
      if (lockEnabled == true) {
        persistLocked(context)
      }
    }
  }

  /**
   * Marks the foreground return and closes the background window. Visibility
   * is left alone: the app lock's status edge owns it and re-pushes it on each
   * foreground transition.
   */
  fun onForeground(context: Context) {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      val hadWindow = hasBackgroundWindowLocked()
      foreground = true
      clearBackgroundWindowLocked()
      if (hadWindow && lockEnabled == true) {
        persistLocked(context)
      }
    }
  }

  fun isWithheld(
    context: Context,
    now: Long = SystemClock.elapsedRealtime(),
    bootCount: Int? = null,
  ): Boolean {
    val effectiveBootCount = bootCount ?: readBootCount(context)
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      if (clearFenced || clearFencePersistenceFailed) {
        return true
      }
      if (persistenceFailed) {
        return true
      }
      // An absent switch withholds until the app has pushed its settled terms.
      val enabled = lockEnabled ?: return true
      if (!enabled) {
        return false
      }
      // A legacy wall-clock-only window cannot be evaluated against a
      // monotonic clock, so it stays withheld until foreground unlock clears it.
      if (legacyBackgroundedWindow) {
        return true
      }
      if (!visible) {
        return true
      }
      val backgroundedAt = backgroundedAtElapsedMs ?: return false
      // The monotonic clock resets on reboot, so a window only belongs to the
      // boot that recorded it. Fail closed when the boot count is missing or
      // has changed.
      if (requiresBootCount() &&
        (backgroundedBootCount == null || effectiveBootCount == null ||
          backgroundedBootCount != effectiveBootCount)
      ) {
        return true
      }
      val elapsed = now - backgroundedAt
      return elapsed < 0 || elapsed >= lockIntervalMs
    }
  }

  private fun ensureLoadedLocked(context: Context) {
    if (loaded) {
      return
    }
    val prefs = preferences(context)
    lockEnabled = if (prefs.contains(KEY_LOCK_ENABLED)) {
      prefs.getBoolean(KEY_LOCK_ENABLED, false)
    } else {
      null
    }
    lockIntervalMs = prefs.getLong(KEY_LOCK_INTERVAL_MS, 0L).coerceAtLeast(0L)
    backgroundedAtElapsedMs = if (prefs.contains(KEY_BACKGROUNDED_AT_ELAPSED_MS)) {
      prefs.getLong(KEY_BACKGROUNDED_AT_ELAPSED_MS, 0L)
    } else {
      null
    }
    backgroundedBootCount = if (prefs.contains(KEY_BACKGROUNDED_BOOT_COUNT)) {
      prefs.getInt(KEY_BACKGROUNDED_BOOT_COUNT, -1)
    } else {
      null
    }
    legacyBackgroundedWindow = prefs.contains(KEY_BACKGROUNDED_AT_MS)
    clearFenced = prefs.getBoolean(KEY_CLEAR_FENCED, false)
    clearFencePersistenceFailed = false
    loaded = true
  }

  /**
   * Sets or lifts the persisted clear fence that withholds the mirror after a
   * failed clear, independent of the App Lock switch or visibility. Returns
   * whether the fence changed so the caller signals the roots only on a
   * transition.
   */
  fun setClearFenced(context: Context, fenced: Boolean): Boolean {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      val changed = clearFenced != fenced
      if (!changed && !clearFencePersistenceFailed) {
        return false
      }
      clearFenced = fenced
      persistLocked(context)
      return changed
    }
  }

  /** Whether the clear fence is active, failing closed after a rejected fenced write. */
  fun isClearFenced(context: Context): Boolean {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      return clearFenced || clearFencePersistenceFailed
    }
  }

  private fun hasBackgroundWindowLocked(): Boolean =
    backgroundedAtElapsedMs != null || legacyBackgroundedWindow

  private fun clearBackgroundWindowLocked() {
    backgroundedAtElapsedMs = null
    backgroundedBootCount = null
    legacyBackgroundedWindow = false
  }

  private fun requiresBootCount(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N

  private fun readBootCount(context: Context): Int? {
    if (!requiresBootCount()) {
      return null
    }
    return try {
      val bootCount = Settings.Global.getInt(
        context.contentResolver,
        Settings.Global.BOOT_COUNT,
      )
      if (bootCount >= 0) bootCount else null
    } catch (_: Exception) {
      null
    }
  }

  /**
   * Persists the current snapshot on the dedicated writer thread so lifecycle
   * callbacks and JS calls never block on a disk commit, and the store monitor
   * is never held across one.
   */
  private fun persistLocked(context: Context) {
    val snapshot = LockSnapshot(
      lockEnabled,
      lockIntervalMs,
      backgroundedAtElapsedMs,
      backgroundedBootCount,
      clearFenced,
    )
    val appContext = context.applicationContext ?: context
    writes.execute {
      val persisted = writeSnapshot(appContext, snapshot)
      synchronized(stateLock) {
        // A failed write while the lock is on (or still unsettled) must not
        // leave the provider open until some later write happens to succeed.
        persistenceFailed = !persisted && snapshot.enabled != false
        if (!persisted && snapshot.clearFenced) {
          clearFencePersistenceFailed = true
        } else if (persisted) {
          clearFencePersistenceFailed = false
        }
      }
    }
  }

  private fun writeSnapshot(context: Context, snapshot: LockSnapshot): Boolean {
    repeat(WRITE_ATTEMPTS) {
      val editor = preferences(context)
        .edit()
        .putLong(KEY_LOCK_INTERVAL_MS, snapshot.intervalMs)
      if (snapshot.enabled == null) {
        editor.remove(KEY_LOCK_ENABLED)
      } else {
        editor.putBoolean(KEY_LOCK_ENABLED, snapshot.enabled)
      }
      if (snapshot.backgroundedAtElapsedMs == null) {
        editor.remove(KEY_BACKGROUNDED_AT_ELAPSED_MS)
      } else {
        editor.putLong(KEY_BACKGROUNDED_AT_ELAPSED_MS, snapshot.backgroundedAtElapsedMs)
      }
      if (snapshot.backgroundedBootCount == null) {
        editor.remove(KEY_BACKGROUNDED_BOOT_COUNT)
      } else {
        editor.putInt(KEY_BACKGROUNDED_BOOT_COUNT, snapshot.backgroundedBootCount)
      }
      editor.remove(KEY_BACKGROUNDED_AT_MS)
      if (snapshot.clearFenced) {
        editor.putBoolean(KEY_CLEAR_FENCED, true)
      } else {
        editor.remove(KEY_CLEAR_FENCED)
      }
      if (editor.commit()) {
        return true
      }
    }
    return false
  }

  private fun preferences(context: Context): SharedPreferences =
    context.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)
}
