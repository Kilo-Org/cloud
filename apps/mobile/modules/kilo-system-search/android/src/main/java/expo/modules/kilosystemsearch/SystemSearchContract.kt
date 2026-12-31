// generated from system-search-contract.json; do not edit by hand.

package expo.modules.kilosystemsearch

internal object SystemSearchContract {
  const val APP_SCHEME_PREFIX = "kiloapp://"
  const val APP_GROUP_PREFIX = "/(app)/"

  const val TIMEOUT_SECONDS = 30L
  const val TIMEOUT_MESSAGE = "The system search index did not respond."

  const val TIMEOUT_ERROR_CODE = "ERR_SYSTEM_SEARCH_TIMEOUT"
  const val UNRESOLVED_ERROR_CODE = "ERR_SYSTEM_SEARCH_UNRESOLVED"
  const val SESSION_HREF_PREFIX = "/(app)/agent-chat/"
  const val PULL_REQUEST_HREF_PREFIX = "/(app)/pr-review/"
  const val FINDING_HREF_PREFIX = "/(app)/security-agent/"

  val MOVED_HREF_PREFIXES = listOf(
    "/(app)/(tabs)/(3_profile)/security-agent" to "/(app)/security-agent",
  )
}
