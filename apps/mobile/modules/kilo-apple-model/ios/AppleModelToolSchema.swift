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
final class ToolSchema: Decodable, Sendable {
  let type: String
  let description: String?
  let choices: [String]?
  let items: ToolSchema?
  let minItems: Int?
  let maxItems: Int?
  let properties: [ToolProperty]?

  static func decodeBounded(from rawParameters: String, rootName: String) throws -> ToolSchema {
    let utf8 = rawParameters.utf8
    guard utf8.count <= AppleModelToolSchemaLimits.maxRawBytes else {
      throw AppleModelToolSchemaError.rawSchemaTooLarge
    }
    try validateJsonNesting(utf8, maxNesting: AppleModelToolSchemaLimits.maxJsonNesting)
    let schema = try JSONDecoder().decode(ToolSchema.self, from: Data(utf8))
    var visitedNodes = 0
    try schema.validate(name: rootName, depth: 0, visitedNodes: &visitedNodes)
    return schema
  }

  func validate(name: String, depth: Int, visitedNodes: inout Int) throws {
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
    case "integer", "number", "boolean":
      break
    case "array":
      guard let items else { throw AppleModelToolSchemaError.unsupportedSchema }
      try items.validate(name: name + "_item", depth: depth + 1, visitedNodes: &visitedNodes)
    case "object":
      for property in properties ?? [] {
        try property.schema.validate(
          name: name + "_" + property.name,
          depth: depth + 1,
          visitedNodes: &visitedNodes
        )
      }
    default:
      throw AppleModelToolSchemaError.unsupportedSchema
    }
  }

  /// Guards against deeply nested JSON payloads exhausting stack space inside
  /// `JSONDecoder` before `ToolSchema.validate` ever runs.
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
