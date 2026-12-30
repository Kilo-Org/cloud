import { type ToolDefinition } from '@kilocode/harness-sdk';
import { settingsTools, timeTool } from '@kilocode/harness-sdk/plugins/tools';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type NativeAvailability } from './native-model-client';
import {
  clearNativeToolOmissionCache,
  NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES,
  NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH,
  NATIVE_TOOL_OMISSION_CACHE_TTL_MS,
} from './native-tool-omission-cache';
import { toolUseOf } from './local-models';
import type * as NativeToolSchema from './native-tool-schema';

const omittedToolsSpy = vi.hoisted(() => vi.fn());
vi.mock('./native-tool-schema', async importOriginal => {
  const actual = await importOriginal<typeof NativeToolSchema>();
  return {
    ...actual,
    omittedTools: (...args: Parameters<typeof actual.omittedTools>) => {
      omittedToolsSpy(...args);
      return actual.omittedTools(...args);
    },
  };
});

// The status module reads the device's own modules at load time; this pure
// function needs none of them.
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
// The registry loads the GGUF provider, whose module scope reaches native code.
vi.mock('./gguf-models', () => ({ ggufModelProvider: undefined }));

/**
 * What the model can do with the enabled tools.
 *
 * The two facts are the ones the row shows apart: a model that runs no tool
 * loop runs none of the offered tools, and a model that runs the loop names
 * exactly what the schema converter leaves out — the tools it never sees, and
 * whether a tool it still receives is missing an optional argument. The
 * settings tools are the real case: their `value` argument is a type list, so
 * `settings_set` never reaches a native model.
 */
const available = (tools: boolean): NativeAvailability => ({
  status: 'available',
  modelId: 'system',
  contextWindow: 4096,
  maxOutputTokens: 512,
  systemInstructions: true,
  tools,
});

const settings = (): readonly ToolDefinition[] =>
  settingsTools({
    settings: [],
    read: () => {
      throw new Error('not read in this test');
    },
    write: () => {
      throw new Error('not written in this test');
    },
  }).map(one => one.definition);

/** A tool that still reaches the model, with one optional argument it does not. */
const lookupTool = (name = 'lookup'): ToolDefinition => ({
  name,
  description: 'Looks something up',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string' },
      filter: { anyOf: [{ type: 'string' }, { type: 'number' }] },
    },
    required: ['query'],
  },
});

describe('tool use of an on-device model', () => {
  beforeEach(() => {
    clearNativeToolOmissionCache();
    omittedToolsSpy.mockClear();
    vi.useRealTimers();
  });

  it('answers nothing before the availability check', () => {
    expect(toolUseOf(undefined, settings())).toEqual({ kind: 'unknown' });
  });

  it('names every enabled tool while the model runs no tool loop', () => {
    expect(toolUseOf({ ...available(true), tools: undefined }, settings())).toEqual({
      kind: 'some',
      tools: ['settings_list', 'settings_set'],
      option: false,
    });
  });

  it('names every enabled tool even while the model cannot run at all', () => {
    expect(
      toolUseOf({ ...available(false), status: 'unavailable', reason: 'model_not_ready' }, [
        timeTool().definition,
      ])
    ).toEqual({ kind: 'some', tools: ['time'], option: false });
  });

  it('names a name once when two offered tools share it', () => {
    expect(
      toolUseOf({ ...available(true), tools: undefined }, [
        timeTool().definition,
        timeTool().definition,
      ])
    ).toEqual({ kind: 'some', tools: ['time'], option: false });
  });

  it('names only the tool the converter leaves out', () => {
    expect(toolUseOf(available(true), [...settings(), timeTool().definition])).toEqual({
      kind: 'some',
      tools: ['settings_set'],
      option: false,
    });
  });

  it('says an option is missing without naming a dead tool', () => {
    expect(toolUseOf(available(true), [lookupTool()])).toEqual({
      kind: 'some',
      tools: [],
      option: true,
    });
  });

  it('keeps a dropped tool and a dropped option in their own facts', () => {
    expect(toolUseOf(available(true), [...settings(), lookupTool()])).toEqual({
      kind: 'some',
      tools: ['settings_set'],
      option: true,
    });
  });

  it('says an option is missing once when two tools each drop one', () => {
    expect(toolUseOf(available(true), [lookupTool('lookup'), lookupTool('other_lookup')])).toEqual({
      kind: 'some',
      tools: [],
      option: true,
    });
  });

  it('says the model takes every offered tool when the converter leaves nothing out', () => {
    expect(toolUseOf(available(true), [timeTool().definition])).toEqual({ kind: 'none' });
  });

  it('says nothing when there are no enabled tools to name', () => {
    expect(toolUseOf(available(true), [])).toEqual({ kind: 'none' });
    expect(toolUseOf({ ...available(true), tools: undefined }, [])).toEqual({ kind: 'none' });
  });

  it('reuses per-tool omission results for freshly wrapped equivalent tools', () => {
    const first = toolUseOf(available(true), [...settings(), timeTool().definition]);
    const conversions = omittedToolsSpy.mock.calls.length;
    expect(conversions).toBe(3);

    const second = toolUseOf(available(true), [...settings(), timeTool().definition]);

    expect(second).toEqual(first);
    expect(omittedToolsSpy.mock.calls.length).toBe(conversions);
  });

  it('caches empty omission results as well as non-empty ones', () => {
    const first = toolUseOf(available(true), [lookupTool()]);
    expect(first).toEqual({ kind: 'some', tools: [], option: true });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    const second = toolUseOf(available(true), [lookupTool()]);
    expect(second).toEqual(first);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    const accepted = toolUseOf(available(true), [timeTool().definition]);
    expect(accepted).toEqual({ kind: 'none' });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);

    expect(toolUseOf(available(true), [timeTool().definition])).toEqual({ kind: 'none' });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('expires cached omissions after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    toolUseOf(available(true), [lookupTool()]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(NATIVE_TOOL_OMISSION_CACHE_TTL_MS - 1);
    toolUseOf(available(true), [lookupTool()]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    toolUseOf(available(true), [lookupTool()]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used omission entry at the size bound', () => {
    const tools = Array.from({ length: NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES }, (_, index) =>
      lookupTool(`tool-${index}`)
    );
    const first = tools[0];
    const second = tools[1];
    if (first === undefined || second === undefined) {
      throw new Error('the cache bound must leave two tools to check');
    }

    for (const tool of tools) {
      toolUseOf(available(true), [tool]);
    }
    expect(omittedToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES);

    toolUseOf(available(true), [first]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES);

    toolUseOf(available(true), [lookupTool(`tool-${NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES}`)]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES + 1);

    toolUseOf(available(true), [first]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES + 1);

    toolUseOf(available(true), [second]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_OMISSION_CACHE_MAX_ENTRIES + 2);
  });

  it('drops every cached omission on explicit invalidation', () => {
    toolUseOf(available(true), [lookupTool()]);
    toolUseOf(available(true), [lookupTool()]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    clearNativeToolOmissionCache();
    toolUseOf(available(true), [lookupTool()]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cache for oversized keys and circular schemas without throwing', () => {
    const oversized = lookupTool('huge');
    const oversizedTool: ToolDefinition = {
      ...oversized,
      description: 'x'.repeat(NATIVE_TOOL_OMISSION_CACHE_MAX_KEY_LENGTH + 1),
    };
    const firstHuge = toolUseOf(available(true), [oversizedTool]);
    const secondHuge = toolUseOf(available(true), [oversizedTool]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
    expect(secondHuge).toEqual(firstHuge);
    expect(firstHuge).toEqual({ kind: 'some', tools: [], option: true });

    const circular: Record<string, unknown> = { type: 'object', properties: {} };
    circular.self = circular;
    const circularTool: ToolDefinition = {
      name: 'circular',
      description: 'Circular schema',
      parameters: circular as unknown as ToolDefinition['parameters'],
    };
    const firstCircular = toolUseOf(available(true), [circularTool]);
    const secondCircular = toolUseOf(available(true), [circularTool]);
    expect(omittedToolsSpy).toHaveBeenCalledTimes(4);
    expect(secondCircular).toEqual(firstCircular);
    expect(firstCircular).toEqual({ kind: 'none' });
  });

  it('misses when a schema is mutated in place', () => {
    const tool = lookupTool('mutable');
    expect(toolUseOf(available(true), [tool])).toEqual({
      kind: 'some',
      tools: [],
      option: true,
    });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);

    const properties = tool.parameters.properties as Record<string, unknown>;
    properties.filter = { type: 'string' };
    expect(toolUseOf(available(true), [tool])).toEqual({ kind: 'none' });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('strips the harness wait field before converting a tool schema', () => {
    const withWait: ToolDefinition = {
      name: 'waiting',
      description: 'Has only a wait field the converter cannot express',
      parameters: {
        type: 'object',
        properties: {
          wait: { anyOf: [{ type: 'string' }, { type: 'number' }] },
          query: { type: 'string' },
        },
        required: ['query'],
      },
    };

    expect(toolUseOf(available(true), [withWait])).toEqual({ kind: 'none' });
    expect(omittedToolsSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps duplicated tool names in first-seen order', () => {
    const unsupported = (name: string, description: string): ToolDefinition => ({
      name,
      description,
      parameters: {
        type: 'object',
        properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
        required: ['value'],
      },
    });

    expect(
      toolUseOf(available(true), [
        unsupported('dup', 'first'),
        unsupported('other', 'second'),
        unsupported('dup', 'third'),
      ])
    ).toEqual({ kind: 'some', tools: ['dup', 'other'], option: false });
  });
});
