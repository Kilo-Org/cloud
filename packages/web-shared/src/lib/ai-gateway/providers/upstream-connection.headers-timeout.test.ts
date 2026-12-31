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

import {
  clearUpstreamConnectionCache,
  UPSTREAM_HEADERS_TIMEOUT_MS,
  upstreamDispatcherFor,
} from './upstream-connection';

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
  it('caps header waits well below undici’s 300s default', () => {
    expect(UPSTREAM_HEADERS_TIMEOUT_MS).toBe(90_000);
    expect(UPSTREAM_HEADERS_TIMEOUT_MS).toBeLessThan(300_000);
  });

  it('applies the bounded headers timeout to the default host agent', () => {
    upstreamDispatcherFor('pinned.example', [PUBLIC_IPV4], checkExpiry());

    expect(agentOptions).toEqual([
      expect.objectContaining({ headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS, connections: 64 }),
    ]);
  });

  it.each(['platform-primary', 'platform-secondary'] as const)(
    'applies the bounded headers timeout to the %s platform pool',
    tier => {
      upstreamDispatcherFor(
        'platform.example',
        [PUBLIC_IPV4],
        checkExpiry(),
        tier,
        'https://platform.example'
      );

      expect(poolOptions).toEqual([
        expect.objectContaining({ headersTimeout: UPSTREAM_HEADERS_TIMEOUT_MS }),
      ]);
    }
  );
});
