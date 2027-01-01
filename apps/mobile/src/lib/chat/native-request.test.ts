import { type ModelRequest, type ToolDefinition } from '@kilocode/harness-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import identityVectorsDocument from '../../../modules/kilo-apple-model/request-identity-vectors.json';
import {
  clearNativeToolSchemaCache,
  NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES,
  NATIVE_TOOL_SCHEMA_CACHE_MAX_KEY_LENGTH,
  NATIVE_TOOL_SCHEMA_CACHE_TTL_MS,
  nativeRequest,
  type NativeRequest,
  nativeRequestAccounting,
} from './native-request';
import type * as NativeToolSchema from './native-tool-schema';
import { nativeTools } from './native-tool-schema';
import { offeredTools } from './offered-tools';

const nativeToolsSpy = vi.hoisted(() => vi.fn());
vi.mock('./native-tool-schema', async importOriginal => {
  const actual = await importOriginal<typeof NativeToolSchema>();
  return {
    ...actual,
    nativeTools: (...args: Parameters<typeof actual.nativeTools>) => {
      nativeToolsSpy(...args);
      return actual.nativeTools(...args);
    },
  };
});

const options = { id: 'request-1', ceiling: 0, tools: true, images: false };

function requestWith(tools: readonly ToolDefinition[] | undefined): ModelRequest {
  return {
    model: 'system',
    maxTokens: 1024,
    cacheKey: 'chat',
    ...(tools === undefined ? {} : { tools }),
    prompt: {
      system: [{ text: 'Be brief.', cache: false }],
      messages: [{ role: 'user', cache: false, parts: [{ kind: 'text', text: 'Hi' }] }],
    },
  };
}

function simpleTool(name: string, description = `Runs ${name}`): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: 'object', properties: {} },
  };
}

/** A fresh harness wrapper each call: only the wait default changes. */
function offeredWithWait(waitDefault: boolean): ToolDefinition {
  return {
    name: 'lookup',
    description: 'Looks something up',
    parameters: {
      type: 'object',
      properties: {
        wait: { type: 'boolean', default: waitDefault },
        query: { type: 'string', description: 'What to find' },
      },
      required: ['query'],
    },
  };
}

const UNSUPPORTED_TOOL: ToolDefinition = {
  name: 'merge',
  description: 'Needs a union',
  parameters: {
    type: 'object',
    properties: { value: { anyOf: [{ type: 'string' }, { type: 'number' }] } },
    required: ['value'],
  },
};

beforeEach(() => {
  clearNativeToolSchemaCache();
  nativeToolsSpy.mockClear();
  vi.useRealTimers();
});

type IdentityVector = {
  readonly name: string;
  readonly system?: string;
  readonly tools?: readonly {
    readonly name?: string;
    readonly description?: string;
    readonly parameters?: string;
  }[];
  readonly messages?: readonly {
    readonly role?: string;
    readonly text?: string;
    readonly images?: readonly { readonly media?: string; readonly data?: string }[];
    readonly calls?: readonly {
      readonly id?: string;
      readonly name?: string;
      readonly arguments?: string;
    }[];
    readonly callId?: string;
    readonly name?: string;
  }[];
  readonly identity: string;
};

const identityVectors = (identityVectorsDocument as { readonly vectors: readonly IdentityVector[] })
  .vectors;

function vectorRequest(vector: IdentityVector): NativeRequest {
  const messages = (vector.messages ?? []).map(message => {
    const result: Record<string, unknown> = { role: message.role ?? '' };
    if ('text' in message) {
      result.text = message.text ?? '';
    }
    if ('images' in message) {
      result.images = (message.images ?? []).map(image => ({
        media: image.media ?? '',
        data: image.data ?? '',
      }));
    }
    if ('calls' in message) {
      result.calls = (message.calls ?? []).map(call => ({
        id: call.id ?? '',
        name: call.name ?? '',
        arguments: call.arguments ?? '',
      }));
    }
    if ('callId' in message) {
      result.callId = message.callId ?? '';
    }
    if ('name' in message) {
      result.name = message.name ?? '';
    }
    return result;
  });
  return {
    id: vector.name,
    system: vector.system ?? '',
    maxTokens: 1000,
    ...('tools' in vector
      ? {
          tools: (vector.tools ?? []).map(tool => ({
            name: tool.name ?? '',
            description: tool.description ?? '',
            parameters: tool.parameters ?? '',
          })),
        }
      : {}),
    messages: messages as unknown as NativeRequest['messages'],
  };
}

describe('the native request identity', () => {
  it('matches every shared request identity vector', () => {
    const identities = new Map<string, string>();
    for (const vector of identityVectors) {
      const identity = nativeRequestAccounting(vectorRequest(vector));
      expect(identity).toMatch(/^[0-9a-f]{16}$/);
      expect(identity).toBe(vector.identity);
      identities.set(vector.name, identity);
    }
    expect(identityVectors.length).toBeGreaterThan(0);
    expect(identities.get('canonical')).toBe('a2e4cec8fa2ef9a0');
    expect(identities.get('empty-omitted')).toBe(identities.get('empty-explicit'));
    expect(identities.get('message-optionals-omitted')).toBe(
      identities.get('message-optionals-explicit')
    );
    expect(identities.get('sensitivity-system')).not.toBe(identities.get('canonical'));
    expect(identities.get('sensitivity-tool-parameters')).not.toBe(identities.get('canonical'));
    expect(identities.get('sensitivity-message-text')).not.toBe(identities.get('canonical'));

    const distinct = [
      'canonical',
      'empty-omitted',
      'message-optionals-omitted',
      'unicode-scalars',
      'images-and-multiple-calls',
      'sensitivity-system',
      'sensitivity-tool-parameters',
      'sensitivity-message-text',
    ].map(name => identities.get(name));
    expect(new Set(distinct).size).toBe(distinct.length);
  });
});

describe('the converted native tool schema cache', () => {
  it('returns the same tools and tools-field omission as the uncached conversion', () => {
    const valid: ToolDefinition = {
      name: 'lookup',
      description: 'Looks something up',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to find' } },
        required: ['query'],
      },
    };
    const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const mixed = nativeRequest(requestWith([valid, UNSUPPORTED_TOOL]), options);
      expect(mixed.tools?.map(tool => tool.name)).toEqual(['lookup']);

      clearNativeToolSchemaCache();
      expect(mixed.tools).toEqual(nativeTools(offeredTools([valid, UNSUPPORTED_TOOL])).tools);

      clearNativeToolSchemaCache();
      const onlyUnsupported = nativeRequest(requestWith([UNSUPPORTED_TOOL]), options);
      expect(onlyUnsupported).not.toHaveProperty('tools');
    } finally {
      quiet.mockRestore();
    }
  });

  it('sends no tools and converts nothing when tools are false, undefined, or empty', () => {
    const off = nativeRequest(requestWith([simpleTool('lookup')]), { ...options, tools: false });
    const absent = nativeRequest(requestWith(undefined), options);
    const empty = nativeRequest(requestWith([]), options);

    expect(off).not.toHaveProperty('tools');
    expect(absent).not.toHaveProperty('tools');
    expect(empty).not.toHaveProperty('tools');
    expect(nativeToolsSpy).not.toHaveBeenCalled();
  });

  it('reuses converted schemas across requests and freshly wrapped offered tools', () => {
    const first = nativeRequest(requestWith([offeredWithWait(true)]), options);
    const converted = nativeToolsSpy.mock.calls.length;
    expect(converted).toBeGreaterThan(0);
    expect(first.tools?.[0]?.name).toBe('lookup');

    const second = nativeRequest(requestWith([offeredWithWait(false)]), options);

    expect(nativeToolsSpy.mock.calls.length).toBe(converted);
    expect(second.tools).toEqual(first.tools);
  });

  it('misses when any offered definition detail differs or is mutated in place', () => {
    const base = (): ToolDefinition => ({
      name: 'search',
      description: 'Searches',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'integer' },
          filter: { type: 'object', properties: { wait: { type: 'string' } } },
        },
        required: ['query'],
      },
    });
    const variants: ToolDefinition[] = [
      { ...base(), name: 'lookup' },
      { ...base(), description: 'Searches differently' },
      {
        ...base(),
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer' },
            filter: { type: 'object', properties: { wait: { type: 'string' } } },
          },
          required: ['query', 'limit'],
        },
      },
      {
        ...base(),
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'integer' },
            query: { type: 'string' },
            filter: { type: 'object', properties: { wait: { type: 'string' } } },
          },
          required: ['query'],
        },
      },
      {
        ...base(),
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string' },
            limit: { type: 'integer' },
            filter: { type: 'object', properties: { wait: { type: 'integer' } } },
          },
          required: ['query'],
        },
      },
    ];

    const all = [base(), ...variants];
    for (const tool of all) {
      nativeRequest(requestWith([tool]), options);
    }
    const afterFirstPass = nativeToolsSpy.mock.calls.length;
    expect(afterFirstPass).toBe(all.length);

    for (const tool of all) {
      nativeRequest(requestWith([tool]), options);
    }
    expect(nativeToolsSpy.mock.calls.length).toBe(afterFirstPass);

    const mutable = base();
    nativeRequest(requestWith([mutable]), options);
    const beforeMutation = nativeToolsSpy.mock.calls.length;
    const properties = mutable.parameters.properties as Record<string, unknown>;
    properties.query = { type: 'integer' };
    nativeRequest(requestWith([mutable]), options);
    expect(nativeToolsSpy.mock.calls.length).toBe(beforeMutation + 1);
  });

  it('negatively caches omitted tools and logs their omission only once', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const first = nativeRequest(requestWith([UNSUPPORTED_TOOL]), options);
      expect(first).not.toHaveProperty('tools');
      expect(nativeToolsSpy).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);

      const second = nativeRequest(requestWith([UNSUPPORTED_TOOL]), options);
      expect(second).not.toHaveProperty('tools');
      expect(nativeToolsSpy).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('expires entries after the TTL', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const tool = simpleTool('lookup');

    nativeRequest(requestWith([tool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(NATIVE_TOOL_SCHEMA_CACHE_TTL_MS - 1);
    nativeRequest(requestWith([tool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2);
    nativeRequest(requestWith([tool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('evicts the least recently used entry at the size bound', () => {
    const tools = Array.from({ length: NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES }, (_, index) =>
      simpleTool(`tool-${index}`)
    );
    const [first, second] = tools;
    if (first === undefined || second === undefined) {
      throw new Error('the cache bound must leave two tools to check');
    }

    nativeRequest(requestWith(tools), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES);

    nativeRequest(requestWith([first]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES);

    nativeRequest(
      requestWith([simpleTool(`tool-${NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES}`)]),
      options
    );
    expect(nativeToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES + 1);

    nativeRequest(requestWith([first]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES + 1);

    nativeRequest(requestWith([second]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES + 2);
  });

  it('drops every cached schema on explicit invalidation', () => {
    const tool = simpleTool('lookup');

    nativeRequest(requestWith([tool]), options);
    nativeRequest(requestWith([tool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(1);

    clearNativeToolSchemaCache();
    nativeRequest(requestWith([tool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(2);
  });

  it('does not cache oversized keys or non-serializable schemas', () => {
    const oversized = simpleTool('huge', 'x'.repeat(NATIVE_TOOL_SCHEMA_CACHE_MAX_KEY_LENGTH));
    const firstHuge = nativeRequest(requestWith([oversized]), options);
    const secondHuge = nativeRequest(requestWith([oversized]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(2);
    expect(secondHuge.tools).toEqual(firstHuge.tools);
    expect(firstHuge.tools?.[0]?.name).toBe('huge');

    const circular: Record<string, unknown> = { type: 'object', properties: {} };
    circular.self = circular;
    const circularTool: ToolDefinition = {
      name: 'circular',
      description: 'Circular schema',
      parameters: circular as unknown as ToolDefinition['parameters'],
    };
    const firstCircular = nativeRequest(requestWith([circularTool]), options);
    const secondCircular = nativeRequest(requestWith([circularTool]), options);
    expect(nativeToolsSpy).toHaveBeenCalledTimes(4);
    expect(secondCircular.tools).toEqual(firstCircular.tools);
    expect(firstCircular.tools?.[0]?.name).toBe('circular');
  });
});
