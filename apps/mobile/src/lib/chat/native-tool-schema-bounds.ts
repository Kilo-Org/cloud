import { type NativeSchema } from './native-tool-schema';

/**
 * Mirrors `AppleModelToolSchemaLimits` in
 * `modules/kilo-apple-model/ios/AppleModelToolSchema.swift` so oversized remote
 * MCP schemas are reported in `omittedTools` instead of being silently dropped
 * on the native side.
 */
export const NATIVE_TOOL_SCHEMA_LIMITS = {
  maxRawBytes: 32 * 1024,
  maxDepth: 8,
  maxNodes: 256,
  maxNameBytes: 256,
  maxChoices: 64,
} as const;

const UTF8_ENCODER = new TextEncoder();

type WalkContext = {
  readonly name: string;
  readonly depth: number;
  readonly state: { visitedNodes: number };
};

function validateNode(schema: NativeSchema, ctx: WalkContext): string | undefined {
  if (ctx.depth > NATIVE_TOOL_SCHEMA_LIMITS.maxDepth) {
    return 'schema exceeds native depth limit';
  }
  ctx.state.visitedNodes += 1;
  if (ctx.state.visitedNodes > NATIVE_TOOL_SCHEMA_LIMITS.maxNodes) {
    return 'schema exceeds native node limit';
  }
  if (UTF8_ENCODER.encode(ctx.name).byteLength > NATIVE_TOOL_SCHEMA_LIMITS.maxNameBytes) {
    return 'schema path name exceeds native limit';
  }
  if (schema.type === 'string') {
    if (
      schema.choices !== undefined &&
      schema.choices.length > NATIVE_TOOL_SCHEMA_LIMITS.maxChoices
    ) {
      return 'string choices exceed native limit';
    }
    return undefined;
  }
  if (schema.type === 'array') {
    return validateNode(schema.items, {
      name: `${ctx.name}_item`,
      depth: ctx.depth + 1,
      state: ctx.state,
    });
  }
  if (schema.type === 'object') {
    for (const property of schema.properties) {
      const failure = validateNode(property.schema, {
        name: `${ctx.name}_${property.name}`,
        depth: ctx.depth + 1,
        state: ctx.state,
      });
      if (failure !== undefined) {
        return failure;
      }
    }
  }
  return undefined;
}

/**
 * Returns an omission reason when `schema` violates `AppleModelToolSchemaLimits`,
 * or `undefined` when native decoding and expansion will accept it.
 */
export function checkNativeToolSchemaBounds(
  schema: NativeSchema,
  rootName: string,
  serialized: string
): string | undefined {
  if (UTF8_ENCODER.encode(serialized).byteLength > NATIVE_TOOL_SCHEMA_LIMITS.maxRawBytes) {
    return 'schema exceeds native byte limit';
  }
  return validateNode(schema, { name: rootName, depth: 0, state: { visitedNodes: 0 } });
}
