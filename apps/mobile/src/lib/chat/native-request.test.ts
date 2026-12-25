import { type JsonSchema, type ModelRequest, type ToolDefinition } from '@kilocode/harness-sdk';
import { waitField } from '@kilocode/harness-sdk/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as NativeToolSchema from './native-tool-schema';

vi.mock('./native-tool-schema', async importOriginal => {
  const actual = await importOriginal<typeof NativeToolSchema>();
  return { ...actual, nativeTools: vi.fn(actual.nativeTools) };
});

const { clearNativeToolSchemaCache, nativeRequest } = await import('./native-request');
const { nativeTools } = await import('./native-tool-schema');

const nativeToolsMock = vi.mocked(nativeTools);

const options = { id: 'request', ceiling: 0, tools: true, images: false } as const;

const tool = (name: string, parameters?: JsonSchema, description = 'A tool'): ToolDefinition => ({
  name,
  description,
  parameters: parameters ?? { type: 'object', properties: {} },
});

const refusesTool = (name: string): ToolDefinition =>
  tool(name, {
    type: 'object',
    properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
    required: ['value'],
  });

function requestWith(tools: readonly ToolDefinition[]): ModelRequest {
  return {
    model: 'system',
    maxTokens: 4096,
    cacheKey: 'chat-a',
    tools: [...tools],
    prompt: {
      system: [{ text: 'Be brief.', cache: false }],
      messages: [{ role: 'user', cache: false, parts: [{ kind: 'text', text: 'Hello' }] }],
    },
  };
}

let restoreWarn: (() => void) | undefined = undefined;

beforeEach(() => {
  clearNativeToolSchemaCache();
  nativeToolsMock.mockClear();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  restoreWarn = () => {
    warn.mockRestore();
  };
});

afterEach(() => {
  restoreWarn?.();
  vi.useRealTimers();
});

describe('native request tool schema cache', () => {
  it('reuses converted schemas, including omitted tools, across equivalent requests', () => {
    const first = nativeRequest(requestWith([tool('time'), refusesTool('merge')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(2);

    const second = nativeRequest(
      requestWith([
        tool('time', { type: 'object', properties: {} }, 'A tool'),
        refusesTool('merge'),
      ]),
      options
    );

    expect(second.tools).toEqual(first.tools);
    expect(second.tools?.map(one => one.name)).toEqual(['time']);
    expect(nativeToolsMock).toHaveBeenCalledTimes(2);
  });

  it('shares a cache entry when only the harness wait field differs', () => {
    const withWait = tool('lookup', {
      type: 'object',
      properties: { [waitField]: { type: 'boolean' }, query: { type: 'string' } },
      required: ['query'],
    });
    const withoutWait = tool('lookup', {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    });

    const first = nativeRequest(requestWith([withWait]), options);
    const second = nativeRequest(requestWith([withoutWait]), options);

    expect(second.tools).toEqual(first.tools);
    expect(nativeToolsMock).toHaveBeenCalledTimes(1);
  });

  it('recomputes when a tool name, description, or parameters change', () => {
    const parameters = {
      type: 'object',
      properties: { query: { type: 'string' } },
    } satisfies JsonSchema;
    nativeRequest(requestWith([tool('lookup', parameters, 'First')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(1);

    nativeRequest(requestWith([tool('lookup', parameters, 'Second')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(2);

    nativeRequest(
      requestWith([
        tool('lookup', { type: 'object', properties: { query: { type: 'number' } } }, 'Second'),
      ]),
      options
    );
    expect(nativeToolsMock).toHaveBeenCalledTimes(3);

    nativeRequest(requestWith([tool('other', parameters, 'Second')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(4);
  });

  it('expires entries after five minutes', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    nativeRequest(requestWith([tool('time')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    nativeRequest(requestWith([tool('time')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    nativeRequest(requestWith([tool('time')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(2);
  });

  it('keeps at most 128 entries and evicts the least recently used one', () => {
    for (let index = 0; index < 128; index += 1) {
      nativeRequest(requestWith([tool(`tool-${index}`)]), options);
    }
    expect(nativeToolsMock).toHaveBeenCalledTimes(128);

    nativeRequest(requestWith([tool('tool-0')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(128);

    nativeRequest(requestWith([tool('tool-128')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(129);

    nativeRequest(requestWith([tool('tool-0')]), options);
    nativeRequest(requestWith([tool('tool-128')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(129);

    nativeRequest(requestWith([tool('tool-1')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(130);
  });

  it('recomputes after the cache is explicitly cleared', () => {
    nativeRequest(requestWith([tool('time')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(1);

    clearNativeToolSchemaCache();
    nativeRequest(requestWith([tool('time')]), options);
    expect(nativeToolsMock).toHaveBeenCalledTimes(2);
  });
});
