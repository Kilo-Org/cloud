// generated from system-search-contract.json; do not edit by hand.

enum SystemSearchContract {
  static let appSchemePrefix = "kiloapp://"
  static let appGroupPrefix = "/(app)/"

  static let timeoutSeconds = 30
  static let timeoutMessage = "The system search index did not respond."

  static let timeoutErrorCode = "ERR_SYSTEM_SEARCH_TIMEOUT"
  static let unresolvedErrorCode = "ERR_SYSTEM_SEARCH_UNRESOLVED"
  static let sessionHrefPrefix = "/(app)/agent-chat/"
  static let pullRequestHrefPrefix = "/(app)/pr-review/"
  static let findingHrefPrefix = "/(app)/security-agent/"

  static let movedHrefPrefixes: [(String, String)] = [
    ("/(app)/(tabs)/(3_profile)/security-agent", "/(app)/security-agent"),
  ]
}
