package com.kilocode.homewidgetrefresh

import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class OpenedWidgetPayload(val plaintext: String, val migratedFromLegacy: Boolean)

/**
 * AES-256-GCM envelope for Android Home widget credentials with transparent migration from legacy
 * v1 (default 128-bit AndroidKeyStore) ciphertexts.
 */
internal object HomeWidgetEnvelope {
  const val AES_KEY_SIZE_BITS = 256
  const val GCM_TAG_BITS = 128
  const val GCM_IV_BYTES = 12
  const val V2_PREFIX = "v2:"

  fun seal(plaintext: String, keyV2: SecretKey, encodeBase64: (ByteArray) -> String): String {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, keyV2)
    val encrypted = cipher.iv + cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
    return V2_PREFIX + encodeBase64(encrypted)
  }

  private fun decrypt(payload: String, secretKey: SecretKey, decodeBase64: (String) -> ByteArray): String {
    val bytes = decodeBase64(payload)
    require(bytes.size > GCM_IV_BYTES) { "Encrypted widget payload truncated" }
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, bytes.copyOfRange(0, GCM_IV_BYTES)))
    return String(cipher.doFinal(bytes, GCM_IV_BYTES, bytes.size - GCM_IV_BYTES), Charsets.UTF_8)
  }

  fun open(
    stored: String,
    keyV2: () -> SecretKey,
    keyV1: () -> SecretKey?,
    decodeBase64: (String) -> ByteArray,
  ): OpenedWidgetPayload? {
    if (stored.startsWith(V2_PREFIX)) {
      return OpenedWidgetPayload(
        plaintext = decrypt(stored.removePrefix(V2_PREFIX), keyV2(), decodeBase64),
        migratedFromLegacy = false,
      )
    }
    val legacy = keyV1() ?: return null
    return OpenedWidgetPayload(
      plaintext = decrypt(stored, legacy, decodeBase64),
      migratedFromLegacy = true,
    )
  }
}
