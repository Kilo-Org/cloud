import Foundation
import UserNotifications

/// Applies the per-Focus agent-progress choice on the iOS delivery path the app
/// is not on.
///
/// The foreground notification handler in `src/lib/notifications.ts` sees a push
/// only while the app is in the foreground, so on its own the choice stored by
/// `AgentProgressFocusFilter` would hold for a foreground banner and not for a
/// background or killed-app delivery. iOS hands a `mutable-content` push to this
/// extension before it shows it, which is the one place the stored choice can
/// still be applied. The server attaches that flag to exactly the pushes this
/// extension may drop — see `iosMutableContentForPushData` in
/// `packages/notifications/src/push-presentation.ts`.
final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var request: UNNotificationRequest?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    self.request = request

    guard !NotificationFocusFilterStorage.isAgentProgressAllowed() else {
      // Everything the user did not exclude is delivered untouched: this
      // extension only ever drops, it never rewrites copy or counts.
      contentHandler(request.content)
      return
    }

    // The delivered content carries no alert, so the system posts nothing
    // visible for this push. Only an extension failure re-delivers the
    // original (see `serviceExtensionTimeWillExpire`).
    contentHandler(UNMutableNotificationContent())
  }

  override func serviceExtensionTimeWillExpire() {
    // Never turn a timeout into a silent drop: the window closed before the
    // choice could be applied, so deliver the push as it arrived.
    if let contentHandler {
      contentHandler(request?.content ?? UNMutableNotificationContent())
    }
    contentHandler = nil
    request = nil
  }
}
