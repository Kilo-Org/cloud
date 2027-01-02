@main struct AppleModelBudgetTests {
  static func main() {
    precondition(AppleModelBudget.outputCeiling(contextSize: 4096) == 2048)
    precondition(AppleModelBudget.outputCeiling(contextSize: 8192) == 4096)
    precondition(AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: 100) == 2048)
    precondition(AppleModelBudget.responseLimit(requested: 256, contextSize: 4096, inputTokens: 100) == 256)
    precondition(AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: 3000) == 584)
    precondition(AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: 3583) == 1)
    precondition(AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: 3584) == nil)
    precondition(AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: 5000) == nil)
    precondition(AppleModelBudget.responseLimit(requested: 0, contextSize: 4096, inputTokens: 100) == nil)
    for inputTokens in 0...5000 {
      if let limit = AppleModelBudget.responseLimit(requested: 4096, contextSize: 4096, inputTokens: inputTokens) {
        precondition(limit > 0 && limit <= 2048)
        precondition(limit + inputTokens + 512 <= 4096)
      }
    }

    // The request identity matches the JavaScript canonical hash and changes
    // whenever any field of the request input changes.
    let tools = [
      AppleModelAccountingTool(name: "time", description: "Current time", parameters: "{}")
    ]
    let messages = [
      AppleModelAccountingMessage(role: "user", text: "Hi"),
      AppleModelAccountingMessage(
        role: "toolCalls",
        calls: [AppleModelAccountingCall(id: "c1", name: "time", arguments: "{}")]
      ),
      AppleModelAccountingMessage(role: "toolOutput", text: "noon", callId: "c1", name: "time"),
    ]
    let identity = AppleModelBudget.requestIdentity(
      system: "Be brief.", tools: tools, messages: messages
    )
    precondition(identity == "a2e4cec8fa2ef9a0")
    precondition(
      AppleModelBudget.requestIdentity(
        system: "Be brief.", tools: tools,
        messages: Array(messages.dropLast()) + [
          AppleModelAccountingMessage(role: "toolOutput", text: "midnight", callId: "c1", name: "time")
        ]
      ) != identity
    )
    precondition(
      AppleModelBudget.requestIdentity(system: "Be brief.", tools: [], messages: messages) != identity
    )

    // Reuse is limited to the exact counted prefix, never to an equal length.
    let counted = AppleModelCountedInput(tokens: 100, entryKeys: ["a", "b"])
    precondition(
      AppleModelBudget.inputPlan(counted: counted, consumedKeys: ["a", "b"]) == .reuse(100)
    )
    let appendedPlan = AppleModelBudget.inputPlan(
      counted: counted, consumedKeys: ["a", "b", "c", "d"]
    )
    precondition(appendedPlan == .incremental(base: 100, start: 2))
    precondition(AppleModelBudget.inputPlan(counted: counted, consumedKeys: ["a", "x"]) == .full)
    precondition(AppleModelBudget.inputPlan(counted: counted, consumedKeys: ["a"]) == .full)
    precondition(AppleModelBudget.inputPlan(counted: counted, consumedKeys: ["b", "a"]) == .full)
    precondition(AppleModelBudget.inputPlan(counted: nil, consumedKeys: ["a", "b"]) == .full)

    // Work count: an incremental plan tokenizes only appended entries, while
    // the full fallback visits the whole consumed transcript.
    let consumed = ["a", "b", "c", "d"]
    var tokenizedEntries = 0
    func tokenCount(_ range: Range<Int>) -> Int {
      tokenizedEntries += range.count
      return range.count * 10
    }
    switch appendedPlan {
    case .incremental(let base, let start):
      precondition(base + tokenCount(start..<consumed.count) == 120)
    default:
      preconditionFailure("expected incremental plan")
    }
    precondition(tokenizedEntries == 2)
    tokenizedEntries = 0
    switch AppleModelBudget.inputPlan(counted: counted, consumedKeys: ["a", "x"]) {
    case .full:
      precondition(tokenCount(0..<consumed.count) == 40)
    default:
      preconditionFailure("expected full plan")
    }
    precondition(tokenizedEntries == 4)

    precondition(
      AppleModelBudget.compositionIsExact(prefixTail: 7, appended: 5, combined: 12)
    )
    precondition(
      !AppleModelBudget.compositionIsExact(prefixTail: 7, appended: 5, combined: 13)
    )
    print("AppleModelBudget: all checks passed")
  }
}
