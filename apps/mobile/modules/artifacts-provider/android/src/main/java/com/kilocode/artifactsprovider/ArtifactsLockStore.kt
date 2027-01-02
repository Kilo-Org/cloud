package com.kilocode.artifactsprovider

import android.content.Context
import android.content.SharedPreferences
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
  private const val KEY_BACKGROUNDED_AT_MS = "backgrounded_at_ms"
  private const val KEY_MIRROR_FENCED = "mirror_fenced"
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
  private var backgroundedAtMs: Long? = null
  private var mirrorFenced = false
  private var persistenceFailed = false

  private data class LockSnapshot(
    val enabled: Boolean?,
    val intervalMs: Long,
    val backgroundedAtMs: Long?,
    val mirrorFenced: Boolean,
  )

  fun setLock(context: Context, enabled: Boolean, intervalMs: Long) {
    val normalized = intervalMs.coerceAtLeast(0L)
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      lockEnabled = enabled
      lockIntervalMs = normalized
      when {
        !enabled -> backgroundedAtMs = null
        // The app left the foreground while the lock was still off or its
        // terms were unsettled. Enabling it now must still close the window
        // once the interval has passed.
        !foreground -> if (backgroundedAtMs == null) {
          backgroundedAtMs = System.currentTimeMillis()
        }
        // In the foreground no background window is running.
        else -> backgroundedAtMs = null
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
      if (visible && foreground && backgroundedAtMs != null) {
        backgroundedAtMs = null
        if (lockEnabled == true) {
          persistLocked(context)
        }
      }
    }
  }

  fun recordBackgrounded(context: Context, now: Long = System.currentTimeMillis()) {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      foreground = false
      // Remember the transition even while the lock is off or unsettled: if
      // the lock is enabled later during this background stay, the window
      // still starts from here.
      backgroundedAtMs = now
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
      val hadWindow = backgroundedAtMs != null
      foreground = true
      backgroundedAtMs = null
      if (hadWindow && lockEnabled == true) {
        persistLocked(context)
      }
    }
  }

  /**
   * Persists whether the provider must stay fenced from serving the mirror.
   * Returns whether the fence changed, so the caller only signals the provider
   * root on a transition. A no-op while the fence already holds the requested
   * value does not touch disk.
   */
  fun setFenced(context: Context, fenced: Boolean): Boolean {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      if (mirrorFenced == fenced) {
        return false
      }
      mirrorFenced = fenced
      persistLocked(context)
      return true
    }
  }

  fun isWithheld(context: Context, now: Long = System.currentTimeMillis()): Boolean {
    synchronized(stateLock) {
      ensureLoadedLocked(context)
      if (mirrorFenced) {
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
      if (!visible) {
        return true
      }
      val backgroundedAt = backgroundedAtMs ?: return false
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
    backgroundedAtMs = if (prefs.contains(KEY_BACKGROUNDED_AT_MS)) {
      prefs.getLong(KEY_BACKGROUNDED_AT_MS, 0L)
    } else {
      null
    }
    mirrorFenced = prefs.getBoolean(KEY_MIRROR_FENCED, false)
    loaded = true
  }

  /**
   * Persists the current snapshot on the dedicated writer thread so lifecycle
   * callbacks and JS calls never block on a disk commit, and the store monitor
   * is never held across one.
   */
  private fun persistLocked(context: Context) {
    val snapshot = LockSnapshot(lockEnabled, lockIntervalMs, backgroundedAtMs, mirrorFenced)
    val appContext = context.applicationContext ?: context
    writes.execute {
      val persisted = writeSnapshot(appContext, snapshot)
      synchronized(stateLock) {
        // A failed write while the lock is on (or still unsettled) or while the
        // mirror is fenced must not leave the provider open until some later
        // write happens to succeed.
        persistenceFailed = !persisted && (snapshot.enabled != false || snapshot.mirrorFenced)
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
      if (snapshot.backgroundedAtMs == null) {
        editor.remove(KEY_BACKGROUNDED_AT_MS)
      } else {
        editor.putLong(KEY_BACKGROUNDED_AT_MS, snapshot.backgroundedAtMs)
      }
      if (snapshot.mirrorFenced) {
        editor.putBoolean(KEY_MIRROR_FENCED, true)
      } else {
        editor.remove(KEY_MIRROR_FENCED)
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
