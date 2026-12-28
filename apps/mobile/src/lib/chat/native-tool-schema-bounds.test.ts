import { type JsonSchema } from '@kilocode/harness-sdk';
import { describe, expect, it, vi } from 'vitest';

import { nativeTools, omittedTools } from './native-tool-schema';
import { NATIVE_TOOL_SCHEMA_LIMITS } from './native-tool-schema-bounds';

const tool = (parameters: JsonSchema, name = 'tool') => ({
  name,
  description: 'A tool',
  parameters,
});

function nestedObject(depth: number, propertyName = 'n'): JsonSchema {
  let inner: unknown = { type: 'string' };
  for (let i = 0; i < depth - 1; i += 1) {
    inner = {
      type: 'object',
      properties: { [propertyName]: inner },
      required: [propertyName],
    };
  }
  return {
    type: 'object',
    properties: { [propertyName]: inner },
    required: [propertyName],
  };
}

describe('native tool schema bounds', () => {
  it('accepts a nested schema at the exact depth limit and omits one level deeper', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const atLimit = tool(nestedObject(NATIVE_TOOL_SCHEMA_LIMITS.maxDepth), 'at_limit');
    const tooDeep = tool(nestedObject(NATIVE_TOOL_SCHEMA_LIMITS.maxDepth + 1), 'too_deep');

    const result = nativeTools([atLimit, tooDeep]);

    expect(result.tools.map(item => item.name)).toEqual(['at_limit']);
    expect(result.omitted).toEqual([
      { kind: 'tool', tool: 'too_deep', reason: 'schema exceeds native depth limit' },
    ]);
    expect(omittedTools([tooDeep])).toEqual([
      { kind: 'tool', tool: 'too_deep', reason: 'schema exceeds native depth limit' },
    ]);
    warn.mockRestore();
  });

  it('omits schemas exceeding node count, path name length, choice count, or raw byte limits', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < NATIVE_TOOL_SCHEMA_LIMITS.maxNodes; i += 1) {
      properties[`p${i}`] = { type: 'boolean' };
    }
    const tooWide = tool({ type: 'object', properties }, 'too_wide');
    expect(omittedTools([tooWide])).toEqual([
      { kind: 'tool', tool: 'too_wide', reason: 'schema exceeds native node limit' },
    ]);

    const explodingName = tool(nestedObject(4, 'k'.repeat(80)), 'long_path');
    expect(omittedTools([explodingName])).toEqual([
      { kind: 'tool', tool: 'long_path', reason: 'schema path name exceeds native limit' },
    ]);

    const choices = Array.from(
      { length: NATIVE_TOOL_SCHEMA_LIMITS.maxChoices + 1 },
      (_, index) => `c${index}`
    );
    const tooManyChoices = tool(
      {
        type: 'object',
        properties: { kind: { type: 'string', enum: choices } },
        required: ['kind'],
      },
      'many_choices'
    );
    expect(omittedTools([tooManyChoices])).toEqual([
      { kind: 'tool', tool: 'many_choices', reason: 'string choices exceed native limit' },
    ]);

    const hugeDescription = 'd'.repeat(NATIVE_TOOL_SCHEMA_LIMITS.maxRawBytes + 128);
    const oversizedRaw = tool(
      {
        type: 'object',
        properties: { q: { type: 'string', description: hugeDescription } },
        required: ['q'],
      },
      'huge_raw'
    );
    expect(omittedTools([oversizedRaw])).toEqual([
      { kind: 'tool', tool: 'huge_raw', reason: 'schema exceeds native byte limit' },
    ]);
  });
});
