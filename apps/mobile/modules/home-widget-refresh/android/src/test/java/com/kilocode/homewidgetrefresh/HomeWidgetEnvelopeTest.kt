package com.kilocode.homewidgetrefresh

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class HomeWidgetEnvelopeTest {
  private val encode: (ByteArray) -> String = { Base64.getEncoder().encodeToString(it) }
  private val decode: (String) -> ByteArray = { Base64.getDecoder().decode(it) }

  private fun generateAesKey(bits: Int): SecretKey =
    KeyGenerator.getInstance("AES").apply { init(bits) }.generateKey()

  @Test
  fun `enforces 256-bit AES key size constant`() {
    assertEquals(256, HomeWidgetEnvelope.AES_KEY_SIZE_BITS)
  }

  @Test
  fun `seals and opens v2 payloads with a 256-bit AES key`() {
    val key256 = generateAesKey(HomeWidgetEnvelope.AES_KEY_SIZE_BITS)
    val payload = """{"grantId":"g-1","refreshToken":"rt-secret"}"""

    val sealed = HomeWidgetEnvelope.seal(payload, key256, encode)
    assertTrue(sealed.startsWith(HomeWidgetEnvelope.V2_PREFIX))

    val opened = HomeWidgetEnvelope.open(sealed, { key256 }, { null }, decode)!!
    assertEquals(payload, opened.plaintext)
    assertFalse(opened.migratedFromLegacy)
  }

  @Test
  fun `transparently decrypts legacy unprefixed 128-bit v1 payloads and marks them for migration`() {
    val legacyKey128 = generateAesKey(128)
    val key256 = generateAesKey(256)
    val payload = """{"uts":{"key":"k-1","refreshToken":"legacy-rt"}}"""

    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, legacyKey128)
    val legacyStored = encode(cipher.iv + cipher.doFinal(payload.toByteArray(Charsets.UTF_8)))
    assertFalse(legacyStored.startsWith(HomeWidgetEnvelope.V2_PREFIX))

    val opened = HomeWidgetEnvelope.open(legacyStored, { key256 }, { legacyKey128 }, decode)!!
    assertEquals(payload, opened.plaintext)
    assertTrue(opened.migratedFromLegacy)

    val resealed = HomeWidgetEnvelope.seal(opened.plaintext, key256, encode)
    assertTrue(resealed.startsWith(HomeWidgetEnvelope.V2_PREFIX))
    val reopened = HomeWidgetEnvelope.open(resealed, { key256 }, { null }, decode)!!
    assertEquals(payload, reopened.plaintext)
    assertFalse(reopened.migratedFromLegacy)
  }

  @Test
  fun `returns null when legacy payload has no v1 key`() {
    val key256 = generateAesKey(256)
    assertNull(HomeWidgetEnvelope.open("not-v2-payload", { key256 }, { null }, decode))
  }
}
