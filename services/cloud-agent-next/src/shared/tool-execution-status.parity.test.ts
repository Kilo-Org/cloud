import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TOOL_EXECUTION_STATUSES,
  isToolExecutionStatus,
  toolExecutionStatusSchema,
} from './tool-execution-status.js';

describe('tool execution status mirror parity', () => {
  it('keeps the isolated wrapper mirror identical to its canonical package owner', () => {
    const canonical = readFileSync(
      new URL(
        '../../../../packages/session-ingest-contracts/src/tool-execution-status.ts',
        import.meta.url
      ),
      'utf8'
    );
    const standalone = readFileSync(new URL('./tool-execution-status.ts', import.meta.url), 'utf8');
    expect(standalone).toBe(canonical);
  });

  it('accepts exactly the canonical statuses and rejects unknown values', () => {
    expect(TOOL_EXECUTION_STATUSES).toEqual(['pending', 'running', 'completed', 'error']);
    for (const status of TOOL_EXECUTION_STATUSES) {
      expect(isToolExecutionStatus(status)).toBe(true);
      expect(toolExecutionStatusSchema.parse(status)).toBe(status);
    }
    for (const value of ['queued', 'streaming', '', null, 1]) {
      expect(isToolExecutionStatus(value)).toBe(false);
      expect(toolExecutionStatusSchema.safeParse(value).success).toBe(false);
    }
  });
});
