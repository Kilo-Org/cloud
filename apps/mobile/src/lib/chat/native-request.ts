/* eslint-disable no-bitwise -- the request identity uses a 32-bit digest matching the native module */
import { type ModelRequest, type ToolDefinition } from '@kilocode/harness-sdk';

import { type NativeTool, nativeTools } from './native-tool-schema';
import { offeredTools } from './offered-tools';
import {
  REQUEST_IDENTITY_HASH_ALT,
  REQUEST_IDENTITY_HASH_MIX_ADDEND,
  REQUEST_IDENTITY_HASH_OFFSET,
  REQUEST_IDENTITY_HASH_PRIME,
  REQUEST_IDENTITY_WORD_HEX_WIDTH,
} from './request-identity-contract';

/** How long a converted tool schema stays reusable. */
export const NATIVE_TOOL_SCHEMA_CACHE_TTL_MS = 5 * 60_000;
/** The most converted tool schemas kept before the least recently used is evicted. */
export const NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES = 128;
/** Keys longer than this are not cached, so an oversized schema cannot grow memory. */
export const NATIVE_TOOL_SCHEMA_CACHE_MAX_KEY_LENGTH = 32 * 1024;

type ToolSchemaCacheEntry = {
  readonly tool: NativeTool | undefined;
  readonly storedAt: number;
};

const toolSchemaCache = new Map<string, ToolSchemaCacheEntry>();

/** Drops every cached converted tool schema. */
export function clearNativeToolSchemaCache(): void {
  toolSchemaCache.clear();
}

function toolSchemaKey(tool: ToolDefinition): string | undefined {
  try {
    const key = JSON.stringify([tool.name, tool.description, tool.parameters]);
    return key.length > NATIVE_TOOL_SCHEMA_CACHE_MAX_KEY_LENGTH ? undefined : key;
  } catch {
    return undefined;
  }
}

/**
 * One tool's native conversion, memoized against its offered definition.
 *
 * A tool that Foundation Models cannot take is cached as `undefined` too, so
 * its omission is not parsed and logged again on every request.
 */
function cachedNativeTool(tool: ToolDefinition): NativeTool | undefined {
  const key = toolSchemaKey(tool);
  if (key === undefined) {
    return nativeTools([tool]).tools[0];
  }
  const now = Date.now();
  const entry = toolSchemaCache.get(key);
  if (entry !== undefined) {
    if (now - entry.storedAt >= NATIVE_TOOL_SCHEMA_CACHE_TTL_MS) {
      toolSchemaCache.delete(key);
    } else {
      // A hit refreshes recency, so eviction drops the least recently used schema.
      toolSchemaCache.delete(key);
      toolSchemaCache.set(key, entry);
      return entry.tool;
    }
  }
  const toolSchema = nativeTools([tool]).tools[0];
  toolSchemaCache.delete(key);
  toolSchemaCache.set(key, { tool: toolSchema, storedAt: now });
  while (toolSchemaCache.size > NATIVE_TOOL_SCHEMA_CACHE_MAX_ENTRIES) {
    const oldest = toolSchemaCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    toolSchemaCache.delete(oldest);
  }
  return toolSchema;
}

function convertedNativeTools(tools: readonly ToolDefinition[]): readonly NativeTool[] {
  return tools.flatMap(tool => {
    const converted = cachedNativeTool(tool);
    return converted === undefined ? [] : [converted];
  });
}

/**
 * What a model gets in place of an image over its per-request limit. The
 * newest images are the ones sent, and the model is told an older one was there.
 */
export const IMAGE_NOT_SENT =
  '[An image was shared here. This model reads only the most recent images, so it is not sent.]';

/** A base64 image and its media type, as the harness prompt carries it. */
type NativeImage = { readonly media: string; readonly data: string };

export type NativeToolCall = {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
};

/**
 * One transcript entry. The text roles reach every provider. The tool roles
 * reach only a provider that runs tools, and each output names its call. The
 * images reach only a provider that reads them.
 */
type NativeMessage =
  | {
      readonly role: 'user' | 'assistant';
      readonly text: string;
      /** Present only for a model that reads images. */
      readonly images?: readonly NativeImage[];
    }
  | { readonly role: 'toolCalls'; readonly calls: readonly NativeToolCall[] }
  | {
      readonly role: 'toolOutput';
      readonly callId: string;
      readonly name: string;
      readonly text: string;
    };

/** What the Apple and Android inference modules receive for one generation. */
export type NativeRequest = {
  readonly id: string;
  readonly system: string;
  readonly messages: readonly NativeMessage[];
  readonly maxTokens: number;
  readonly tools?: readonly NativeTool[];
};

export type NativeToolResult = {
  readonly callId: string;
  readonly body: string;
  /**
   * Optional request identity sent with a resumed round so native accounting
   * can verify the input being counted.
   */
  readonly accounting?: string;
};

/**
 * A stable identity for the native request input. Native and JavaScript
 * compute the same digest from the same canonical fields, so a resumed round
 * can prove its request matches the transcript being counted instead of
 * trusting an entry count.
 */
export function nativeRequestAccounting(native: NativeRequest): string {
  let low = REQUEST_IDENTITY_HASH_OFFSET;
  let high = (REQUEST_IDENTITY_HASH_OFFSET ^ REQUEST_IDENTITY_HASH_ALT) >>> 0;
  const mix = (value: number): void => {
    const v = value >>> 0;
    low = Math.imul(low ^ v, REQUEST_IDENTITY_HASH_PRIME) >>> 0;
    high =
      Math.imul(
        high ^ ((v + REQUEST_IDENTITY_HASH_MIX_ADDEND) >>> 0),
        REQUEST_IDENTITY_HASH_PRIME
      ) >>> 0;
  };
  const feedString = (value = ''): void => {
    const text = value;
    let count = 0;
    for (let index = 0; index < text.length;) {
      // Advance by a full scalar, matching Swift's unicodeScalars.
      const codePoint = text.codePointAt(index) ?? 0;
      index += codePoint > 65535 ? 2 : 1;
      count += 1;
    }
    mix(count);
    for (const scalar of text) {
      mix(scalar.codePointAt(0) ?? 0);
    }
  };
  const hex = (value: number): string =>
    (value >>> 0).toString(16).padStart(REQUEST_IDENTITY_WORD_HEX_WIDTH, '0');

  feedString(native.system);
  const tools = native.tools ?? [];
  mix(tools.length);
  for (const tool of tools) {
    feedString(tool.name);
    feedString(tool.description);
    feedString(tool.parameters);
  }
  mix(native.messages.length);
  for (const message of native.messages) {
    feedString(message.role);
    feedString('text' in message ? message.text : '');
    const images = 'images' in message ? (message.images ?? []) : [];
    mix(images.length);
    for (const image of images) {
      feedString(image.media);
      feedString(image.data);
    }
    const calls = 'calls' in message ? message.calls : [];
    mix(calls.length);
    for (const call of calls) {
      feedString(call.id);
      feedString(call.name);
      feedString(call.arguments);
    }
    feedString('callId' in message ? message.callId : '');
    feedString('name' in message ? message.name : '');
  }
  return hex(low) + hex(high);
}

/**
 * The provider's counted input tokens for a tool round, accepted only when its
 * request identity matches the input this round is counting. A legacy module
 * without an identity can only vouch for the first round.
 */
export function matchingToolRoundInputTokens(
  event: { readonly inputTokens?: number; readonly inputKey?: string },
  accountedKey: () => string,
  resumed: boolean
): number | undefined {
  const count = event.inputTokens;
  if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
    return undefined;
  }
  if (event.inputKey === undefined) {
    return resumed ? undefined : count;
  }
  return event.inputKey === accountedKey() ? count : undefined;
}

/** Attaches the request identity to the first resumed result, keeping older shapes intact. */
export function withRequestAccounting(
  results: readonly NativeToolResult[],
  accounting: string
): readonly NativeToolResult[] {
  return results.map((result, index) => (index === 0 ? { ...result, accounting } : result));
}

type RequestOptions = {
  readonly id: string;
  /** The provider's output ceiling; zero when it reports none. */
  readonly ceiling: number;
  /** Whether the provider runs the tool loop. */
  readonly tools: boolean;
  /** Whether the provider reads image parts. */
  readonly images: boolean;
  /** The most images one request can carry. Absent means no fixed limit. */
  readonly maxImages?: number;
};

/**
 * The transcript a system model reads. Reasoning never reaches it. Images reach
 * a model that reads them, and the newest take the model's image limit. Tool
 * calls and results reach only a model that runs tools, and then only in pairs:
 * a call with no result, or a result with no call, is left out.
 */
export function nativeRequest(request: ModelRequest, options: RequestOptions): NativeRequest {
  const { id, ceiling, tools, images: readsImages, maxImages } = options;
  const answered = new Set(
    request.prompt.messages.flatMap(message =>
      message.parts.flatMap(part => (part.kind === 'toolResult' ? [part.callId] : []))
    )
  );
  // The name of each call by its id, for the output that answers it.
  const names = new Map<string, string>();
  if (tools) {
    for (const message of request.prompt.messages) {
      for (const part of message.parts) {
        if (part.kind === 'toolCall' && answered.has(part.callId)) {
          names.set(part.callId, part.name);
        }
      }
    }
  }
  const offered = readsImages
    ? request.prompt.messages.flatMap(message =>
        message.role === 'user'
          ? message.parts.flatMap(part => (part.kind === 'image' ? [part] : []))
          : []
      )
    : [];
  const sent =
    maxImages === undefined
      ? new Set(offered)
      : new Set(offered.slice(Math.max(0, offered.length - maxImages)));

  const messages: NativeMessage[] = [];
  for (const message of request.prompt.messages) {
    if (tools) {
      for (const part of message.parts) {
        const name = part.kind === 'toolResult' ? names.get(part.callId) : undefined;
        if (part.kind === 'toolResult' && name !== undefined) {
          messages.push({ role: 'toolOutput', callId: part.callId, name, text: part.body });
        }
      }
    }
    const texts: string[] = [];
    const images: NativeImage[] = [];
    for (const part of message.parts) {
      if (part.kind === 'text') {
        texts.push(part.text);
      } else if (part.kind === 'image' && readsImages && message.role === 'user') {
        if (sent.has(part)) {
          images.push({ media: part.media, data: part.data });
        } else {
          texts.push(IMAGE_NOT_SENT);
        }
      }
    }
    const text = texts.join('\n\n');
    if (images.length > 0) {
      // An image-only question is still a question.
      messages.push({ role: message.role, text, images });
    } else if (text !== '') {
      messages.push({ role: message.role, text });
    }
    const calls = (tools ? message.parts : []).flatMap(part =>
      part.kind === 'toolCall' && answered.has(part.callId)
        ? [{ id: part.callId, name: part.name, arguments: part.arguments }]
        : []
    );
    if (calls.length > 0) {
      messages.push({ role: 'toolCalls', calls });
    }
  }
  const toolSchemas =
    tools && request.tools !== undefined ? convertedNativeTools(offeredTools(request.tools)) : [];
  return {
    id,
    system: request.prompt.system.map(block => block.text).join('\n\n'),
    messages,
    maxTokens: ceiling > 0 ? Math.min(request.maxTokens, ceiling) : request.maxTokens,
    ...(toolSchemas.length > 0 ? { tools: toolSchemas } : {}),
  };
}

/** The results when the request ends on them alone: the harness answering a tool round. */
export function resultsOf(request: ModelRequest): NativeToolResult[] | undefined {
  const last = request.prompt.messages.at(-1);
  const results = (last?.parts ?? []).flatMap(part =>
    part.kind === 'toolResult' ? [{ callId: part.callId, body: part.body }] : []
  );
  return last?.role === 'user' && results.length > 0 && results.length === last.parts.length
    ? results
    : undefined;
}
