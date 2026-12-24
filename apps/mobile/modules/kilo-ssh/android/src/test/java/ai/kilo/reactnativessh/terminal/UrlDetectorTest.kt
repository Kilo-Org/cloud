package ai.kilo.reactnativessh.terminal

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class UrlDetectorTest {

  @Test
  fun findsPlainAsciiUrlAndIgnoresSurroundingCells() {
    val line = "open https://example.com/path. now"
    assertNull(UrlDetector.find(line, 4))
    assertEquals("https://example.com/path", UrlDetector.find(line, 5))
    assertEquals("https://example.com/path", UrlDetector.find(line, 28))
    assertNull(UrlDetector.find(line, 30))
    assertNull(UrlDetector.find(line, -1))
  }

  @Test
  fun mapsWideCjkCellColumnsToUtf16OffsetsSoTapsHitTheRightUrl() {
    // 10 CJK chars = 20 display columns, 10 UTF-16 chars.
    // Space at column 20 (UTF-16 index 10).
    // First URL at columns 21..41 (UTF-16 indices 11..31).
    // Second URL at columns 43..64 (UTF-16 indices 33..54).
    val prefix = "中文中文中文中文中文"
    val line = "$prefix https://first.example https://second.example"

    // Column 11 sits visually inside the CJK prefix, even though UTF-16 index 11 is 'h' of first URL.
    assertNull(UrlDetector.find(line, 11))
    assertNull(UrlDetector.find(line, 20))

    // Tapping inside the visual columns of the first URL must open the first URL, not the second.
    assertEquals("https://first.example", UrlDetector.find(line, 21))
    assertEquals("https://first.example", UrlDetector.find(line, 41))
    assertNull(UrlDetector.find(line, 42))

    // Tapping inside the visual columns of the second URL opens the second URL.
    assertEquals("https://second.example", UrlDetector.find(line, 43))
    assertEquals("https://second.example", UrlDetector.find(line, 64))
    assertNull(UrlDetector.find(line, 65))
  }

  @Test
  fun mapsCombiningMarksToSingleCellColumnBeforeUrl() {
    // 'e' + 4 combining marks = 1 display column, 5 UTF-16 chars.
    // Space at column 1 (UTF-16 index 5).
    // URL starts at column 2 (UTF-16 index 6).
    val line = "e\u0301\u0302\u0303\u0304 https://example.com"

    assertNull(UrlDetector.find(line, 0))
    assertNull(UrlDetector.find(line, 1))
    assertEquals("https://example.com", UrlDetector.find(line, 2))
    assertEquals("https://example.com", UrlDetector.find(line, 20))
    assertNull(UrlDetector.find(line, 21))
  }

  @Test
  fun mapsSupplementaryWideEmojiColumnsCorrectly() {
    // U+1F600 = 2 display columns, 2 UTF-16 chars; space = col 2; URL starts at col 3.
    val line = "\uD83D\uDE00 https://example.com"

    assertNull(UrlDetector.find(line, 0))
    assertNull(UrlDetector.find(line, 1))
    assertNull(UrlDetector.find(line, 2))
    assertEquals("https://example.com", UrlDetector.find(line, 3))
  }
}
