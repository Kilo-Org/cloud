package com.kilocode.artifactsprovider

import android.content.Context
import android.content.SharedPreferences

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
 * process starts hidden until the app has read the preference and, with the
 * lock on, unlocked, so a headless query can never reveal titles or files.
 */
object ArtifactsLockStore {
  private const val PREFERENCES_NAME = "artifacts-provider-lock"
  private const val KEY_LOCK_ENABLED = "lock_enabled"
  private const val KEY_LOCK_INTERVAL_MS = "lock_interval_ms"
  private const val KEY_BACKGROUNDED_AT_MS = "backgrounded_at_ms"

  private val visibilityLock = Any()
  private var visible = false

  @Synchronized
  fun setLock(context: Context, enabled: Boolean, intervalMs: Long) {
    val editor = preferences(context)
      .edit()
      .putBoolean(KEY_LOCK_ENABLED, enabled)
      .putLong(KEY_LOCK_INTERVAL_MS, intervalMs.coerceAtLeast(0L))
    if (!enabled) {
      editor.remove(KEY_BACKGROUNDED_AT_MS)
    }
    editor.commit()
  }

  @Synchronized
  fun setVisible(context: Context, visible: Boolean) {
    synchronized(visibilityLock) {
      this.visible = visible
    }
    if (visible) {
      // The app is in use, so no background window is running.
      preferences(context).edit().remove(KEY_BACKGROUNDED_AT_MS).commit()
    }
  }

  @Synchronized
  fun recordBackgrounded(context: Context, now: Long = System.currentTimeMillis()) {
    val prefs = preferences(context)
    if (!prefs.getBoolean(KEY_LOCK_ENABLED, false)) {
      return
    }
    prefs.edit().putLong(KEY_BACKGROUNDED_AT_MS, now).commit()
  }

  /**
   * Closes the window when the app returns to the foreground past the lock
   * interval. Returns whether visibility was cleared so the caller can notify
   * DocumentsUI.
   */
  @Synchronized
  fun onForeground(context: Context, now: Long = System.currentTimeMillis()): Boolean {
    val prefs = preferences(context)
    val withheld = isWithheldLocked(prefs, now)
    if (withheld) {
      synchronized(visibilityLock) {
        visible = false
      }
    }
    prefs.edit().remove(KEY_BACKGROUNDED_AT_MS).commit()
    return withheld
  }

  @Synchronized
  fun isWithheld(context: Context, now: Long = System.currentTimeMillis()): Boolean =
    isWithheldLocked(preferences(context), now)

  private fun isWithheldLocked(prefs: SharedPreferences, now: Long): Boolean {
    if (!prefs.getBoolean(KEY_LOCK_ENABLED, false)) {
      return false
    }
    val isVisible = synchronized(visibilityLock) { visible }
    if (!isVisible) {
      return true
    }
    if (!prefs.contains(KEY_BACKGROUNDED_AT_MS)) {
      return false
    }
    val backgroundedAt = prefs.getLong(KEY_BACKGROUNDED_AT_MS, 0L)
    val interval = prefs.getLong(KEY_LOCK_INTERVAL_MS, 0L)
    val elapsed = now - backgroundedAt
    return elapsed < 0 || elapsed >= interval
  }

  private fun preferences(context: Context): SharedPreferences =
    context.getSharedPreferences(PREFERENCES_NAME, Context.MODE_PRIVATE)
}
