package com.kilocode.activeagentsliveupdate

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.util.Log
import java.util.UUID
import org.json.JSONArray

/**
 * One OS-owned widget deadline and the snapshot's local redraw boundaries; an
 * old delivery never changes a newer snapshot.
 *
 * Both branches run on the durable queue, not on the broadcast thread: each
 * persists SharedPreferences (a synchronous fsync) and makes `AlarmManager` and
 * `NotificationManager` round-trips, and a failure there must be logged rather
 * than thrown, because an exception on the broadcast thread takes the process
 * down. The write is never skipped on a failure, so a refused commit leaves the
 * stored deadline as it was instead of half-replacing it.
 */
class ActiveAgentsDeadlineReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    when (intent.action) {
      Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED ->
        enqueueDurableWrite { restoreWidgetDeadline(context) }
      else -> enqueueDurableWrite { expire(context, intent) }
    }
  }

  companion object {
    private const val STORE = "active-agents-deadlines"
    private const val SNAPSHOT = "widget-snapshot"
    private const val WIDGET = "widget-expiry"
    private const val WIDGET_REDRAW = "widget-redraw"
    private const val REDRAW_TIMES = "widget-redraw-times"
    private const val NOTIFICATION = "notification-expiry"
    private const val GENERATION = "generation"
    private const val ARMED = "armed"
    private const val DEADLINE = "deadline"
    internal const val NOTIFICATION_ID = 1001

    /**
     * Arguments of the alarms armed by this process. The persisted ARMED flag
     * survives force-stop and reboot, but the OS cancels the alarms themselves,
     * so reuse also requires this in-memory record, which starts empty with
     * every process. Bounded by the fixed action names.
     */
    private val armedGenerations = mutableMapOf<String, String>()

    @Synchronized
    fun setWidgetSnapshot(
      context: Context,
      snapshot: String,
      expiresAt: Long,
      redrawTimesJson: String = "[]"
    ): Boolean {
      return replace(context, WIDGET, expiresAt, snapshot, parseTimes(redrawTimesJson))
    }

    fun getWidgetSnapshot(context: Context): String? =
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(SNAPSHOT, null)

    /** Notification.Builder.setTimeoutAfter is unavailable on supported API 24–25. */
    @Synchronized
    fun setLegacyNotificationTimeout(context: Context, timeoutMs: Long) {
      val deadline = if (timeoutMs > 0) System.currentTimeMillis() + timeoutMs else 0
      replace(context, NOTIFICATION, deadline)
    }

    private fun parseTimes(raw: String?): List<Long> {
      if (raw == null) {
        return emptyList()
      }
      return try {
        val array = JSONArray(raw)
        (0 until array.length())
          .mapNotNull { index ->
            val value = array.optLong(index, 0)
            if (value > 0) value else null
          }
          .sorted()
          .distinct()
      } catch (_: Exception) {
        emptyList()
      }
    }

    private fun armAlarm(
      context: Context,
      action: String,
      deadline: Long,
      generation: String
    ): Boolean {
      val intent = Intent(context, ActiveAgentsDeadlineReceiver::class.java)
        .setAction(action)
        .putExtra(DEADLINE, deadline)
        .putExtra(GENERATION, generation)
      val operation = PendingIntent.getBroadcast(
        context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      val alarms = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
      alarms.cancel(operation)
      armedGenerations.remove(action)
      if (deadline <= System.currentTimeMillis()) {
        operation.cancel()
        return false
      }
      alarmWhileIdle(alarms, deadline, operation)
      armedGenerations[action] = generation
      return true
    }

    private fun cancelAlarm(context: Context, action: String) {
      val operation = PendingIntent.getBroadcast(
        context,
        0,
        Intent(context, ActiveAgentsDeadlineReceiver::class.java).setAction(action),
        PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
      ) ?: return
      val alarms = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
      alarms.cancel(operation)
      operation.cancel()
      armedGenerations.remove(action)
    }

    private fun replace(
      context: Context,
      action: String,
      deadline: Long,
      snapshot: String? = null,
      redrawTimes: List<Long>? = null
    ): Boolean {
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      val now = System.currentTimeMillis()
      // Snapshot updates that keep the same live deadline reuse the armed alarm and
      // its generation, avoiding UUID minting and alarm system-service IPC. A zero
      // deadline has no alarm to arm, so its persisted generation can be reused
      // without the process-local check; a live deadline must also still be armed
      // by this process. Snapshot-less callers must take the full path so boot
      // restore still re-arms a lost alarm.
      val storedGeneration = preferences.getString("$action-$GENERATION", null)
      val storedDeadline = preferences.getLong(action, 0)
      val storedArmed = preferences.getBoolean("$action-$ARMED", false)
      val reuseAlarm = snapshot != null && storedGeneration != null && storedArmed &&
        storedDeadline == deadline &&
        (deadline == 0L || (armedGenerations[action] == storedGeneration && deadline > now))

      val generation = if (reuseAlarm) storedGeneration!! else UUID.randomUUID().toString()
      val suppliedRedraws = redrawTimes?.sorted()?.distinct()
      // A boundary that elapsed between the JS computation and this coalesced
      // write still represents a visible transition: trigger one redraw for it
      // instead of dropping it until the next stored boundary.
      val elapsedRedraw = suppliedRedraws?.any { it <= now } == true
      val scheduledRedraws = suppliedRedraws?.filter { it > now }
      // SharedPreferences applies an editor's changes to its in-memory map
      // before the disk write, so a refused commit still leaves every edited
      // key at the rejected value. Capture the previous values of every key
      // this write touches and restore them all on a refused commit; otherwise
      // the next successful commit would serialize those rejected keys to disk
      // alongside the previous snapshot.
      val previousValues = preferences.all
      val touchedKeys = buildList {
        if (!reuseAlarm) {
          add(action)
          add("$action-$GENERATION")
          add("$action-$ARMED")
        }
        if (snapshot != null) add(SNAPSHOT)
        if (scheduledRedraws != null) {
          add(WIDGET_REDRAW)
          add("$WIDGET_REDRAW-$GENERATION")
          add(REDRAW_TIMES)
        }
      }
      val editor = preferences.edit()
      if (!reuseAlarm) {
        editor.putLong(action, deadline)
          .putString("$action-$GENERATION", generation)
          .putBoolean("$action-$ARMED", false)
      }
      if (snapshot != null) editor.putString(SNAPSHOT, snapshot)
      if (scheduledRedraws != null) {
        if (scheduledRedraws.isEmpty()) {
          editor.remove(WIDGET_REDRAW)
            .remove("$WIDGET_REDRAW-$GENERATION")
            .remove(REDRAW_TIMES)
        } else {
          editor.putLong(WIDGET_REDRAW, scheduledRedraws[0])
            .putString("$WIDGET_REDRAW-$GENERATION", UUID.randomUUID().toString())
            .putString(REDRAW_TIMES, JSONArray(scheduledRedraws).toString())
        }
      }
      // Commit before returning across the bridge so process exit cannot lose a blank,
      // and report a refused commit instead of throwing: the callers are the JS bridge
      // and the broadcast thread, and neither has an error surface for it. The stored
      // deadline stays as it was, which the next write or restore corrects.
      if (!editor.commit()) {
        Log.e(ACTIVE_AGENTS_TAG, "Cannot persist the active agents deadline")
        restorePreviousValues(preferences, previousValues, touchedKeys)
        return false
      }
      if (!reuseAlarm) {
        val armed = armAlarm(context, action, deadline, generation)
        if (!armed && deadline > 0) {
          // The deadline elapsed between persistence and arming: consume it now
          // instead of leaving an orphaned past deadline with no alarm.
          expire(context, Intent(context, ActiveAgentsDeadlineReceiver::class.java)
            .setAction(action)
            .putExtra(DEADLINE, deadline)
            .putExtra(GENERATION, generation))
        } else if (!preferences.edit().putBoolean("$action-$ARMED", true).commit()) {
          // Record that the alarm reached its final state only after the AlarmManager calls
          // succeed. A process death or arming failure between the commit above and here
          // leaves this false, so the next same-deadline update re-arms instead of trusting
          // the prefs.
          Log.e(ACTIVE_AGENTS_TAG, "Cannot persist the active agents deadline")
        }
      }
      if (scheduledRedraws != null) {
        val redrawDeadline = preferences.getLong(WIDGET_REDRAW, 0)
        val redrawGeneration = preferences.getString("$WIDGET_REDRAW-$GENERATION", null)
        if (redrawDeadline > 0 && redrawGeneration != null) {
          if (!armAlarm(context, WIDGET_REDRAW, redrawDeadline, redrawGeneration)) {
            redraw(context, Intent(WIDGET_REDRAW)
              .putExtra(DEADLINE, redrawDeadline)
              .putExtra(GENERATION, redrawGeneration))
            return true
          }
        } else {
          cancelAlarm(context, WIDGET_REDRAW)
        }
        if (elapsedRedraw) {
          triggerWidgetRedraw(context)
        }
      }
      return true
    }

    /**
     * Re-arm deadlines after the app process starts. Force-stop cancels every
     * alarm the app scheduled while the persisted [ARMED] flags still say the
     * alarms exist, so clear those flags and restore both stored deadlines
     * instead of trusting them.
     */
    @Synchronized
    fun restoreDeadlinesAfterProcessStart(context: Context) {
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      if (!preferences.edit()
        .putBoolean("$WIDGET-$ARMED", false)
        .putBoolean("$NOTIFICATION-$ARMED", false)
        .commit()
      ) {
        Log.e(ACTIVE_AGENTS_TAG, "Cannot persist the active agents deadline")
      }
      restoreWidgetDeadline(context)
      restoreNotificationDeadline(context)
    }

    @Synchronized
    private fun restoreWidgetDeadline(context: Context) {
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      val deadline = preferences.getLong(WIDGET, 0)
      // Privacy and signed-out snapshots persist a zero deadline in the same commit,
      // but an empty surface can still carry local redraw boundaries with no expiry.
      if (deadline > 0) {
        // Keep the original expiry and snapshot; replace only the alarm generation.
        replace(context, WIDGET, deadline)
        // Also handle an expiry that passed while down or during alarm restoration.
        expire(context, Intent(WIDGET)
          .putExtra(DEADLINE, deadline)
          .putExtra(GENERATION, preferences.getString("$WIDGET-$GENERATION", null)))
      }
      val redrawDeadline = preferences.getLong(WIDGET_REDRAW, 0)
      if (redrawDeadline <= 0) return
      redraw(context, Intent(WIDGET_REDRAW)
        .putExtra(DEADLINE, redrawDeadline)
        .putExtra(GENERATION, preferences.getString("$WIDGET_REDRAW-$GENERATION", null)))
    }

    @Synchronized
    private fun restoreNotificationDeadline(context: Context) {
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      val deadline = preferences.getLong(NOTIFICATION, 0)
      if (deadline <= 0) return
      // Keep the original expiry; replace only the alarm generation.
      replace(context, NOTIFICATION, deadline)
      // Also handle an expiry that passed while down or during alarm restoration.
      expire(context, Intent(NOTIFICATION)
        .putExtra(DEADLINE, deadline)
        .putExtra(GENERATION, preferences.getString("$NOTIFICATION-$GENERATION", null)))
    }

    @Synchronized
    private fun expire(context: Context, intent: Intent) {
      val action = intent.action ?: return
      if (action == WIDGET_REDRAW) {
        redraw(context, intent)
        return
      }
      if (action != WIDGET && action != NOTIFICATION) return
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      val deadline = preferences.getLong(action, 0)
      if (deadline <= 0 || deadline > System.currentTimeMillis() ||
        deadline != intent.getLongExtra(DEADLINE, 0) ||
        preferences.getString("$action-$GENERATION", null) != intent.getStringExtra(GENERATION)
      ) return

      // A refused consume is logged, not thrown: the deadline then still reads as
      // expired, and the next delivery or restore retries it. The retained Home
      // widget keeps changing copy after activity expiry, so its local redraw
      // list and alarm outlive the activity deadline.
      val previousValues = preferences.all
      if (!preferences.edit()
        .remove(action)
        .remove("$action-$GENERATION")
        .remove("$action-$ARMED")
        .commit()
      ) {
        Log.e(ACTIVE_AGENTS_TAG, "Cannot consume the active agents deadline")
        restorePreviousValues(
          preferences,
          previousValues,
          listOf(action, "$action-$GENERATION", "$action-$ARMED")
        )
        return
      }
      armedGenerations.remove(action)
      if (action == NOTIFICATION) {
        val notifications = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        notifications.cancel(NOTIFICATION_ID)
        return
      }
      triggerWidgetRedraw(context)
    }

    @Synchronized
    private fun redraw(context: Context, intent: Intent) {
      val preferences = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
      val deadline = preferences.getLong(WIDGET_REDRAW, 0)
      val generation = preferences.getString("$WIDGET_REDRAW-$GENERATION", null)
      if (deadline <= 0 || generation == null ||
        deadline != intent.getLongExtra(DEADLINE, 0) ||
        generation != intent.getStringExtra(GENERATION)
      ) return
      val now = System.currentTimeMillis()
      if (deadline > now && armAlarm(context, WIDGET_REDRAW, deadline, generation)) {
        return
      }
      val remaining = parseTimes(preferences.getString(REDRAW_TIMES, null))
        .filter { it > System.currentTimeMillis() }
      val next = remaining.firstOrNull()
      val nextGeneration = if (next == null) null else UUID.randomUUID().toString()
      val previousValues = preferences.all
      val touchedKeys = listOf(WIDGET_REDRAW, "$WIDGET_REDRAW-$GENERATION", REDRAW_TIMES)
      val editor = preferences.edit()
      if (next != null && nextGeneration != null) {
        editor.putLong(WIDGET_REDRAW, next)
          .putString("$WIDGET_REDRAW-$GENERATION", nextGeneration)
          .putString(REDRAW_TIMES, remaining.joinToString(",", "[", "]"))
      } else {
        editor.remove(WIDGET_REDRAW)
          .remove("$WIDGET_REDRAW-$GENERATION")
          .remove(REDRAW_TIMES)
      }
      if (!editor.commit()) {
        Log.e(ACTIVE_AGENTS_TAG, "Cannot consume the active agents deadline")
        restorePreviousValues(preferences, previousValues, touchedKeys)
        return
      }
      if (next != null && nextGeneration != null) {
        if (!armAlarm(context, WIDGET_REDRAW, next, nextGeneration)) {
          redraw(context, Intent(WIDGET_REDRAW)
            .putExtra(DEADLINE, next)
            .putExtra(GENERATION, nextGeneration))
          return
        }
      }
      triggerWidgetRedraw(context)
    }

    /**
     * SharedPreferences.Editor applies changes to the in-memory map before its
     * disk write, so a refused commit leaves the edited keys at the rejected
     * values. Restore every key the failed editor touched to its previous
     * value, including removing keys that did not exist, so the in-memory map
     * keeps matching the last durable write.
     */
    private fun restorePreviousValues(
      preferences: SharedPreferences,
      previousValues: Map<String, Any?>,
      keys: Collection<String>
    ) {
      val restore = preferences.edit()
      for (key in keys) {
        when (val value = previousValues[key]) {
          null -> restore.remove(key)
          is String -> restore.putString(key, value)
          is Long -> restore.putLong(key, value)
          is Boolean -> restore.putBoolean(key, value)
          is Int -> restore.putInt(key, value)
          is Float -> restore.putFloat(key, value)
          is Set<*> -> {
            @Suppress("UNCHECKED_CAST")
            restore.putStringSet(key, value as Set<String>)
          }
          else -> restore.remove(key)
        }
      }
      restore.apply()
    }

    private fun triggerWidgetRedraw(context: Context) {
      // The installed widget provider starts its durable headless worker for each instance.
      // That handler re-reads the stored snapshot, including any intervening privacy blank.
      val provider = ComponentName(context.packageName, "${context.packageName}.widget.${BuildConfig.ANDROID_WIDGET_NAME}")
      val ids = AppWidgetManager.getInstance(context).getAppWidgetIds(provider)
      if (ids.isEmpty()) return
      context.sendBroadcast(
        Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
          .setComponent(provider)
          .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids)
      )
    }
  }
}
