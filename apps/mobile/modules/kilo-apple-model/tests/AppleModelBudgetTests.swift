import Foundation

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

    // Every shared request identity vector must match the native digest, and
    // each covered field must still change the identity.
    let vectorPath = CommandLine.arguments.dropFirst().first ?? ""
    precondition(!vectorPath.isEmpty, "request identity vectors path is required")
    guard let vectorData = FileManager.default.contents(atPath: vectorPath),
      let vectorRoot = try? JSONSerialization.jsonObject(with: vectorData) as? [String: Any],
      let vectors = vectorRoot["vectors"] as? [[String: Any]]
    else {
      preconditionFailure("failed to load shared request identity vectors")
    }
    precondition(!vectors.isEmpty)
    var identities: [String: String] = [:]
    for vector in vectors {
      let name = vector["name"] as? String ?? ""
      let tools = (vector["tools"] as? [[String: Any]] ?? []).map { tool in
        AppleModelAccountingTool(
          name: tool["name"] as? String ?? "",
          description: tool["description"] as? String ?? "",
          parameters: tool["parameters"] as? String ?? ""
        )
      }
      let messages = (vector["messages"] as? [[String: Any]] ?? []).map { message in
        let images = (message["images"] as? [[String: Any]] ?? []).map { image in
          AppleModelAccountingImage(
            media: image["media"] as? String ?? "",
            data: image["data"] as? String ?? ""
          )
        }
        let calls = (message["calls"] as? [[String: Any]] ?? []).map { call in
          AppleModelAccountingCall(
            id: call["id"] as? String ?? "",
            name: call["name"] as? String ?? "",
            arguments: call["arguments"] as? String ?? ""
          )
        }
        return AppleModelAccountingMessage(
          role: message["role"] as? String ?? "",
          text: message["text"] as? String ?? "",
          images: images,
          calls: calls,
          callId: message["callId"] as? String ?? "",
          name: message["name"] as? String ?? ""
        )
      }
      let identity = AppleModelBudget.requestIdentity(
        system: vector["system"] as? String ?? "",
        tools: tools,
        messages: messages
      )
      precondition(identity.range(of: "^[0-9a-f]{16}$", options: .regularExpression) != nil)
      precondition(identity == vector["identity"] as? String)
      identities[name] = identity
    }
    precondition(identities["canonical"] == "a2e4cec8fa2ef9a0")
    precondition(identities["empty-omitted"] == identities["empty-explicit"])
    precondition(identities["message-optionals-omitted"] == identities["message-optionals-explicit"])
    precondition(identities["sensitivity-system"] != identities["canonical"])
    precondition(identities["sensitivity-tool-parameters"] != identities["canonical"])
    precondition(identities["sensitivity-message-text"] != identities["canonical"])
    let distinct = [
      "canonical",
      "empty-omitted",
      "message-optionals-omitted",
      "unicode-scalars",
      "images-and-multiple-calls",
      "sensitivity-system",
      "sensitivity-tool-parameters",
      "sensitivity-message-text",
    ].map { identities[$0] }
    precondition(Set(distinct).count == distinct.count)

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
