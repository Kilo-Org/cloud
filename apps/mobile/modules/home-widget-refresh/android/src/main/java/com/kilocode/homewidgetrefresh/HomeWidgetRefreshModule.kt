package com.kilocode.homewidgetrefresh

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class HomeWidgetRefreshModule : Module() {
  private val operationLock = Any()
  private var operationEpoch = 0L
  private var destroyed = false
  private val context get() = requireNotNull(appContext.reactContext)

  /** A JS number is a Double; this is the one place the native epoch becomes one. */
  private fun currentOperationEpoch(): Double = synchronized(operationLock) { operationEpoch.toDouble() }

  /**
   * The one gate for a JS mutation: only a later operation writes, and a destroyed
   * module never writes. `configure` and `clear` take an epoch; every other
   * registration deliberately does not.
   */
  private fun withEpoch(epoch: Long, action: () -> Unit): Boolean = synchronized(operationLock) {
    if (destroyed || epoch <= operationEpoch) return@synchronized false
    operationEpoch = epoch
    action()
    true
  }

  override fun definition() = ModuleDefinition {
    Name("HomeWidgetRefresh")
    Function("getOperationEpoch") { currentOperationEpoch() }
    AsyncFunction("createUtsWidgetKey") { environment: String -> HomeWidgetUts.createKey(environment) }
    AsyncFunction("utsWidgetKeySupport") { environment: String -> HomeWidgetUts.supportsKeyCreation(environment) }
    AsyncFunction("appUtsTokenProof") { key: String, nonce: String? -> HomeWidgetUts.tokenProof(HomeWidgetUts.target(key), nonce) }
    AsyncFunction("appUtsTicketProof") { key: String, nonce: String? -> HomeWidgetUts.ticketProof(HomeWidgetUts.target(key), nonce) }
    AsyncFunction("deleteUtsWidgetKey") { key: String -> HomeWidgetStore.retireUtsKey(context, key) }
    AsyncFunction("prepareUtsWidgetGrant") { key: String, scope: String, epoch: Long ->
      synchronized(operationLock) {
        if (destroyed || epoch <= operationEpoch) "superseded" else HomeWidgetStore.prepareUtsGrant(context, key, scope)
      }
    }
    AsyncFunction("configure") { payload: String ->
      val json = JSONObject(payload)
      withEpoch(json.getLong("operationEpoch")) { HomeWidgetStore.configure(context, json) }
    }
    AsyncFunction("clear") { epoch: Long -> withEpoch(epoch) { HomeWidgetStore.clear(context) } }
    AsyncFunction("setFixtureMode") { enabled: Boolean -> HomeWidgetStore.fixture(context, enabled) }
    AsyncFunction("disableBackground") { HomeWidgetStore.disableBackground(context) }
    AsyncFunction("clearUtsRefusal") { key: String, scope: String -> HomeWidgetStore.clearUtsRefusal(context, key, scope) }
    AsyncFunction("getData") { HomeWidgetStore.data(context)?.let { jsonMap(it) } }
    AsyncFunction("widgetsChanged") { HomeWidgetStore.schedule(context, replace = true) }
    AsyncFunction("isCurrent") { scope: String, epoch: Long, generation: String -> HomeWidgetStore.current(context, scope, epoch, generation) }
    OnDestroy {
      synchronized(operationLock) {
        destroyed = true
        operationEpoch += 1
      }
    }
  }
}
