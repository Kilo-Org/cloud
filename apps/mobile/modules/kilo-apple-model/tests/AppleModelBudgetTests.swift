import Foundation

private struct RequestIdentityContract: Decodable {
  struct Constants: Decodable {
    let offset: UInt32
    let prime: UInt32
    let alt: UInt32
    let mix: UInt32
  }

  struct Tool: Decodable {
    let name: String
    let description: String
    let parameters: String
  }

  struct Image: Decodable {
    let media: String
    let data: String
  }

  struct Call: Decodable {
    let id: String
    let name: String
    let arguments: String
  }

  struct Message: Decodable {
    let role: String
    let text: String?
    let images: [Image]?
    let calls: [Call]?
    let callId: String?
    let name: String?
  }

  struct Vector: Decodable {
    let name: String
    let distinctFrom: [String]?
    let sameAs: [String]?
    let system: String?
    let tools: [Tool]?
    let messages: [Message]?
    let identity: String
  }

  let constants: Constants
  let vectors: [Vector]
}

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

    // The request identity vectors come from the shared contract executed by
    // both the Swift and JavaScript suites.
    precondition(CommandLine.arguments.count > 1, "missing request identity contract path")
    let contractData = try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
    let contract = try! JSONDecoder().decode(RequestIdentityContract.self, from: contractData)
    let contractIdentities = Dictionary(
      uniqueKeysWithValues: contract.vectors.map { ($0.name, $0.identity) }
    )
    for vector in contract.vectors {
      let tools = (vector.tools ?? []).map {
        AppleModelAccountingTool(name: $0.name, description: $0.description, parameters: $0.parameters)
      }
      let messages = (vector.messages ?? []).map { message in
        AppleModelAccountingMessage(
          role: message.role,
          text: message.text ?? "",
          images: (message.images ?? []).map {
            AppleModelAccountingImage(media: $0.media, data: $0.data)
          },
          calls: (message.calls ?? []).map {
            AppleModelAccountingCall(id: $0.id, name: $0.name, arguments: $0.arguments)
          },
          callId: message.callId ?? "",
          name: message.name ?? ""
        )
      }
      let identity = AppleModelBudget.requestIdentity(
        system: vector.system ?? "", tools: tools, messages: messages
      )
      precondition(identity == vector.identity, "vector \(vector.name): \(identity)")
      for other in vector.distinctFrom ?? [] {
        precondition(contractIdentities[other] != nil, "vector \(vector.name) references missing \(other)")
        precondition(contractIdentities[other] != identity, "vector \(vector.name) matches \(other)")
      }
      for other in vector.sameAs ?? [] {
        precondition(contractIdentities[other] != nil, "vector \(vector.name) references missing \(other)")
        precondition(contractIdentities[other] == identity, "vector \(vector.name) differs from \(other)")
      }
    }
    let canonical = contractIdentities["canonical"]
    precondition(canonical == "a2e4cec8fa2ef9a0")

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
