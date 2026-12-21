import { describe, expect, it } from 'vitest';
import workersPoolConfig from '../../vitest.config';

describe('the Workers test pool config', () => {
  it('keeps console calls out of vitest RPC, where an aborted Durable Object leaves a call unanswered', () => {
    // vitest waits for every pending RPC call before it ends a test file, with no timeout; see
    // the comment on the setting in vitest.config.ts.
    expect(workersPoolConfig.test?.disableConsoleIntercept).toBe(true);
  });

  it('caps concurrent Workers test files so cold Durable Object calls stay within their deadline', () => {
    // Each file starts its own workerd process and cold signer/feed objects generate keys on
    // first use; more than two concurrent runtimes can starve one past its call deadline.
    const maxWorkers = workersPoolConfig.test?.maxWorkers;
    expect(typeof maxWorkers).toBe('number');
    expect(maxWorkers).toBeGreaterThanOrEqual(1);
    expect(maxWorkers).toBeLessThanOrEqual(2);
  });

  it('does not enable the persistent module cache that inlines a warm import graph into one message', () => {
    expect(workersPoolConfig.test?.fsModuleCache).toBe(false);
  });
});
