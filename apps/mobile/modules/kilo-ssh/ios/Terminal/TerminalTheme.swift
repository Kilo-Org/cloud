import ExpoModulesCore
import SwiftTerm
import UIKit

struct TerminalThemeRecord: Record, @unchecked Sendable {
  @Field var foreground: Int = DefaultTerminalTheme.foreground
  @Field var background: Int = DefaultTerminalTheme.background
  @Field var cursor: Int = DefaultTerminalTheme.cursor
  @Field var selection: Int = DefaultTerminalTheme.selection
  @Field var ansi: [Int] = DefaultTerminalTheme.ansi
}

struct TerminalTheme {
  let foreground: UIColor
  let background: UIColor
  let cursor: UIColor
  let selection: UIColor
  let ansi: [SwiftTerm.Color]

  static let `default` = TerminalTheme(
    foreground: DefaultTerminalTheme.foreground,
    background: DefaultTerminalTheme.background,
    cursor: DefaultTerminalTheme.cursor,
    selection: DefaultTerminalTheme.selection,
    ansi: DefaultTerminalTheme.ansi
  )

  init(foreground: Int, background: Int, cursor: Int, selection: Int, ansi: [Int]) {
    self.foreground = UIColor(argb: foreground)
    self.background = UIColor(argb: background)
    self.cursor = UIColor(argb: cursor)
    self.selection = UIColor(argb: selection)

    // `installColors` ignores any array that does not hold exactly 16 colours.
    let palette = Array(ansi.prefix(16))
    let padded = palette + DefaultTerminalTheme.ansi.dropFirst(palette.count)
    self.ansi = padded.map { SwiftTerm.Color(argb: $0) }
  }

  init(record: TerminalThemeRecord) {
    self.init(
      foreground: record.foreground,
      background: record.background,
      cursor: record.cursor,
      selection: record.selection,
      ansi: record.ansi
    )
  }

  func apply(to view: TerminalView) {
    view.installColors(ansi)
    view.nativeForegroundColor = foreground
    view.nativeBackgroundColor = background
    view.caretColor = cursor
    view.selectedTextBackgroundColor = selection
    view.backgroundColor = background
  }
}

private extension UIColor {
  convenience init(argb: Int) {
    let value = UInt32(truncatingIfNeeded: argb)
    self.init(
      red: CGFloat((value >> 16) & 0xFF) / 255,
      green: CGFloat((value >> 8) & 0xFF) / 255,
      blue: CGFloat(value & 0xFF) / 255,
      alpha: CGFloat((value >> 24) & 0xFF) / 255
    )
  }
}

private extension SwiftTerm.Color {
  convenience init(argb: Int) {
    let value = UInt32(truncatingIfNeeded: argb)
    self.init(
      red: UInt16((value >> 16) & 0xFF) * 257,
      green: UInt16((value >> 8) & 0xFF) * 257,
      blue: UInt16(value & 0xFF) * 257
    )
  }
}
