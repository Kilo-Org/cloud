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

    // The converting traversal visits each node once with its full path name
    // and linked properties, children before their parent.
    let wrapJson = #"{"type":"object","description":"top","properties":[{"name":"kind","description":"which","optional":true,"schema":{"type":"string","choices":["a","b"]}},{"name":"items","optional":false,"schema":{"type":"array","minItems":1,"maxItems":3,"items":{"type":"integer"}}}]}"#
    var visited: [String] = []
    let tree = try! ToolSchema.decodeBounded(from: wrapJson, rootName: "tool") {
      (node: ToolSchemaNode<String>) -> String in
      switch node {
      case .string(let name, _, let choices):
        visited.append("string:\(name):\(choices?.joined(separator: ",") ?? "")")
        return name
      case .integer(let name):
        visited.append("integer:\(name)")
        return name
      case .number(let name):
        visited.append("number:\(name)")
        return name
      case .boolean(let name):
        visited.append("boolean:\(name)")
        return name
      case .array(let name, let items, let minItems, let maxItems):
        visited.append("array:\(name):\(minItems ?? -1):\(maxItems ?? -1)")
        return items
      case .object(let name, let description, let properties):
        visited.append("object:\(name):\(description ?? "")")
        return properties.map { "\($0.name):\($0.schema):\($0.optional)" }.joined(separator: ";")
      }
    }
    precondition(visited == [
      "string:tool_kind:a,b",
      "integer:tool_items_item",
      "array:tool_items:1:3",
      "object:tool:top",
    ], "unexpected traversal order: \(visited)")
    precondition(tree == "kind:tool_kind:true;items:tool_items_item:false")

    // Rejected schemas fail with the schema error and never invoke the transform.
    var rejectedCalls = 0
    expectError(.unsupportedSchema, "missing array items") {
      _ = try ToolSchema.decodeBounded(
        from: #"{"type":"object","properties":[{"name":"x","optional":false,"schema":{"type":"array"}}]}"#,
        rootName: "tool"
      ) { (_: ToolSchemaNode<Void>) -> Void in rejectedCalls += 1 }
    }
    expectError(.unsupportedSchema, "unknown type") {
      _ = try ToolSchema.decodeBounded(from: #"{"type":"null"}"#, rootName: "tool") {
        (_: ToolSchemaNode<Void>) -> Void in rejectedCalls += 1
      }
    }
    precondition(rejectedCalls == 0, "transform ran for a rejected schema")

    print("AppleModelToolSchema: all checks passed")
  }
}
