import { describe, expect, it } from 'vitest';
import workersPoolConfig from '../../vitest.config';

describe('the Workers test pool config', () => {
  it('keeps console calls out of vitest RPC, where an aborted Durable Object leaves a call unanswered', () => {
    // vitest waits for every pending RPC call before it ends a test file, with no timeout; see
    // the comment on the setting in vitest.config.ts.
    expect(workersPoolConfig.test?.disableConsoleIntercept).toBe(true);
  });

  it('disables fsModuleCache so fetchWarmModules does not exceed the workerd WebSocket message limit', () => {
    // Vitest 5 enables fsModuleCache by default, and @cloudflare/vitest-plugin inlines all warm
    // cached modules into one WebSocket reply to workerd; see the comment in vitest.config.ts.
    expect(workersPoolConfig.test?.fsModuleCache).toBe(false);
  });
});
