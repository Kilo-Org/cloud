package com.kilocode.activeagentsliveupdate

import android.app.KeyguardManager
import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager

/**
 * The one Approve transport both Android cards share: a tap that starts the
 * headless approval once the device is unlocked.
 *
 * Approve starts the approval, so every surface sends the tap to
 * `ActiveAgentsApprovalActivity` rather than straight to the worker, and the
 * action also carries the platform's authentication requirement where the
 * platform has one (API 31+), so the keyguard appears before the intent is even
 * sent. Dismissal and Open keep their own transports.
 *
 * One record per request: a session card's Approve record is named by the
 * session and the ask it answers, so a newer ask is a different record and can
 * never rewrite the one a card in the shade still shows. A post that does not
 * land therefore leaves the card answering the request it shows.
 *
 * Android-only by capability: an iOS Live Activity's control performs inside
 * the app's process (`src/glanceable-ios/interaction.ts`), which only runs on an
 * unlocked device in the first place.
 */
internal object ApprovalGate {
  /**
   * The activity intent answering one card's request. A followed session card
   * names its session and approval key; the aggregate card names its session
   * and permission id instead. Either identity is part of the data URI, so a
   * newer ask is a different record and cannot rewrite the one a card in the
   * shade still shows. An unbound legacy intent keeps no data, which is what
   * dismiss uses to find and cancel it.
   */
  fun intent(
    context: Context,
    sessionId: String?,
    approvalKey: String?,
    permissionId: String? = null
  ): Intent {
    val intent = Intent(context, ActiveAgentsApprovalActivity::class.java)
    if (sessionId != null) {
      if (permissionId != null) {
        intent.data = Uri.parse(
          SessionNotificationIdentity.aggregateAskData(sessionId, permissionId)
        )
        intent.putExtra(ActiveAgentsApproveWorker.KEY_SESSION_ID, sessionId)
        intent.putExtra(ActiveAgentsApproveWorker.KEY_PERMISSION_ID, permissionId)
      } else {
        intent.data = Uri.parse(
          if (approvalKey == null) {
            SessionNotificationIdentity.sessionData(sessionId)
          } else {
            SessionNotificationIdentity.askData(sessionId, approvalKey)
          }
        )
        intent.putExtra(ActiveAgentsApproveWorker.KEY_SESSION_ID, sessionId)
        intent.putExtra(ActiveAgentsApproveWorker.KEY_APPROVAL_KEY, approvalKey)
      }
    }
    return intent
  }

  /** The Approve action's record. Immutable: only this app builds its extras. */
  fun pendingIntent(
    context: Context,
    requestCode: Int,
    sessionId: String?,
    approvalKey: String?,
    permissionId: String? = null
  ): PendingIntent =
    PendingIntent.getActivity(
      context,
      requestCode,
      intent(context, sessionId, approvalKey, permissionId),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

  /**
   * Cancel the Approve record of one card. The record is found by the same
   * request code and intent `pendingIntent` built it from, and `FLAG_NO_CREATE`
   * answers null instead of making one, so a card that was never posted leaves
   * nothing behind.
   */
  fun cancel(
    context: Context,
    requestCode: Int,
    sessionId: String?,
    approvalKey: String?,
    permissionId: String? = null
  ) {
    PendingIntent.getActivity(
      context,
      requestCode,
      intent(context, sessionId, approvalKey, permissionId),
      PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
    )?.cancel()
  }

  /**
   * The Approve action. From API 31 the platform holds the tap until the device
   * is unlocked and shows the keyguard itself; below it the gate activity is
   * what asks, because the action's own authentication flag does not exist.
   */
  fun action(
    context: Context,
    icon: Int,
    label: String,
    pendingIntent: PendingIntent
  ): Notification.Action =
    CardBuilders.action(context, icon, label, pendingIntent, authenticationRequired = true)

  /** The device is locked behind a credential the user has set. */
  fun isDeviceLocked(context: Context): Boolean =
    (context.getSystemService(Context.KEYGUARD_SERVICE) as KeyguardManager).isDeviceLocked

  /**
   * Run one answer as headless JS in a unique work order, named for the ask it
   * answers (`workName`). `KEEP` means a double tap of that ask while its answer
   * is in flight enqueues nothing, so it cannot be answered twice, while a
   * different ask keeps its own order.
   */
  fun enqueue(context: Context, intent: Intent) {
    val sessionId = intent.getStringExtra(ActiveAgentsApproveWorker.KEY_SESSION_ID)
    val approvalKey = intent.getStringExtra(ActiveAgentsApproveWorker.KEY_APPROVAL_KEY)
    val permissionId = intent.getStringExtra(ActiveAgentsApproveWorker.KEY_PERMISSION_ID)
    val request = OneTimeWorkRequest.Builder(ActiveAgentsApproveWorker::class.java)
      .setInputData(
        Data.Builder()
          .putString(
            ActiveAgentsApproveWorker.KEY_ACTION,
            ActiveAgentsActionReceiver.ACTION_APPROVE
          )
          .putString(ActiveAgentsApproveWorker.KEY_SESSION_ID, sessionId)
          .putString(ActiveAgentsApproveWorker.KEY_APPROVAL_KEY, approvalKey)
          .putString(ActiveAgentsApproveWorker.KEY_PERMISSION_ID, permissionId)
          .build()
      )
      .build()
    WorkManager.getInstance(context)
      .enqueueUniqueWork(
        workName(sessionId, approvalKey, permissionId),
        ExistingWorkPolicy.KEEP,
        request
      )
  }

  /**
   * The unique work name of the one ask this tap answers.
   *
   * A session card names its own session and the exact request it shows, so a
   * repeat tap of that ask is the one `KEEP` suppresses, while a different ask —
   * another session's, or a later request on the same session — gets its own
   * order and is answered instead of being dropped while the first answer is
   * still in flight. The approval key is the SHA-256 hex of the session and
   * permission ids, so a length-prefixed pair is unique per ask and cannot be
   * composed by two different pairs.
   *
   * The aggregate card names its session and permission id under its own
   * prefix, so a repeat of that request is suppressed while a different
   * session or permission gets its own order.
   */
  private fun workName(
    sessionId: String?,
    approvalKey: String?,
    permissionId: String?
  ): String {
    if (sessionId != null && permissionId != null) {
      return "$AGGREGATE_APPROVE_WORK_PREFIX${sessionId.length}:$sessionId$permissionId"
    }
    if (sessionId == null || approvalKey == null) {
      return ActiveAgentsApproveWorker.UNIQUE_WORK_NAME
    }
    return "$APPROVE_WORK_PREFIX${sessionId.length}:$sessionId$approvalKey"
  }

  /** Unique work per answered ask; see `workName`. */
  private const val APPROVE_WORK_PREFIX = "active-agents-approve:"
  private const val AGGREGATE_APPROVE_WORK_PREFIX = "active-agents-approve-permission:"
}
