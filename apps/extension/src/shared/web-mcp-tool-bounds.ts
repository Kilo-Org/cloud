import { z } from 'zod';
import type { WebMcpToolDescriptor } from './tab-debugger';

/**
 * How a page's WebMCP descriptor fields are read, and how large a definition
 * may be: every field is page-chosen, so nothing about it is trusted.
 */

const MAX_WEB_MCP_TITLE_LENGTH = 1000;
const MAX_WEB_MCP_DESCRIPTION_LENGTH = 10_000;
const MAX_WEB_MCP_SCHEMA_LENGTH = 50_000;
const MAX_WEB_MCP_SCHEMA_DEPTH = 32;
const MAX_WEB_MCP_SCHEMA_NODES = 5000;
export const MAX_WEB_MCP_NAME_LENGTH = 128;

const stringSchema = z.string();
const jsonRecordSchema = z.record(z.string(), z.unknown());

export const normalizeString = (value: unknown): string => {
  const result = stringSchema.safeParse(value);
  return result.success ? result.data : '';
};

export const normalizeInputSchema = (inputSchema: unknown): Record<string, unknown> | undefined => {
  let schema: unknown = inputSchema;

  const asString = stringSchema.safeParse(schema);
  if (asString.success) {
    try {
      schema = JSON.parse(asString.data) as unknown;
    } catch {
      return undefined;
    }
  }

  const asRecord = jsonRecordSchema.safeParse(schema);
  return asRecord.success ? asRecord.data : undefined;
};

/** Whether a page's schema is small and shallow enough to walk recursively; the check itself never recurses. */
const isSchemaWithinBounds = (schema: Record<string, unknown>): boolean => {
  const stack: { readonly depth: number; readonly value: unknown }[] = [
    { depth: 0, value: schema },
  ];
  let nodes = 1;
  let length = 0;
  /** Counts a string as the gateway receives it: a control character takes six characters there. */
  const fitsText = (text: string): boolean => {
    length += text.length > MAX_WEB_MCP_SCHEMA_LENGTH ? text.length : JSON.stringify(text).length;

    return length <= MAX_WEB_MCP_SCHEMA_LENGTH;
  };

  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { depth, value } = entry;

    if (depth > MAX_WEB_MCP_SCHEMA_DEPTH) {
      return false;
    }

    if (value instanceof Object) {
      for (const [key, child] of Object.entries(value)) {
        nodes += 1;

        if (nodes > MAX_WEB_MCP_SCHEMA_NODES || !fitsText(key)) {
          return false;
        }

        stack.push({ depth: depth + 1, value: child });
      }
    } else if (!fitsText(String(value))) {
      return false;
    }
  }

  return true;
};

/**
 * Reads and parses a page schema once, applying the raw-text length guard
 * before any JSON parse.
 */
const normalizeBoundedSchema = (inputSchema: unknown): Record<string, unknown> | undefined => {
  let schema: unknown = inputSchema;

  const asString = stringSchema.safeParse(schema);
  if (asString.success) {
    if (asString.data.length > MAX_WEB_MCP_SCHEMA_LENGTH) {
      return undefined;
    }

    try {
      schema = JSON.parse(asString.data) as unknown;
    } catch {
      return undefined;
    }
  }

  const asRecord = jsonRecordSchema.safeParse(schema);
  if (!asRecord.success) {
    return undefined;
  }

  // No call can run a tool whose schema cannot be read.
  return isSchemaWithinBounds(asRecord.data) ? asRecord.data : undefined;
};

export type WebMcpToolNormalization =
  | {
      readonly bounded: true;
      readonly description: string;
      readonly name: string;
      readonly schema: Record<string, unknown>;
      readonly title: string;
    }
  | { readonly bounded: false; readonly name: string };

/**
 * Normalizes each descriptor field once and reuses the bounded schema for both
 * the gateway definition and its signature. An invalid field leaves the rest
 * unread, matching the short-circuiting bounds check.
 */
export const normalizeBoundedWebMcpTool = (
  tool: WebMcpToolDescriptor,
  normalizedName: string = normalizeString(tool.name)
): WebMcpToolNormalization => {
  const name = normalizedName;
  if (name.length > MAX_WEB_MCP_NAME_LENGTH) {
    return { bounded: false, name };
  }

  const title = normalizeString(tool.title);
  if (title.length > MAX_WEB_MCP_TITLE_LENGTH) {
    return { bounded: false, name };
  }

  const description = normalizeString(tool.description);
  if (description.length > MAX_WEB_MCP_DESCRIPTION_LENGTH) {
    return { bounded: false, name };
  }

  const schema = normalizeBoundedSchema(tool.inputSchema);
  if (schema === undefined) {
    return { bounded: false, name };
  }

  return { bounded: true, description, name, schema, title };
};

/**
 * Whether a page's tool definition fits what one turn can carry. An oversized
 * one is left out whole: a shortened definition would no longer match the
 * signature the page's own copy is checked against.
 */
export const isBoundedWebMcpTool = (tool: WebMcpToolDescriptor): boolean =>
  normalizeBoundedWebMcpTool(tool).bounded;
