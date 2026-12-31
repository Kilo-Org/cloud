import Foundation

private struct TreeProperty: Equatable {
  let name: String
  let description: String?
  let schema: Tree
  let optional: Bool
}

private indirect enum Tree: Equatable {
  case leaf(name: String, description: String?, value: ToolSchemaLeaf)
  case array(name: String, items: Tree, minItems: Int?, maxItems: Int?)
  case object(name: String, description: String?, properties: [TreeProperty])
}

@main struct AppleModelToolSchemaTests {
  private static func decodeTree(from rawParameters: String, rootName: String) throws -> Tree {
    try ToolSchema.decodeBounded(
      from: rawParameters,
      rootName: rootName,
      leaf: { name, description, value in
        .leaf(name: name, description: description, value: value)
      },
      array: { items, minItems, maxItems in
        .array(name: "", items: items, minItems: minItems, maxItems: maxItems)
      },
      property: { name, description, schema, optional in
        TreeProperty(name: name, description: description, schema: schema, optional: optional)
      },
      object: { name, description, properties in
        .object(name: name, description: description, properties: properties)
      }
    )
  }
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

    // Missing array items and unknown types fail with the same schema error
    // through both the validating and the tree-building overloads.
    let missingItems = #"{"type":"array"}"#
    let unknownType = #"{"type":"null"}"#
    expectError(.unsupportedSchema, "missing items validates") {
      _ = try ToolSchema.decodeBounded(from: missingItems, rootName: "tool")
    }
    expectError(.unsupportedSchema, "missing items builds") {
      _ = try decodeTree(from: missingItems, rootName: "tool")
    }
    expectError(.unsupportedSchema, "unknown type validates") {
      _ = try ToolSchema.decodeBounded(from: unknownType, rootName: "tool")
    }
    expectError(.unsupportedSchema, "unknown type builds") {
      _ = try decodeTree(from: unknownType, rootName: "tool")
    }

    // The tree-building overload visits each node once, preserves path names,
    // descriptions, choices, array bounds, and optionality.
    let treeJson = #"""
      {"type":"object","description":"root","properties":[
        {"name":"tags","description":"tag list","optional":true,"schema":
          {"type":"array","minItems":1,"maxItems":3,"items":
            {"type":"string","choices":[]}}},
        {"name":"mode","optional":false,"schema":{"type":"string","choices":["a","b"]}},
        {"name":"count","optional":false,"schema":{"type":"integer"}},
        {"name":"ratio","optional":true,"schema":{"type":"number"}},
        {"name":"flag","optional":false,"schema":{"type":"boolean"}}
      ]}
      """#
    var builtNodes = 0
    let expected = TreeProperty(
      name: "tags",
      description: "tag list",
      schema: .array(
        name: "",
        items: .leaf(
          name: "tool_tags_item", description: nil, value: .string(choices: [])
        ),
        minItems: 1,
        maxItems: 3
      ),
      optional: true
    )
    let built = try! ToolSchema.decodeBounded(
      from: treeJson,
      rootName: "tool",
      leaf: { name, description, value in
        builtNodes += 1
        return Tree.leaf(name: name, description: description, value: value)
      },
      array: { items, minItems, maxItems in
        .array(name: "", items: items, minItems: minItems, maxItems: maxItems)
      },
      property: { name, description, schema, optional in
        TreeProperty(name: name, description: description, schema: schema, optional: optional)
      },
      object: { name, description, properties in
        builtNodes += 1
        return .object(name: name, description: description, properties: properties)
      }
    )
    precondition(builtNodes == 6, "expected each schema node to be built once, got \(builtNodes)")
    guard case .object(let rootName, let rootDescription, let rootProperties) = built else {
      preconditionFailure("expected object root")
    }
    precondition(rootName == "tool" && rootDescription == "root")
    precondition(rootProperties.count == 5)
    let expectedProperties = [
      expected,
      TreeProperty(
        name: "mode",
        description: nil,
        schema: .leaf(name: "tool_mode", description: nil, value: .string(choices: ["a", "b"])),
        optional: false
      ),
      TreeProperty(
        name: "count",
        description: nil,
        schema: .leaf(name: "tool_count", description: nil, value: .integer),
        optional: false
      ),
      TreeProperty(
        name: "ratio",
        description: nil,
        schema: .leaf(name: "tool_ratio", description: nil, value: .number),
        optional: true
      ),
      TreeProperty(
        name: "flag",
        description: nil,
        schema: .leaf(name: "tool_flag", description: nil, value: .boolean),
        optional: false
      ),
    ]
    for (actual, wanted) in zip(rootProperties, expectedProperties) {
      precondition(actual == wanted, "tree mismatch: \(actual) != \(wanted)")
    }

    // Bounds failures propagate through the tree-building overload.
    expectError(.maxDepthExceeded, "tree depth cap") {
      _ = try decodeTree(from: tooDeepObject, rootName: "tool")
    }
    expectError(.maxChoicesExceeded, "tree choices cap") {
      _ = try decodeTree(from: tooManyChoices, rootName: "tool")
    }

    print("AppleModelToolSchema: all checks passed")
  }
}
