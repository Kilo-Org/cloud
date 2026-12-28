import Foundation

@main struct AppleModelToolSchemaTests {
  private static func nestedObjectSchema(depth: Int, propertyName: String = "n") -> String {
    var json = #"{"type":"string"}"#
    for _ in 0..<depth {
      json = #"{"type":"object","properties":[{"name":"\#(propertyName)","optional":false,"schema":\#(json)}]}"#
    }
    return json
  }

  private static func nestedArraySchema(depth: Int) -> String {
    var json = #"{"type":"integer"}"#
    for _ in 0..<depth {
      json = #"{"type":"array","items":\#(json)}"#
    }
    return json
  }

  private static func expectError(
    _ expected: AppleModelToolSchemaError,
    _ label: String,
    _ work: () throws -> Void
  ) {
    do {
      try work()
      preconditionFailure("\(label): expected \(expected), but succeeded")
    } catch let error as AppleModelToolSchemaError {
      precondition(error == expected, "\(label): expected \(expected), got \(error)")
    } catch {
      preconditionFailure("\(label): expected \(expected), got \(error)")
    }
  }

  static func main() {
    // Valid nested schema within every limit decodes cleanly.
    let validJson = nestedObjectSchema(depth: AppleModelToolSchemaLimits.maxDepth)
    let decoded = try! ToolSchema.decodeBounded(from: validJson, rootName: "tool")
    precondition(decoded.type == "object")

    // Raw UTF-8 byte cap rejects oversized schemas before decoding.
    let oversizedRaw = String(repeating: " ", count: AppleModelToolSchemaLimits.maxRawBytes + 1)
    expectError(.rawSchemaTooLarge, "raw byte cap") {
      _ = try ToolSchema.decodeBounded(from: oversizedRaw, rootName: "tool")
    }

    // Object recursion deeper than maxDepth is rejected.
    let tooDeepObject = nestedObjectSchema(depth: AppleModelToolSchemaLimits.maxDepth + 1)
    expectError(.maxDepthExceeded, "object depth cap") {
      _ = try ToolSchema.decodeBounded(from: tooDeepObject, rootName: "tool")
    }

    // Array recursion deeper than maxDepth is rejected.
    let tooDeepArray = nestedArraySchema(depth: AppleModelToolSchemaLimits.maxDepth + 1)
    expectError(.maxDepthExceeded, "array depth cap") {
      _ = try ToolSchema.decodeBounded(from: tooDeepArray, rootName: "tool")
    }

    // Extreme JSON nesting bomb is rejected prior to JSONDecoder recursion.
    let jsonBomb = String(repeating: "[", count: AppleModelToolSchemaLimits.maxJsonNesting + 2)
      + String(repeating: "]", count: AppleModelToolSchemaLimits.maxJsonNesting + 2)
    expectError(.maxDepthExceeded, "json nesting bomb") {
      _ = try ToolSchema.decodeBounded(from: jsonBomb, rootName: "tool")
    }

    // Total node count cap rejects wide schemas.
    let props = (0..<AppleModelToolSchemaLimits.maxNodes)
      .map { i in #"{"name":"p\#(i)","optional":true,"schema":{"type":"boolean"}}"# }
      .joined(separator: ",")
    let tooWide = #"{"type":"object","properties":[\#(props)]}"#
    expectError(.maxNodesExceeded, "node count cap") {
      _ = try ToolSchema.decodeBounded(from: tooWide, rootName: "tool")
    }

    // Accumulated schema path name length cap rejects name explosion.
    let longProp = String(repeating: "k", count: 80)
    let explodingName = nestedObjectSchema(depth: 4, propertyName: longProp)
    expectError(.maxNameLengthExceeded, "accumulated name length cap") {
      _ = try ToolSchema.decodeBounded(from: explodingName, rootName: "tool")
    }

    // Choice count cap rejects huge string enums.
    let choices = (0..<(AppleModelToolSchemaLimits.maxChoices + 1))
      .map { #""c\#($0)""# }
      .joined(separator: ",")
    let tooManyChoices = #"{"type":"string","choices":[\#(choices)]}"#
    expectError(.maxChoicesExceeded, "choices cap") {
      _ = try ToolSchema.decodeBounded(from: tooManyChoices, rootName: "tool")
    }

    print("AppleModelToolSchema: all checks passed")
  }
}
