import Foundation

enum AppleModelToolSchemaError: Error, Equatable {
  case rawSchemaTooLarge
  case maxDepthExceeded
  case maxNodesExceeded
  case maxNameLengthExceeded
  case maxChoicesExceeded
  case unsupportedSchema
}

enum AppleModelToolSchemaLimits {
  static let maxRawBytes = 32 * 1024
  static let maxJsonNesting = 48
  static let maxDepth = 8
  static let maxNodes = 256
  static let maxNameBytes = 256
  static let maxChoices = 64
}

// The schema tree native-tool-schema.ts sends. JavaScript has already left out
// what DynamicGenerationSchema cannot express; remote MCP servers can still
// supply deeply nested, wide, or oversized schemas, so native enforces hard
// bounds before decoding and during traversal.
/// One bounded node of a decoded schema, with any children already traversed
/// and converted by the caller's `transform`. The path `name` keeps nested
/// names unique across the tree.
enum ToolSchemaNode<Value> {
  case string(name: String, description: String?, choices: [String]?)
  case integer(name: String)
  case number(name: String)
  case boolean(name: String)
  case array(name: String, items: Value, minItems: Int?, maxItems: Int?)
  case object(
    name: String,
    description: String?,
    properties: [(name: String, description: String?, optional: Bool, schema: Value)]
  )
}

final class ToolSchema: Decodable, Sendable {
  let type: String
  let description: String?
  let choices: [String]?
  let items: ToolSchema?
  let minItems: Int?
  let maxItems: Int?
  let properties: [ToolProperty]?

  static func decodeBounded(from rawParameters: String, rootName: String) throws -> ToolSchema {
    let schema = try decodeRaw(from: rawParameters)
    var visitedNodes = 0
    try schema.traverseBounded(name: rootName, depth: 0, visitedNodes: &visitedNodes) {
      (_: ToolSchemaNode<Void>) in ()
    }
    return schema
  }

  /// Decodes once, enforces every bound while walking once, and converts each
  /// accepted node with `transform` in a single pass.
  static func decodeBounded<Result>(
    from rawParameters: String,
    rootName: String,
    transform: (ToolSchemaNode<Result>) throws -> Result
  ) throws -> Result {
    let schema = try decodeRaw(from: rawParameters)
    var visitedNodes = 0
    return try schema.traverseBounded(
      name: rootName, depth: 0, visitedNodes: &visitedNodes, transform: transform
    )
  }

  private static func decodeRaw(from rawParameters: String) throws -> ToolSchema {
    let utf8 = rawParameters.utf8
    guard utf8.count <= AppleModelToolSchemaLimits.maxRawBytes else {
      throw AppleModelToolSchemaError.rawSchemaTooLarge
    }
    try validateJsonNesting(utf8, maxNesting: AppleModelToolSchemaLimits.maxJsonNesting)
    return try JSONDecoder().decode(ToolSchema.self, from: Data(utf8))
  }

  private func traverseBounded<Result>(
    name: String,
    depth: Int,
    visitedNodes: inout Int,
    transform: (ToolSchemaNode<Result>) throws -> Result
  ) throws -> Result {
    guard depth <= AppleModelToolSchemaLimits.maxDepth else {
      throw AppleModelToolSchemaError.maxDepthExceeded
    }
    visitedNodes += 1
    guard visitedNodes <= AppleModelToolSchemaLimits.maxNodes else {
      throw AppleModelToolSchemaError.maxNodesExceeded
    }
    guard name.utf8.count <= AppleModelToolSchemaLimits.maxNameBytes else {
      throw AppleModelToolSchemaError.maxNameLengthExceeded
    }

    switch type {
    case "string":
      if let choices, choices.count > AppleModelToolSchemaLimits.maxChoices {
        throw AppleModelToolSchemaError.maxChoicesExceeded
      }
      return try transform(.string(name: name, description: description, choices: choices))
    case "integer":
      return try transform(.integer(name: name))
    case "number":
      return try transform(.number(name: name))
    case "boolean":
      return try transform(.boolean(name: name))
    case "array":
      guard let items else { throw AppleModelToolSchemaError.unsupportedSchema }
      let item = try items.traverseBounded(
        name: name + "_item", depth: depth + 1, visitedNodes: &visitedNodes, transform: transform
      )
      return try transform(.array(
        name: name, items: item, minItems: minItems, maxItems: maxItems
      ))
    case "object":
      var converted: [(name: String, description: String?, optional: Bool, schema: Result)] = []
      for property in properties ?? [] {
        let schema = try property.schema.traverseBounded(
          name: name + "_" + property.name,
          depth: depth + 1,
          visitedNodes: &visitedNodes,
          transform: transform
        )
        converted.append((
          name: property.name, description: property.description,
          optional: property.optional, schema: schema
        ))
      }
      return try transform(.object(
        name: name, description: description, properties: converted
      ))
    default:
      throw AppleModelToolSchemaError.unsupportedSchema
    }
  }

  /// Guards against deeply nested JSON payloads exhausting stack space inside
  /// `JSONDecoder` before `ToolSchema.traverseBounded` ever runs.
  private static func validateJsonNesting(_ utf8: String.UTF8View, maxNesting: Int) throws {
    var depth = 0
    var inString = false
    var escaped = false
    for byte in utf8 {
      if inString {
        if escaped {
          escaped = false
        } else if byte == UInt8(ascii: "\\") {
          escaped = true
        } else if byte == UInt8(ascii: "\"") {
          inString = false
        }
        continue
      }
      if byte == UInt8(ascii: "\"") {
        inString = true
      } else if byte == UInt8(ascii: "{") || byte == UInt8(ascii: "[") {
        depth += 1
        if depth > maxNesting {
          throw AppleModelToolSchemaError.maxDepthExceeded
        }
      } else if byte == UInt8(ascii: "}") || byte == UInt8(ascii: "]") {
        if depth > 0 {
          depth -= 1
        }
      }
    }
  }
}

struct ToolProperty: Decodable, Sendable {
  let name: String
  let description: String?
  let optional: Bool
  let schema: ToolSchema
}
