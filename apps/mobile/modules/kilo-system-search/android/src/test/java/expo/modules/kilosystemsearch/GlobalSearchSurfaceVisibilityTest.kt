package expo.modules.kilosystemsearch

import android.content.pm.ApplicationInfo
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.security.MessageDigest

class GlobalSearchSurfaceVisibilityTest {

  private val fakeCert = "fake-google-search-cert".toByteArray()

  @Test
  fun `rejects user-installed app claiming Google search package name`() {
    assertNull(globalSearchSurfaceCertificate(applicationFlags = 0, signerBytes = fakeCert))
    assertNull(
      globalSearchSurfaceCertificate(
        applicationFlags = ApplicationInfo.FLAG_UPDATED_SYSTEM_APP,
        signerBytes = fakeCert,
      )
    )
    assertNull(globalSearchSurfaceCertificate(applicationFlags = null, signerBytes = fakeCert))
  }

  @Test
  fun `accepts preinstalled and updated system search surface and returns SHA-256 digest`() {
    val expected = MessageDigest.getInstance("SHA-256").digest(fakeCert)

    assertArrayEquals(
      expected,
      globalSearchSurfaceCertificate(
        applicationFlags = ApplicationInfo.FLAG_SYSTEM,
        signerBytes = fakeCert,
      )
    )
    assertArrayEquals(
      expected,
      globalSearchSurfaceCertificate(
        applicationFlags = ApplicationInfo.FLAG_SYSTEM or ApplicationInfo.FLAG_UPDATED_SYSTEM_APP,
        signerBytes = fakeCert,
      )
    )
  }

  @Test
  fun `returns null when system app has no signing certificate`() {
    assertNull(
      globalSearchSurfaceCertificate(
        applicationFlags = ApplicationInfo.FLAG_SYSTEM,
        signerBytes = null,
      )
    )
  }
}
