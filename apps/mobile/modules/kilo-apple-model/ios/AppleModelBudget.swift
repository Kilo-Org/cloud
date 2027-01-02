struct AppleModelAccountingImage: Equatable, Sendable {
  let media: String
  let data: String
}

struct AppleModelAccountingCall: Equatable, Sendable {
  let id: String
  let name: String
  let arguments: String
}

struct AppleModelAccountingMessage: Equatable, Sendable {
  let role: String
  let text: String
  let images: [AppleModelAccountingImage]
  let calls: [AppleModelAccountingCall]
  let callId: String
  let name: String

  init(
    role: String = "",
    text: String = "",
    images: [AppleModelAccountingImage] = [],
    calls: [AppleModelAccountingCall] = [],
    callId: String = "",
    name: String = ""
  ) {
    self.role = role
    self.text = text
    self.images = images
    self.calls = calls
    self.callId = callId
    self.name = name
  }
}

struct AppleModelAccountingTool: Equatable, Sendable {
  let name: String
  let description: String
  let parameters: String

  init(name: String = "", description: String = "", parameters: String = "") {
    self.name = name
    self.description = description
    self.parameters = parameters
  }
}

struct AppleModelCountedInput: Equatable, Sendable {
  let tokens: Int
  let entryKeys: [String]
}

enum AppleModelInputPlan: Equatable {
  case reuse(Int)
  case incremental(base: Int, start: Int)
  case full
}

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

  // A stable request identity lets resumed rounds prove that the JavaScript
  // request being counted is the same transcript the native session holds.
  // Counts or entry lengths alone are not identity: a changed request can have
  // the same number of entries.
  static func requestIdentity(
    system: String,
    tools: [AppleModelAccountingTool],
    messages: [AppleModelAccountingMessage]
  ) -> String {
    var low: UInt32 = AppleModelRequestIdentityContract.offset
    var high: UInt32 = AppleModelRequestIdentityContract.offset ^ AppleModelRequestIdentityContract.alt

    func mix(_ value: UInt32) {
      low = (low ^ value) &* AppleModelRequestIdentityContract.prime
      let upper = high ^ (value &+ AppleModelRequestIdentityContract.mixAddend)
      high = upper &* AppleModelRequestIdentityContract.prime
    }

    func feedString(_ value: String) {
      mix(UInt32(value.unicodeScalars.count))
      for scalar in value.unicodeScalars {
        mix(UInt32(scalar.value))
      }
    }

    func hex(_ value: UInt32) -> String {
      let text = String(value, radix: 16)
      return String(
        repeating: "0", count: max(0, AppleModelRequestIdentityContract.wordHexWidth - text.count)
      ) + text
    }

    feedString(system)
    mix(UInt32(tools.count))
    for tool in tools {
      feedString(tool.name)
      feedString(tool.description)
      feedString(tool.parameters)
    }
    mix(UInt32(messages.count))
    for message in messages {
      feedString(message.role)
      feedString(message.text)
      mix(UInt32(message.images.count))
      for image in message.images {
        feedString(image.media)
        feedString(image.data)
      }
      mix(UInt32(message.calls.count))
      for call in message.calls {
        feedString(call.id)
        feedString(call.name)
        feedString(call.arguments)
      }
      feedString(message.callId)
      feedString(message.name)
    }
    return hex(low) + hex(high)
  }

  // Reuse is only safe for the exact counted prefix. A changed, reordered, or
  // shortened transcript falls back to counting the whole consumed input.
  static func inputPlan(
    counted: AppleModelCountedInput?,
    consumedKeys: [String]
  ) -> AppleModelInputPlan {
    guard let counted, consumedKeys.count >= counted.entryKeys.count,
          Array(consumedKeys.prefix(counted.entryKeys.count)) == counted.entryKeys else {
      return .full
    }
    if counted.entryKeys.count == consumedKeys.count {
      return .reuse(counted.tokens)
    }
    return .incremental(base: counted.tokens, start: counted.entryKeys.count)
  }

  // Transcript token counts compose exactly only when the provider reports the
  // same total for a split transcript as the sum of its parts.
  static func compositionIsExact(prefixTail: Int, appended: Int, combined: Int) -> Bool {
    prefixTail >= 0 && appended >= 0 && combined == prefixTail + appended
  }
}
