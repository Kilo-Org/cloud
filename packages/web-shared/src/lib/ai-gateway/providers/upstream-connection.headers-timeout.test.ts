import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import type * as UndiciModule from 'undici';

jest.mock('undici', () => {
  const actual = jest.requireActual<typeof UndiciModule>('undici');
  const agentOptions: unknown[] = [];
  const poolOptions: unknown[] = [];
  return {
    ...actual,
    Agent: class extends actual.Agent {
      constructor(options: ConstructorParameters<typeof actual.Agent>[0]) {
        super(options);
        agentOptions.push(options);
      }
    },
    Pool: class extends actual.Pool {
      constructor(
        url: ConstructorParameters<typeof actual.Pool>[0],
        options?: ConstructorParameters<typeof actual.Pool>[1]
      ) {
        super(url, options);
        poolOptions.push(options);
      }
    },
    __mockAgentOptions: agentOptions,
    __mockPoolOptions: poolOptions,
  };
});

import { clearUpstreamConnectionCache, upstreamDispatcherFor } from './upstream-connection';

const { __mockAgentOptions: agentOptions, __mockPoolOptions: poolOptions } = jest.requireMock<{
  __mockAgentOptions: unknown[];
  __mockPoolOptions: unknown[];
}>('undici');
const PUBLIC_IPV4 = '104.18.2.115';

function checkExpiry(): number {
  return Date.now() + 60_000;
}

beforeEach(() => {
  clearUpstreamConnectionCache();
  agentOptions.length = 0;
  poolOptions.length = 0;
});

afterEach(() => {
  clearUpstreamConnectionCache();
});

describe('upstream connection header timeout', () => {
  it('leaves undici’s 300s default headers timeout on the default host agent', () => {
    upstreamDispatcherFor('pinned.example', [PUBLIC_IPV4], checkExpiry());

    expect(agentOptions).toEqual([expect.objectContaining({ connections: 64 })]);
    expect(agentOptions[0]).not.toHaveProperty('headersTimeout');
  });

  it.each(['platform-primary', 'platform-secondary'] as const)(
    'leaves undici’s 300s default headers timeout on the %s platform pool',
    tier => {
      upstreamDispatcherFor(
        'platform.example',
        [PUBLIC_IPV4],
        checkExpiry(),
        tier,
        'https://platform.example'
      );

      expect(poolOptions).toHaveLength(1);
      expect(poolOptions[0]).not.toHaveProperty('headersTimeout');
    }
  );
});
