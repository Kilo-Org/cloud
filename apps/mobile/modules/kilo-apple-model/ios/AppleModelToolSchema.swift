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

enum ToolSchemaLeaf: Equatable, Sendable {
  case string(choices: [String]?)
  case integer
  case number
  case boolean
}

private struct ToolSchemaBuilder<Schema, Property> {
  let leaf: (String, String?, ToolSchemaLeaf) throws -> Schema
  let array: (Schema, Int?, Int?) throws -> Schema
  let property: (String, String?, Schema, Bool) throws -> Property
  let object: (String, String?, [Property]) throws -> Schema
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
    let schema = try decodeRaw(from: rawParameters)
    var visitedNodes = 0
    let builder = ToolSchemaBuilder<Void, Void>(
      leaf: { _, _, _ in () }, array: { _, _, _ in () },
      property: { _, _, _, _ in () }, object: { _, _, _ in () }
    )
    try schema.buildBounded(
      name: rootName, depth: 0, visitedNodes: &visitedNodes, builder: builder
    )
    return schema
  }

  static func decodeBounded<Schema, Property>(
    from rawParameters: String,
    rootName: String,
    leaf: @escaping (String, String?, ToolSchemaLeaf) throws -> Schema,
    array: @escaping (Schema, Int?, Int?) throws -> Schema,
    property: @escaping (String, String?, Schema, Bool) throws -> Property,
    object: @escaping (String, String?, [Property]) throws -> Schema
  ) throws -> Schema {
    let schema = try decodeRaw(from: rawParameters)
    var visitedNodes = 0
    let builder = ToolSchemaBuilder(leaf: leaf, array: array, property: property, object: object)
    return try schema.buildBounded(
      name: rootName, depth: 0, visitedNodes: &visitedNodes, builder: builder
    )
  }

  private static func decodeRaw(from rawParameters: String) throws -> ToolSchema {
    let utf8 = rawParameters.utf8
    guard utf8.count <= AppleModelToolSchemaLimits.maxRawBytes else { throw AppleModelToolSchemaError.rawSchemaTooLarge }
    try validateJsonNesting(utf8, maxNesting: AppleModelToolSchemaLimits.maxJsonNesting)
    return try JSONDecoder().decode(ToolSchema.self, from: Data(utf8))
  }

  private func buildBounded<Schema, Property>(
    name: String, depth: Int, visitedNodes: inout Int,
    builder: ToolSchemaBuilder<Schema, Property>
  ) throws -> Schema {
    guard depth <= AppleModelToolSchemaLimits.maxDepth else { throw AppleModelToolSchemaError.maxDepthExceeded }
    visitedNodes += 1
    guard visitedNodes <= AppleModelToolSchemaLimits.maxNodes else { throw AppleModelToolSchemaError.maxNodesExceeded }
    guard name.utf8.count <= AppleModelToolSchemaLimits.maxNameBytes else { throw AppleModelToolSchemaError.maxNameLengthExceeded }
    switch type {
    case "string":
      guard (choices?.count ?? 0) <= AppleModelToolSchemaLimits.maxChoices else { throw AppleModelToolSchemaError.maxChoicesExceeded }
      return try builder.leaf(name, description, .string(choices: choices))
    case "integer": return try builder.leaf(name, description, .integer)
    case "number": return try builder.leaf(name, description, .number)
    case "boolean": return try builder.leaf(name, description, .boolean)
    case "array":
      guard let items else { throw AppleModelToolSchemaError.unsupportedSchema }
      let item = try items.buildBounded(
        name: name + "_item", depth: depth + 1, visitedNodes: &visitedNodes, builder: builder
      )
      return try builder.array(item, minItems, maxItems)
    case "object":
      let built = try (properties ?? []).map { property in
        try builder.property(
          property.name, property.description,
          property.schema.buildBounded(
            name: name + "_" + property.name, depth: depth + 1,
            visitedNodes: &visitedNodes, builder: builder
          ),
          property.optional
        )
      }
      return try builder.object(name, description, built)
    default: throw AppleModelToolSchemaError.unsupportedSchema
    }
  }

  /// Guards against deeply nested JSON payloads exhausting stack space inside
  /// `JSONDecoder` before `ToolSchema.buildBounded` ever runs.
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
