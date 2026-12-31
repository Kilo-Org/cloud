package com.kilocode.homewidgetrefresh

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.work.*
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

internal object HomeWidgetStore {
  private const val LEGACY_ALIAS_V1 = "kilo-home-widget-context"
  private const val ALIAS_V2 = "kilo-home-widget-context-v2"
  private const val WORK = "kilo-home-widget-refresh"
  private const val REVOCATIONS = "kilo-home-widget-revocations"
  private const val REVOCATION_CONCURRENCY = 4
  private const val DEFAULT_REFRESH_MS = 1_800_000L
  private const val MIN_REFRESH_DELAY_MS = 900_000L
  private const val REPLACEMENT_TTL_MS = 5 * 60 * 1000L
  private const val CONFIG_CACHE_TTL_MS = 30_000L
  private const val WIDGET_PRESENCE_CACHE_TTL_MS = 5_000L
  /** Mutable snapshot, timing, and iOS-only presentation fields live only in the refresh response or dedicated preferences, never in the protected config. */
  private val MUTABLE_CONFIG_KEYS = setOf("data", "refreshAt", "refreshDelay", "home", "presentationTimeline", "redrawTimeline")
  private data class CachedConfigEntry(
    val packageName: String,
    val ciphertext: String,
    val cachedAtMs: Long,
    val sanitizedJson: String,
    val scopeKey: String?,
    val accountEpoch: Long?,
  )
  private data class CachedFenceEntry(
    val packageName: String,
    val fence: String,
    val cachedAtMs: Long,
    val scopeKey: String?,
    val accountEpoch: Long?,
  )
  private data class CachedWidgetPresenceEntry(
    val packageName: String,
    val cachedAtMs: Long,
    val hasWidgets: Boolean,
  )
  private var cachedConfig: CachedConfigEntry? = null
  private var cachedFence: CachedFenceEntry? = null
  private var cachedWidgetPresence: CachedWidgetPresenceEntry? = null
  private fun prefs(context: Context) = context.getSharedPreferences("home-widget-refresh", Context.MODE_PRIVATE)
  /** The one cadence clamp: a refresh instant becomes a delay of at least the minimum. */
  private fun delayFrom(refreshAt: Long, now: Long): Long = (refreshAt - now).coerceAtLeast(MIN_REFRESH_DELAY_MS)
  /** Every write that supersedes the stored payload rotates the fence `current` checks. */
  private fun SharedPreferences.Editor.rotateGeneration(): SharedPreferences.Editor = putString("generation", UUID.randomUUID().toString())
  /** A missing key and a JSON null are both "no value"; `optString` would return the literal "null". */
  private fun JSONObject.text(key: String): String? = if (isNull(key)) null else optString(key, null)
  private fun JSONObject.number(key: String): Long? = if (isNull(key)) null else getLong(key)
  private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
  private fun existingKey(alias: String): SecretKey? = keyStore().getKey(alias, null) as? SecretKey
  private fun keyV2(): SecretKey {
    existingKey(ALIAS_V2)?.let { return it }
    return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
      init(KeyGenParameterSpec.Builder(ALIAS_V2, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setKeySize(HomeWidgetEnvelope.AES_KEY_SIZE_BITS)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
    }.generateKey()
  }
  private fun readProtected(context: Context, name: String): JSONObject? {
    val store = prefs(context)
    val encrypted = store.getString(name, null) ?: return null
    val opened = HomeWidgetEnvelope.open(
      stored = encrypted,
      keyV2 = ::keyV2,
      keyV1 = { existingKey(LEGACY_ALIAS_V1) },
      decodeBase64 = { Base64.decode(it, Base64.NO_WRAP) },
    ) ?: return null
    val parsed = JSONObject(opened.plaintext)
    val value = if (name == "protectedContext") sanitizedConfig(parsed) else parsed
    if (opened.migratedFromLegacy && store.edit().putString(name, protect(value)).commit()) {
      if (name == "protectedContext") invalidateConfigCache()
      val hasOtherLegacy = listOf("protectedContext", "protectedRevocations").any { keyName ->
        keyName != name && store.getString(keyName, null)?.startsWith(HomeWidgetEnvelope.V2_PREFIX) == false
      }
      if (!hasOtherLegacy) {
        runCatching { keyStore().deleteEntry(LEGACY_ALIAS_V1) }
      }
    }
    return value
  }
  private fun protect(value: JSONObject): String =
    HomeWidgetEnvelope.seal(value.toString(), keyV2()) { Base64.encodeToString(it, Base64.NO_WRAP) }
  private fun sanitizedConfig(config: JSONObject): JSONObject {
    val sanitized = JSONObject()
    for (key in config.keys()) {
      if (key !in MUTABLE_CONFIG_KEYS) sanitized.put(key, config.get(key))
    }
    return sanitized
  }
  private fun protectConfig(config: JSONObject): String = protect(sanitizedConfig(config))

  @Synchronized private fun invalidateConfigCache() {
    cachedConfig = null
    cachedFence = null
  }
  @Synchronized private fun invalidateWidgetPresence() {
    cachedWidgetPresence = null
  }
  @Synchronized private fun cachedConfigEntry(context: Context): CachedConfigEntry? {
    val store = prefs(context)
    val ciphertext = store.getString("protectedContext", null)
    if (ciphertext == null) {
      cachedConfig = null
      return null
    }
    val now = SystemClock.elapsedRealtime()
    cachedConfig?.let { existing ->
      if (existing.packageName == context.packageName && existing.ciphertext == ciphertext &&
        now - existing.cachedAtMs in 0L until CONFIG_CACHE_TTL_MS) return existing
    }
    val value = try { readProtected(context, "protectedContext") } catch (_: Exception) { null }
    if (value == null) {
      cachedConfig = null
      return null
    }
    val committed = store.getString("protectedContext", null) ?: ciphertext
    val entry = CachedConfigEntry(
      packageName = context.packageName,
      ciphertext = committed,
      cachedAtMs = SystemClock.elapsedRealtime(),
      sanitizedJson = value.toString(),
      scopeKey = value.text("scopeKey"),
      accountEpoch = runCatching { value.number("accountEpoch") }.getOrNull(),
    )
    cachedConfig = entry
    return entry
  }
  @Synchronized private fun cachedFenceEntry(context: Context): CachedFenceEntry? {
    val fence = prefs(context).getString("terminalFence", null)
    if (fence == null) {
      cachedFence = null
      return null
    }
    val now = SystemClock.elapsedRealtime()
    cachedFence?.let { existing ->
      if (existing.packageName == context.packageName && existing.fence == fence &&
        now - existing.cachedAtMs in 0L until CONFIG_CACHE_TTL_MS) return existing
    }
    val parsed = try { JSONObject(fence) } catch (_: Exception) { null }
    if (parsed == null) {
      cachedFence = null
      return null
    }
    val entry = CachedFenceEntry(
      packageName = context.packageName,
      fence = fence,
      cachedAtMs = SystemClock.elapsedRealtime(),
      scopeKey = parsed.text("scopeKey"),
      accountEpoch = runCatching { parsed.number("accountEpoch") }.getOrNull(),
    )
    cachedFence = entry
    return entry
  }
  @Synchronized fun config(context: Context): JSONObject? =
    try { cachedConfigEntry(context)?.let { JSONObject(it.sanitizedJson) } } catch (_: Exception) { null }

  private fun queueRevocation(context: Context, edit: SharedPreferences.Editor, grant: JSONObject?) {
    val token = grant?.text("refreshToken") ?: return
    val queue = readProtected(context, "protectedRevocations") ?: JSONObject()
    queue.put(grant.getString("grantId"), JSONObject().put("key", grant.getString("key")).put("refreshToken", token))
    edit.putString("protectedRevocations", protect(queue))
  }

  private fun scheduleRevocations(context: Context) {
    if (!prefs(context).contains("protectedRevocations")) return
    val work = OneTimeWorkRequest.Builder(HomeWidgetRevocationWorker::class.java)
      .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()).build()
    WorkManager.getInstance(context).enqueueUniqueWork(REVOCATIONS, ExistingWorkPolicy.KEEP, work)
  }

  fun revokeRetired(context: Context): Boolean {
    val queue = synchronized(this) { readProtected(context, "protectedRevocations") } ?: return true
    // Workers only see these snapshot pairs, never the shared queue object.
    val grants = queue.keys().asSequence().map { id -> id to queue.getJSONObject(id) }.toList()
    if (grants.isEmpty()) return true
    val pool = Executors.newFixedThreadPool(minOf(grants.size, REVOCATION_CONCURRENCY))
    val revokedIds = try {
      val tasks: List<Callable<String?>> = grants.map { (id, grant) ->
        Callable {
          if (runCatching { HomeWidgetUts.revoke(grant) }.getOrDefault(false)) id else null
        }
      }
      pool.invokeAll(tasks).mapNotNull { it.get() }
    } finally {
      pool.shutdown()
    }
    if (revokedIds.isEmpty()) return false
    val revoked = revokedIds.toSet()
    return synchronized(this) {
      // Re-read under the lock so entries enqueued during the drain survive.
      val remaining = readProtected(context, "protectedRevocations")
      if (remaining != null) {
        for (id in revoked) remaining.remove(id)
        val edit = prefs(context).edit()
        if (remaining.length() == 0) edit.remove("protectedRevocations")
        else edit.putString("protectedRevocations", protect(remaining))
        check(edit.commit())
      }
      revokedIds.size == grants.size && (remaining == null || remaining.length() == 0)
    }
  }

  @Synchronized fun prepareUtsGrant(context: Context, key: String, scope: String): String {
    check(HomeWidgetUts.hasKey(key))
    var previous = readProtected(context, "protectedContext")
    var grant = previous?.optJSONObject("uts")
    if (previous != null && grant == null) {
      // A stored legacy bearer is never sent again: detach it without unregistering.
      clear(context, unregister = false)
      previous = null
      grant = null
    }
    if (previous != null && (grant?.text("key") != key || previous.text("scopeKey") != scope)) clear(context)
    val refused = prefs(context).getString("refusedUts", null)?.let { JSONObject(it) }
    val stored =
      if (grant?.text("key") == key && previous?.text("scopeKey") == scope) HomeWidgetUts.grantState(grant) else null
    val storedGrantId = if (stored != null) grant?.text("grantId") else null
    val result = HomeWidgetUtsPolicy.prepare(
      refused?.text("key"), refused?.text("scopeKey"), refused?.text("grantId"), key, scope, storedGrantId, stored,
    )
    if (result == "exchange") {
      prefs(context).edit().putString(
        "pendingReplacement",
        JSONObject().put("key", key).put("scopeKey", scope).put("at", System.currentTimeMillis()).toString(),
      ).commit()
    }
    return result
  }

  @Synchronized fun retireUtsKey(context: Context, key: String) {
    if (readProtected(context, "protectedContext")?.optJSONObject("uts")?.text("key") == key) clear(context)
    HomeWidgetUts.deleteKey(key)
  }
  @Synchronized fun configure(context: Context, config: JSONObject) {
    val previous = HomeWidgetStore.config(context)
    val oldGrant = previous?.optJSONObject("uts")
    val requestedGrant = config.optJSONObject("uts")
    // The widget's only credential is a UTS child. A payload mixing a legacy bearer is refused.
    if (requestedGrant == null || config.has("token")) throw HomeWidgetUts.Refused()
    val key = requestedGrant.getString("key")
    check(HomeWidgetUts.hasKey(key) && config.getString("endpoint") == HomeWidgetUts.target(key).web + "/api/mobile/widgets")
    // A refusal that landed while the exchange was in flight wins, unless it
    // names the predecessor the issuer replaced with the grant being
    // configured.
    val refused = prefs(context).getString("refusedUts", null)?.let { JSONObject(it) }
    val configuredGrantId = requestedGrant.text("grantId") ?: oldGrant?.text("grantId")
    if (HomeWidgetUtsPolicy.refused(
        refused?.text("key"), refused?.text("scopeKey"), refused?.text("grantId"),
        key, config.text("scopeKey"), configuredGrantId,
      )) {
      throw HomeWidgetUts.Refused()
    }
    if (!requestedGrant.has("refreshToken")) {
      check(oldGrant != null && oldGrant.text("key") == key && previous?.text("scopeKey") == config.text("scopeKey"))
      config.put("uts", oldGrant)
    }
    val refreshAt = config.number("refreshAt") ?: (System.currentTimeMillis() + DEFAULT_REFRESH_MS)
    val edit = prefs(context).edit()
    if (oldGrant?.text("grantId") != config.optJSONObject("uts")?.text("grantId")) queueRevocation(context, edit, oldGrant)
    check(edit.putString("protectedContext", protectConfig(config))
      .rotateGeneration().putString("data", config.getJSONObject("data").toString())
      .remove("terminalFence").remove("refusedUts").remove("pendingReplacement").putLong("refreshAt", refreshAt)
      .putLong("refreshDelay", delayFrom(refreshAt, System.currentTimeMillis())).commit())
    invalidateConfigCache()
    scheduleRevocations(context)
    schedule(context, replace = true)
  }
  @Synchronized fun clear(context: Context, cancel: Boolean = true, refused: JSONObject? = null, unregister: Boolean = true) {
    val stored = config(context)?.optJSONObject("uts")
    // Detach the credential, fence publication and queue its revocation in one commit: process
    // death can never keep the deletion without the revocation obligation.
    val edit = prefs(context).edit().remove("protectedContext").remove("data").remove("terminalFence")
      .remove("refreshAt").remove("refreshDelay").remove("pendingReplacement").rotateGeneration()
    if (refused != null) edit.putString("refusedUts", refused.toString())
    if (unregister) queueRevocation(context, edit, stored)
    check(edit.commit())
    invalidateConfigCache()
    if (cancel) WorkManager.getInstance(context).cancelUniqueWork(WORK)
    if (unregister) scheduleRevocations(context)
  }
  @Synchronized fun disableBackground(context: Context) {
    // Drop the credential and fence publication, keeping the frame the app last wrote.
    check(prefs(context).edit().remove("protectedContext").remove("refreshAt").remove("refreshDelay")
      .remove("terminalFence").remove("pendingReplacement").rotateGeneration().commit())
    invalidateConfigCache()
    WorkManager.getInstance(context).cancelUniqueWork(WORK)
  }

  @Synchronized fun clearUtsRefusal(context: Context, key: String, scope: String) {
    val refused = prefs(context).getString("refusedUts", null)?.let { JSONObject(it) } ?: return
    if (refused.text("key") == key && refused.text("scopeKey") == scope) {
      prefs(context).edit().remove("refusedUts").commit()
    }
  }

  @Synchronized fun fixture(context: Context, enabled: Boolean) {
    prefs(context).edit().putBoolean("fixture", enabled).rotateGeneration().commit()
    if (enabled) WorkManager.getInstance(context).cancelUniqueWork(WORK) else schedule(context, replace = true)
  }
  @Synchronized fun hasWidgets(context: Context): Boolean {
    val now = SystemClock.elapsedRealtime()
    cachedWidgetPresence?.let { existing ->
      if (existing.packageName == context.packageName &&
        now - existing.cachedAtMs in 0L until WIDGET_PRESENCE_CACHE_TTL_MS) return existing.hasWidgets
    }
    val hasWidgets = AppWidgetManager.getInstance(context)
      .getAppWidgetIds(ComponentName(context.packageName, "${context.packageName}.widget.${BuildConfig.ANDROID_WIDGET_NAME}")).isNotEmpty()
    cachedWidgetPresence = CachedWidgetPresenceEntry(context.packageName, SystemClock.elapsedRealtime(), hasWidgets)
    return hasWidgets
  }
  /** The two reasons a scheduled refresh stands down: no placed widget, or fixture mode holding it. */
  private fun suspended(context: Context): Boolean =
    !hasWidgets(context) || prefs(context).getBoolean("fixture", false)
  /** Neither the cached access token nor the refresh token is usable, so only a foreground configure can restart it. */
  private fun exhausted(config: JSONObject): Boolean {
    val grant = config.optJSONObject("uts") ?: return false
    return !HomeWidgetUtsPolicy.canRefresh(
      accessExpiresAt = grant.optLong("accessExpiresAt", 0),
      refreshExpiresAt = grant.optLong("refreshExpiresAt", 0),
      now = System.currentTimeMillis(),
      renewalMargin = HomeWidgetUts.RENEWAL_MARGIN,
    )
  }
  @Synchronized fun generation(context: Context) = prefs(context).getString("generation", "")!!
  @Synchronized fun current(context: Context, scope: String, epoch: Long, generation: String): Boolean {
    if (suspended(context) || generation(context) != generation) return false
    val entry = cachedConfigEntry(context)
    if (entry != null) return entry.scopeKey == scope && entry.accountEpoch == epoch
    val fence = cachedFenceEntry(context) ?: return false
    return fence.scopeKey == scope && fence.accountEpoch == epoch
  }
  @Synchronized fun widgetsChanged(context: Context) {
    invalidateWidgetPresence()
    schedule(context, replace = true)
  }
  @Synchronized fun data(context: Context): JSONObject? = prefs(context).getString("data", null)?.let { JSONObject(it) }
  @Synchronized fun schedule(context: Context, replace: Boolean = false) {
    val current = config(context)
    val utsGrant = current?.optJSONObject("uts")
    val utsKey = utsGrant?.text("key")
    if (current != null && (utsGrant == null || HomeWidgetUts.isRetiredStagingKey(utsKey))) {
      // A pre-UTS or retired staging config carries no child grant this build can renew:
      // delete any retired staging device key and disable background refresh, keeping the
      // rendered frame so it stops waking forever without contacting staging.
      if (utsKey != null && HomeWidgetUts.isRetiredStagingKey(utsKey)) {
        runCatching { HomeWidgetUts.deleteKey(utsKey) }
      }
      disableBackground(context)
      return
    }
    if (current == null || suspended(context) || exhausted(current)) {
      WorkManager.getInstance(context).cancelUniqueWork(WORK)
      return
    }
    val now = System.currentTimeMillis()
    val wake = prefs(context).getLong("refreshAt", now + DEFAULT_REFRESH_MS)
    val requestedAt = if (wake > now) wake else now + prefs(context).getLong("refreshDelay", DEFAULT_REFRESH_MS)
    val delay = delayFrom(requestedAt, now)
    val request = OneTimeWorkRequest.Builder(HomeWidgetRefreshWorker::class.java)
      .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
      .setInitialDelay(delay, TimeUnit.MILLISECONDS).build()
    WorkManager.getInstance(context).enqueueUniqueWork(WORK,
      if (replace) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE, request)
  }
  @Synchronized private fun terminal(context: Context, config: JSONObject, scope: String, accountEpoch: Long, generation: String): JSONObject? {
    if (!current(context, scope, accountEpoch, generation)) return null
    val key = config.optJSONObject("uts")?.text("key")
    val pending = prefs(context).getString("pendingReplacement", null)?.let { JSONObject(it) }
    if (key != null && HomeWidgetUtsPolicy.replacementPending(
        pending?.text("key"), pending?.text("scopeKey"), key, scope, pending?.optLong("at", 0),
        System.currentTimeMillis(), REPLACEMENT_TTL_MS,
      )) {
      // The app started an exchange whose response may still be lost: keep the
      // snapshot and latch nothing, so the next sync can replace it.
      return null
    }
    val refused = config.optJSONObject("uts")?.let {
      JSONObject().put("key", it.getString("key")).put("scopeKey", scope).put("grantId", it.text("grantId"))
    }
    clear(context, cancel = false, refused = refused)
    val fence = JSONObject().put("scopeKey", scope)
      .put("accountEpoch", accountEpoch).put("generation", generation(context))
    check(prefs(context).edit().putString("terminalFence", fence.toString()).commit())
    invalidateConfigCache()
    return fence.put("terminal", "privacy")
  }

  private fun widgetToken(context: Context, config: JSONObject, scope: String, accountEpoch: Long, generation: String): String? {
    // The widget's only credential is a UTS child.
    val grant = config.optJSONObject("uts") ?: return null
    if (config.getString("endpoint") != HomeWidgetUts.target(grant.getString("key")).web + "/api/mobile/widgets") return null
    if (grant.getLong("accessExpiresAt") > System.currentTimeMillis() + HomeWidgetUts.RENEWAL_MARGIN) return grant.getString("token")
    val renewed = HomeWidgetUts.renew(grant, config)
    synchronized(this) {
      if (!current(context, scope, accountEpoch, generation)) return null
      val latest = config(context) ?: return null
      check(prefs(context).edit().putString("protectedContext", protectConfig(latest.put("uts", renewed))).commit())
      invalidateConfigCache()
      return renewed.getString("token")
    }
  }
  fun fetch(context: Context): JSONObject? {
    val config: JSONObject
    val generation: String
    synchronized(this) {
      if (suspended(context)) return null
      config = config(context) ?: return null
      val utsGrant = config.optJSONObject("uts")
      val utsKey = utsGrant?.text("key")
      if (utsGrant == null || HomeWidgetUts.isRetiredStagingKey(utsKey)) {
        if (utsKey != null && HomeWidgetUts.isRetiredStagingKey(utsKey)) {
          runCatching { HomeWidgetUts.deleteKey(utsKey) }
        }
        disableBackground(context)
        return null
      }
      generation = generation(context)
    }
    val endpoint = config.text("endpoint")?.let { URL(it) } ?: return null
    if (endpoint.protocol != "https" && endpoint.host != "localhost" && endpoint.host != "127.0.0.1" && endpoint.host != "10.0.2.2") return null
    val uts = config.optJSONObject("uts") != null
    val scopeKey = config.text("scopeKey") ?: return null
    val accountEpoch = config.number("accountEpoch") ?: return null
    val token = (try { widgetToken(context, config, scopeKey, accountEpoch, generation) }
      catch (_: HomeWidgetUts.Expired) { return null }
      catch (_: HomeWidgetUts.Refused) { return terminal(context, config, scopeKey, accountEpoch, generation) }) ?: return null
    if (!current(context, scopeKey, accountEpoch, generation)) return null
    val connection = endpoint.openConnection() as HttpURLConnection
    connection.connectTimeout = 15_000
    connection.readTimeout = 15_000
    connection.instanceFollowRedirects = false
    connection.setRequestProperty("Authorization", "Bearer $token")
    connection.setRequestProperty("Accept", "application/json")
    connection.setRequestProperty("X-Timezone", java.util.TimeZone.getDefault().id)
    try {
      val status = connection.responseCode
      if (status == 401 || (uts && status == 403)) return terminal(context, config, scopeKey, accountEpoch, generation)
      if (status != 200) return null
      val bytes = connection.inputStream.use { stream ->
        val output = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (output.size() <= 262_144) {
          val count = stream.read(buffer, 0, minOf(buffer.size, 262_145 - output.size()))
          if (count < 0) break
          output.write(buffer, 0, count)
        }
        output.toByteArray()
      }
      if (bytes.size > 262_144) return null
      val response = JSONObject(String(bytes, Charsets.UTF_8))
      val snapshot = response.getJSONObject("snapshot")
      if (snapshot.text("scopeKey") != scopeKey) return null
      // The widget draws `home`; a response without its object is not a complete snapshot.
      if (response.optJSONObject("home") == null) return null
      val data = JSONObject().put("snapshot", snapshot).put("details", response.getJSONObject("details"))
      synchronized(this) {
        if (!current(context, scopeKey, accountEpoch, generation)) return null
        val previousAt = HomeWidgetStore.data(context)?.getJSONObject("snapshot")?.text("updatedAt")
        val nextAt = snapshot.text("updatedAt") ?: return null
        if (previousAt != null && nextAt < previousAt) return null
        prefs(context).edit().putString("data", data.toString()).putLong("refreshAt", response.getLong("refreshAt"))
          .putLong("refreshDelay", delayFrom(response.getLong("refreshAt"), System.currentTimeMillis())).commit()
      }
      return JSONObject().put("response", response).put("scopeKey", scopeKey)
        .put("accountEpoch", accountEpoch).put("generation", generation)
        .put("copy", config.optJSONObject("copy") ?: JSONObject()).put("locale", config.text("locale") ?: "")
    } finally { connection.disconnect() }
  }
}
