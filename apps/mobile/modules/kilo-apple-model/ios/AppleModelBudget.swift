enum AppleModelBudget {
  static func outputCeiling(contextSize: Int) -> Int {
    contextSize / 2
  }

  // Tool outputs arrive after generation starts; leave one eighth of the
  // window for them and for framing not represented by the tokenizer count.
  static func responseLimit(requested: Int, contextSize: Int, inputTokens: Int) -> Int? {
    let available = contextSize - inputTokens - contextSize / 8
    let limit = min(requested, outputCeiling(contextSize: contextSize), available)
    return limit > 0 ? limit : nil
  }

  // The provider tokenizer count used to size the response capacity also
  // describes the input tokens of the completed turn when generation added no
  // transcript entries (for example, no tool calls or tool outputs). Reusing
  // it avoids tokenizing the same input entries a second time. Byte estimates
  // before the tokenizer API never pass a counted input, so they stay nil.
  static func reusableInputTokens(
    countedInputTokens: Int?,
    countedEntries: Int,
    consumedEntries: Int
  ) -> Int? {
    guard let countedInputTokens, countedEntries == consumedEntries else { return nil }
    return countedInputTokens
  }
}
