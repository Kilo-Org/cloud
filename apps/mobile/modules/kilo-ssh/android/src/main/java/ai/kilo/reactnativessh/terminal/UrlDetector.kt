package ai.kilo.reactnativessh.terminal

import com.termux.terminal.WcWidth

internal object UrlDetector {

  private val PATTERN = Regex("""https?://[^\s"'<>\[\]{}|\\^`]+""")
  private const val TRAILING_PUNCTUATION = ".,:;)]}!"

  fun find(line: String, column: Int): String? {
    val charIndex = columnToCharIndex(line, column)
    if (charIndex < 0) return null
    return PATTERN.findAll(line)
      .firstOrNull { charIndex in it.range }
      ?.value
      ?.trimEnd(*TRAILING_PUNCTUATION.toCharArray())
      ?.takeIf { it.length > "https://".length }
  }

  internal fun columnToCharIndex(line: String, column: Int): Int {
    if (column < 0) return -1
    var currentColumn = 0
    var index = 0
    while (index < line.length) {
      val codePoint = line.codePointAt(index)
      val charCount = Character.charCount(codePoint)
      val width = WcWidth.width(codePoint)
      if (width > 0) {
        if (column < currentColumn + width) {
          return index
        }
        currentColumn += width
      }
      index += charCount
    }
    return -1
  }
}
