import Foundation

/// Generated from plugins/home-widget-contract.json by withHomeWidgetRefresh.js.
/// Keep the checked-in copy in sync; prebuild rewrites the widget target copy.
enum HomeWidgetContract {
  static let widgetName = "ActiveAgentsWidget"
  static let keychainAccessGroupInfoPlistKey = "HomeWidgetKeychainAccessGroup"
  static let pendingActionKey = "pendingAction"
  static let pendingApprovalKey = "pendingApprovalKey"
  static let pendingActionAtKey = "pendingActionAt"
  static let approveAction = "approve"
  static let newAgentAction = "new-agent"
  static let pendingActionTTL: Double = 300000
}
