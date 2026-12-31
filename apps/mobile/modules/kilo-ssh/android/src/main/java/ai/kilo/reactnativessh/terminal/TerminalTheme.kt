package ai.kilo.reactnativessh.terminal

import com.termux.terminal.TerminalEmulator
import com.termux.terminal.TextStyle
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record

class TerminalTheme : Record {

  @Field
  var foreground: Int = DEFAULT_FOREGROUND

  @Field
  var background: Int = DEFAULT_BACKGROUND

  @Field
  var cursor: Int = DEFAULT_CURSOR

  @Field
  var selection: Int = DEFAULT_SELECTION

  @Field
  var ansi: List<Int> = DEFAULT_ANSI

  fun applyTo(emulator: TerminalEmulator) {
    val colors = emulator.mColors
    val current = colors.mCurrentColors
    val defaults = colors.mDefaultColors
    current[TextStyle.COLOR_INDEX_FOREGROUND] = foreground
    current[TextStyle.COLOR_INDEX_BACKGROUND] = background
    current[TextStyle.COLOR_INDEX_CURSOR] = cursor
    defaults[TextStyle.COLOR_INDEX_FOREGROUND] = foreground
    defaults[TextStyle.COLOR_INDEX_BACKGROUND] = background
    defaults[TextStyle.COLOR_INDEX_CURSOR] = cursor
    ansi.take(16).forEachIndexed { index, color ->
      current[index] = color
      defaults[index] = color
    }
  }

  companion object {
    const val DEFAULT_FOREGROUND = DefaultTerminalTheme.FOREGROUND
    const val DEFAULT_BACKGROUND = DefaultTerminalTheme.BACKGROUND
    const val DEFAULT_CURSOR = DefaultTerminalTheme.CURSOR
    const val DEFAULT_SELECTION = DefaultTerminalTheme.SELECTION

    val DEFAULT_ANSI = DefaultTerminalTheme.ANSI
  }
}
