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

/** Whether a parsed schema is small and shallow enough to walk recursively. */
const isBoundedSchema = (schema: Record<string, unknown>): boolean => {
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

/** Parses a page schema once and returns it only when it fits the definition bounds. */
const parseBoundedInputSchema = (inputSchema: unknown): Record<string, unknown> | undefined => {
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
  return asRecord.success && isBoundedSchema(asRecord.data) ? asRecord.data : undefined;
};

export interface NormalizedWebMcpTool {
  readonly description: string;
  readonly inputSchema: Record<string, unknown> | undefined;
  readonly name: string;
  readonly origin: string;
  readonly title: string;
}

/**
 * Reads and normalizes every page-chosen descriptor field once. `inputSchema`
 * is only returned when the whole definition fits what one turn can carry.
 */
export const normalizeWebMcpTool = (
  tool: WebMcpToolDescriptor,
  normalizedName?: string
): NormalizedWebMcpTool => {
  const name = normalizedName ?? normalizeString(tool.name);
  const title = normalizeString(tool.title);
  const description = normalizeString(tool.description);
  const origin = normalizeString(tool.origin);
  const fitsFields =
    name.length <= MAX_WEB_MCP_NAME_LENGTH &&
    title.length <= MAX_WEB_MCP_TITLE_LENGTH &&
    description.length <= MAX_WEB_MCP_DESCRIPTION_LENGTH;

  return {
    description,
    inputSchema: fitsFields ? parseBoundedInputSchema(tool.inputSchema) : undefined,
    name,
    origin,
    title,
  };
};

/**
 * Whether a page's tool definition fits what one turn can carry. An oversized
 * one is left out whole: a shortened definition would no longer match the
 * signature the page's own copy is checked against.
 */
export const isBoundedWebMcpTool = (tool: WebMcpToolDescriptor): boolean =>
  normalizeWebMcpTool(tool).inputSchema !== undefined;
