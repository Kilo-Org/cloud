package com.kilocode.homewidgetrefresh

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

internal object HomeWidgetUts {
  private const val SCOPE = "kilo-api:home-widget.use"
  const val RENEWAL_MARGIN = 30_000L
  private const val REPLACEMENT_MARGIN = 7 * 86_400_000L
  private val aliasPattern = Regex("native:(production|development):[a-f0-9-]{36}")
  private val retiredStagingAliasPattern = Regex("native:staging:[a-f0-9-]{36}")
  private const val BASE64 = Base64.NO_PADDING or Base64.NO_WRAP or Base64.URL_SAFE
  class Refused : Exception()
  class Expired : Exception()

  /**
   * RFC 9449 section 8: the latest `DPoP-Nonce` each issuer's token endpoint
   * answered with, so the next refresh proves with it without a refusal round trip.
   */
  private val serverNonces = ConcurrentHashMap<String, String>()

  private class Reply(val status: Int, val body: JSONObject, val nonce: String?)

  data class Target(val key: String, val environment: String, val issuer: String, val web: String)

  fun target(key: String): Target {
    val environment = requireNotNull(aliasPattern.matchEntire(key)).groupValues[1]
    return when (environment) {
      "production" -> Target(key, environment, "https://uts.kiloapps.io", "https://app.kilo.ai")
      else -> Target(key, environment, "http://localhost:8800", "http://localhost:3000")
    }
  }

  private fun keyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
  fun hasKey(key: String) = keyStore().containsAlias(target(key).key)
  /**
   * Whether this device can create the widget's device-bound key. The probe is
   * the real keystore key creation, so a device without it reports unsupported
   * instead of failing a sign-in later.
   */
  fun supportsKeyCreation(environment: String): Boolean {
    return try {
      val created = createKey(environment)
      created["key"]?.let { deleteKey(it) }
      created.containsKey("key")
    } catch (_: Exception) {
      false
    }
  }

  fun isRetiredStagingKey(key: String?): Boolean = key != null && retiredStagingAliasPattern.matches(key)

  fun deleteKey(key: String) {
    val alias = if (retiredStagingAliasPattern.matches(key)) key else target(key).key
    keyStore().deleteEntry(alias)
  }
  private fun encoded(bytes: ByteArray): String = Base64.encodeToString(bytes, BASE64)

  private fun jwk(key: ECPublicKey): JSONObject {
    val isP384 = key.params.order.bitLength() > 256
    val coordBytes = if (isP384) 48 else 32
    val crv = if (isP384) "P-384" else "P-256"
    val x = key.w.affineX.toByteArray()
    val y = key.w.affineY.toByteArray()
    return JSONObject()
      .put("crv", crv).put("kty", "EC")
      .put("x", encoded(unsignedFixed(x, coordBytes))).put("y", encoded(unsignedFixed(y, coordBytes)))
  }

  private fun unsignedFixed(bytes: ByteArray, length: Int): ByteArray {
    require(bytes.size <= length || (bytes.size == length + 1 && bytes[0] == 0.toByte()))
    val size = minOf(bytes.size, length)
    return ByteArray(length).also { bytes.copyInto(it, length - size, bytes.size - size) }
  }

  private fun generateAndroidEcKey(alias: String, curve: String, digest: String) =
    KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
      initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
        .setAlgorithmParameterSpec(ECGenParameterSpec(curve))
        .setDigests(digest)
        .build())
      generateKeyPair()
    }

  fun createKey(environment: String): Map<String, String> {
    val target = target("native:$environment:${UUID.randomUUID()}")
    val pair = try {
      generateAndroidEcKey(target.key, "secp384r1", KeyProperties.DIGEST_SHA384)
    } catch (_: Exception) {
      // Fall back to P-256 on legacy Android Keystore implementations that reject secp384r1
      // so previously supported devices never lose home-widget capability.
      generateAndroidEcKey(target.key, "secp256r1", KeyProperties.DIGEST_SHA256)
    }
    try {
      val point = jwk(pair.public as ECPublicKey)
      // RFC 7638 mandates a compact, lexicographically ordered JSON object.
      val canonical = "{\"crv\":\"${point.getString("crv")}\",\"kty\":\"EC\",\"x\":\"${point.getString("x")}\",\"y\":\"${point.getString("y")}\"}"
      val digest = MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray(Charsets.UTF_8))
      return mapOf("key" to target.key, "thumbprint" to encoded(digest))
    } catch (error: Exception) {
      deleteKey(target.key)
      throw error
    }
  }

  fun tokenProof(target: Target, nonce: String? = null): String = proof(target, "/token", nonce)

  /** The app's one-time ticket request (`POST /tickets`) with the same device-bound key. */
  fun ticketProof(target: Target, nonce: String? = null): String = proof(target, "/tickets", nonce)

  private fun proof(target: Target, path: String, nonce: String?): String {
    val store = keyStore()
    val key = store.getKey(target.key, null) as PrivateKey
    val public = store.getCertificate(target.key).publicKey as ECPublicKey
    val isP384 = public.params.order.bitLength() > 256
    val alg = if (isP384) "ES384" else "ES256"
    val sigAlg = if (isP384) "SHA384withECDSA" else "SHA256withECDSA"
    val coordBytes = if (isP384) 48 else 32
    val header = JSONObject().put("typ", "dpop+jwt").put("alg", alg).put("jwk", jwk(public))
    val claims = JSONObject(HomeWidgetUtsPolicy.proofClaims(
      htu = target.issuer + path,
      iat = System.currentTimeMillis() / 1000,
      jti = UUID.randomUUID().toString(),
      nonce = nonce,
    ))
    val message = encoded(header.toString().toByteArray(Charsets.UTF_8)) + "." + encoded(claims.toString().toByteArray(Charsets.UTF_8))
    val der = Signature.getInstance(sigAlg).run {
      initSign(key)
      update(message.toByteArray(Charsets.US_ASCII))
      sign()
    }
    require(der.size >= 8 && der[0] == 0x30.toByte() && (der[1].toInt() and 0xff) == der.size - 2 && der[2] == 2.toByte())
    val rLen = der[3].toInt() and 0xff
    val rEnd = 4 + rLen
    require(rEnd in 5..der.size - 3 && der[rEnd] == 2.toByte() && rEnd + 2 + (der[rEnd + 1].toInt() and 0xff) == der.size)
    val signature = unsignedFixed(der.copyOfRange(4, rEnd), coordBytes) + unsignedFixed(der.copyOfRange(rEnd + 2, der.size), coordBytes)
    return message + "." + encoded(signature)
  }

  private fun post(target: Target, path: String, fields: Map<String, String>, proof: String? = null): HttpURLConnection {
    val connection = URL(target.issuer + path).openConnection() as HttpURLConnection
    connection.requestMethod = "POST"
    connection.instanceFollowRedirects = false
    connection.connectTimeout = if (path == "/revoke") 3_000 else 15_000
    connection.readTimeout = connection.connectTimeout
    connection.doOutput = true
    connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
    if (proof != null) connection.setRequestProperty("DPoP", proof)
    val form = (fields + ("client_id" to "kilo-mobile")).entries.joinToString("&") { (name, value) ->
      "$name=${URLEncoder.encode(value, "UTF-8")}"
    }
    try {
      connection.outputStream.use { it.write(form.toByteArray(Charsets.UTF_8)) }
    } catch (error: Exception) {
      connection.disconnect()
      throw error
    }
    return connection
  }

  fun revoke(grant: JSONObject): Boolean {
    val key = grant.getString("key")
    // Retired staging keys cannot dial the removed issuer; discard them locally without retrying.
    if (retiredStagingAliasPattern.matches(key)) return true
    val connection = post(target(key), "/revoke", mapOf(
      "token_type_hint" to "refresh_token", "token" to grant.getString("refreshToken"),
    ))
    return try { connection.responseCode == 200 } finally { connection.disconnect() }
  }

  fun grantState(grant: JSONObject): String = HomeWidgetUtsPolicy.status(
    refreshExpiresAt = if (grant.has("refreshExpiresAt")) grant.getLong("refreshExpiresAt") else null,
    refreshLimited = grant.optBoolean("refreshLimited"),
    now = System.currentTimeMillis(),
    replacementMargin = REPLACEMENT_MARGIN,
  )

  /**
   * One token request with a proof of its own. A `DPoP-Nonce` the response names
   * becomes the issuer's latest, whatever the status.
   */
  private fun send(target: Target, fields: Map<String, String>, nonce: String?): Reply {
    val connection = post(target, "/token", fields, tokenProof(target, nonce))
    try {
      val status = connection.responseCode
      val fresh = HomeWidgetUtsPolicy.dpopNonce(connection.getHeaderField("DPoP-Nonce"))
      if (fresh != null) serverNonces[target.issuer] = fresh
      val stream = if (status == 200) connection.inputStream else connection.errorStream
      val bytes = requireNotNull(stream).use { input ->
        val buffer = ByteArray(32_769)
        var offset = 0
        while (offset < buffer.size) {
          val count = input.read(buffer, offset, buffer.size - offset)
          if (count < 0) break
          offset += count
        }
        buffer.copyOf(offset)
      }
      check(bytes.size <= 32_768)
      return Reply(status, JSONObject(String(bytes, Charsets.UTF_8)), fresh)
    } finally { connection.disconnect() }
  }

  fun renew(grant: JSONObject, config: JSONObject): JSONObject {
    // Local expiry means the app must exchange a replacement, not that the
    // session was refused. The caller keeps the cached snapshot for it.
    if (grant.optLong("refreshExpiresAt", 0) <= System.currentTimeMillis()) throw Expired()
    val target = target(grant.getString("key"))
    val fields = mapOf(
      "grant_type" to "refresh_token", "refresh_token" to grant.getString("refreshToken"),
      "scope" to SCOPE, "resource" to "urn:kilo:service:kilo-api",
    )
    var reply = send(target, fields, serverNonces[target.issuer])
    var retried = false
    // A `use_dpop_nonce` refusal is answered once, with a fresh proof naming its nonce.
    while (true) {
      val nonce = HomeWidgetUtsPolicy.nonceRetry(reply.status, reply.body.optString("error"), reply.nonce, retried) ?: break
      retried = true
      reply = send(target, fields, nonce)
    }
    if (reply.status == 400 && reply.body.optString("error") in setOf("invalid_grant", "invalid_scope")) {
      // A local deadline already passed is ordinary expiry; otherwise the issuer revoked it.
      if (grant.optLong("refreshExpiresAt", 0) <= System.currentTimeMillis()) throw Expired()
      throw Refused()
    }
    check(reply.status == 200)
    val body = reply.body
    val token = body.getString("access_token")
    val issued = body.getJSONArray("issued_tokens")
    check(!body.has("refresh_token") && !body.has("refresh_token_expires_in") && issued.length() == 1)
    val item = issued.getJSONObject(0)
    val ttl = body.getLong("expires_in")
    check(ttl in 1..600 && body.getString("scope") == SCOPE && body.getString("token_type") == "Bearer" &&
      item.getString("access_token") == token && item.getString("scope") == SCOPE &&
      item.getString("token_type") == "Bearer" && item.getString("audience") == "kilo-api")
    val parts = token.split('.')
    check(parts.size == 3)
    val claims = JSONObject(String(Base64.decode(parts[1], BASE64), Charsets.UTF_8))
    val now = System.currentTimeMillis()
    val exp = claims.getLong("exp") * 1000
    val grantExp = claims.getLong("grant_exp") * 1000
    val grantRev = claims.getLong("grant_rev")
    check(exp > now && grantExp > now && grantRev > 0 && claims.getString("iss") == target.issuer && claims.getString("env") == target.environment &&
      claims.getString("aud") == "kilo-api" && claims.getString("scope") == SCOPE &&
      claims.getString("client_id") == "kilo-mobile" && claims.getString("sid") == grant.getString("grantId") &&
      claims.getString("sub") == grant.getString("userId") &&
      (if (claims.isNull("org")) null else claims.getString("org")) == (if (config.isNull("organizationId")) null else config.getString("organizationId")) &&
      !claims.has("act") && !claims.has("req") && !claims.has("bot_user"))
    val refreshExpiresAt = minOf(grant.optLong("refreshExpiresAt", grantExp), grantExp)
    return JSONObject(grant.toString()).put("token", token).put("accessExpiresAt", minOf(exp, now + ttl * 1000))
      .put("refreshExpiresAt", refreshExpiresAt)
      .put("refreshLimited", HomeWidgetUtsPolicy.refreshLimited(refreshExpiresAt, now, REPLACEMENT_MARGIN))
  }
}
