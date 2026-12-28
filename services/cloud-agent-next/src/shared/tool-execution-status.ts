import { z } from 'zod';

/**
 * The execution states a tool part moves through, in lifecycle order:
 * pending, running, completed, error.
 */
export const TOOL_EXECUTION_STATUSES = ['pending', 'running', 'completed', 'error'] as const;

export type ToolExecutionStatus = (typeof TOOL_EXECUTION_STATUSES)[number];

export const toolExecutionStatusSchema = z.enum(TOOL_EXECUTION_STATUSES);

export function isToolExecutionStatus(value: unknown): value is ToolExecutionStatus {
  return typeof value === 'string' && TOOL_EXECUTION_STATUSES.some(status => status === value);
}
