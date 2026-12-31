package com.kilocode.activeagentsliveupdate

import org.json.JSONObject

/**
 * The Kotlin half of `session-card-contract.json`, the single definition of the
 * card JSON bridge and the persisted SharedPreferences shape. Every field key,
 * the absent-optional-string encoding, and the storage-only `finishedUntil` key
 * live there; this object reads and writes exactly that contract.
 */
internal object SessionCardContract {
  /** Written in place of an absent optional string; `optionalString` reads both. */
  const val ABSENT_OPTIONAL_STRING = ""

  /** Stored beside a finished card: the epoch time its window ends. */
  const val FINISHED_UNTIL = "finishedUntil"

  fun toJson(card: SessionNotificationCard): JSONObject = JSONObject().apply {
    put("sessionId", card.sessionId)
    // Kept so a restore can place the card in the account it was followed in;
    // never drawn (spec "Android: privacy").
    put("userId", card.userId ?: ABSENT_OPTIONAL_STRING)
    put("organizationId", card.organizationId ?: ABSENT_OPTIONAL_STRING)
    put("title", card.title)
    put("text", card.text)
    put("subText", card.subText ?: ABSENT_OPTIONAL_STRING)
    put("expandedText", card.expandedText ?: ABSENT_OPTIONAL_STRING)
    put("compactText", card.compactText ?: ABSENT_OPTIONAL_STRING)
    put("openLabel", card.openLabel)
    put("openUrl", card.openUrl)
    put("approveLabel", card.approveLabel ?: ABSENT_OPTIONAL_STRING)
    put("approvalKey", card.approvalKey ?: ABSENT_OPTIONAL_STRING)
    put("whenMs", card.whenMs)
    put("chronometer", card.chronometer)
    put("quietAtMs", card.quietAtMs)
    put("quietWhenMs", card.quietWhenMs)
    put("quietText", card.quietText ?: ABSENT_OPTIONAL_STRING)
    put("promotion", card.promotion)
    put("color", card.color)
  }

  /** Read the shape `toJson` writes; the readable half of the persisted pair. */
  fun fillFromJson(card: SessionNotificationCard, json: JSONObject) {
    card.userId = optionalString(json, "userId")
    card.organizationId = optionalString(json, "organizationId")
    card.subText = optionalString(json, "subText")
    card.expandedText = optionalString(json, "expandedText")
    card.compactText = optionalString(json, "compactText")
    card.approveLabel = optionalString(json, "approveLabel")
    card.approvalKey = optionalString(json, "approvalKey")
    card.sessionId = json.optString("sessionId")
    card.title = json.optString("title")
    card.text = json.optString("text")
    card.openLabel = json.optString("openLabel")
    card.openUrl = json.optString("openUrl")
    card.whenMs = json.optDouble("whenMs", 0.0)
    card.chronometer = json.optBoolean("chronometer")
    card.quietAtMs = json.optDouble("quietAtMs", 0.0)
    card.quietWhenMs = json.optDouble("quietWhenMs", 0.0)
    card.quietText = optionalString(json, "quietText")
    card.promotion = json.optBoolean("promotion")
    card.color = optionalString(json, "color") ?: CardStyle.PRIMARY_DAY
  }

  /**
   * A truly absent field. `optString` answers the four-letter text "null" for a
   * JSON null, which the app sends for every optional field it has no value for.
   */
  fun optionalString(json: JSONObject, key: String): String? {
    if (json.isNull(key)) return null
    return json.optString(key).ifEmpty { null }
  }
}
