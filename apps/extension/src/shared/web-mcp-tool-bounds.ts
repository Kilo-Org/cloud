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
const isBoundedSchema = (inputSchema: unknown): boolean => {
  if (normalizeString(inputSchema).length > MAX_WEB_MCP_SCHEMA_LENGTH) {
    return false;
  }

  const stack: { readonly depth: number; readonly value: unknown }[] = [
    { depth: 0, value: normalizeInputSchema(inputSchema) },
  ];
  let nodes = 0;
  let length = 0;

  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { depth, value } = entry;

    nodes += 1;

    if (nodes > MAX_WEB_MCP_SCHEMA_NODES || depth > MAX_WEB_MCP_SCHEMA_DEPTH) {
      return false;
    }

    if (value instanceof Object) {
      for (const [key, child] of Object.entries(value)) {
        length += key.length;
        stack.push({ depth: depth + 1, value: child });
      }
    } else {
      length += String(value).length;
    }

    if (length > MAX_WEB_MCP_SCHEMA_LENGTH) {
      return false;
    }
  }

  return true;
};

/**
 * Whether a page's tool definition fits what one turn can carry. An oversized
 * one is left out whole: a shortened definition would no longer match the
 * signature the page's own copy is checked against.
 */
export const isBoundedWebMcpTool = (tool: WebMcpToolDescriptor): boolean =>
  normalizeString(tool.name).length <= MAX_WEB_MCP_NAME_LENGTH &&
  normalizeString(tool.title).length <= MAX_WEB_MCP_TITLE_LENGTH &&
  normalizeString(tool.description).length <= MAX_WEB_MCP_DESCRIPTION_LENGTH &&
  isBoundedSchema(tool.inputSchema);
