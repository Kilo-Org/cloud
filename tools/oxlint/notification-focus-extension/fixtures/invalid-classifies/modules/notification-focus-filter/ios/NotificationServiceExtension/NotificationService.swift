import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    guard !NotificationFocusFilterStorage.isAgentProgressAllowed() else {
      contentHandler(request.content)
      return
    }
    if request.content.userInfo["agentKind"] as? String == "cloud_agent_session" {
      contentHandler(request.content)
      return
    }
    contentHandler(UNMutableNotificationContent())
  }
}
