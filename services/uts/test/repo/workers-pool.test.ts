import { describe, expect, it } from 'vitest';
import workersPoolConfig from '../../vitest.config';

describe('the Workers test pool config', () => {
  it('keeps console calls out of vitest RPC, where an aborted Durable Object leaves a call unanswered', () => {
    // vitest waits for every pending RPC call before it ends a test file, with no timeout; see
    // the comment on the setting in vitest.config.ts.
    expect(workersPoolConfig.test?.disableConsoleIntercept).toBe(true);
  });

  it('keeps the disk module cache off so a shard worker does not exceed workerd message frames', () => {
    // A warm-module snapshot of every cached module is sent in one WebSocket message; see the
    // comment on the setting in vitest.config.ts.
    expect(workersPoolConfig.test?.fsModuleCache).toBe(false);
  });

  it('bounds concurrent test workers in a shard', () => {
    const maxWorkers = workersPoolConfig.test?.maxWorkers;
    expect(typeof maxWorkers).toBe('number');
    expect(Number(maxWorkers)).toBeGreaterThan(0);
    expect(Number(maxWorkers)).toBeLessThanOrEqual(4);
  });
});
