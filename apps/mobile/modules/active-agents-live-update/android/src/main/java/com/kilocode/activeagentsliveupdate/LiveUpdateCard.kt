// generated from live-update-card-contract.json; do not edit by hand.
package com.kilocode.activeagentsliveupdate

import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

/** One card's content and actions, as the JS bridge (`live-update.ts`) sends it. */
class LiveUpdateCard : Record {
  @Field val title: String = ""
  @Field val text: String = ""
  @Field val textIsError: Boolean = false
  @Field val subText: String? = null
  @Field val compactText: String? = null
  @Field val openLabel: String = ""
  @Field val openUrl: String = ""
  @Field val approveLabel: String? = null
  @Field val approveSessionId: String? = null
  @Field val approvePermissionId: String? = null
  @Field val newAgentLabel: String? = null
  @Field val newAgentUrl: String = ""
}
