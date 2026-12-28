import { parse, type ParseError } from 'jsonc-parser';
import { expect, it } from 'vitest';

import {
  RATE_LIMIT_BLOCK_REQUESTS,
  RATE_LIMIT_PERIOD_MS,
  RATE_LIMIT_POLICIES,
  RATE_LIMIT_RETRY_AFTER,
  RATE_LIMIT_SESSION_REQUESTS,
} from '../src/rate-limit';
import wrangler from '../wrangler.jsonc?raw';
import wranglerTest from '../wrangler.test.jsonc?raw';

type RateLimitBinding = {
  name: string;
  namespace_id: string;
  simple: { limit: number; period: number };
};
type RateLimitConfig = { ratelimits?: RateLimitBinding[] };
type Config = RateLimitConfig & { env?: { local?: RateLimitConfig } };

function parseConfig(source: string): { config: Config; errors: ParseError[] } {
  const errors: ParseError[] = [];
  const config = parse(source, errors, { allowTrailingComma: true }) as Config;
  return { config, errors };
}

function policy(config: RateLimitConfig | undefined) {
  return config?.ratelimits?.map(({ name, simple }) => ({
    name,
    limit: simple.limit,
    period: simple.period,
  }));
}

const production = parseConfig(wrangler);
const testConfig = parseConfig(wranglerTest);
const configs = [
  { name: 'wrangler.jsonc', parsed: production, select: (config: Config) => config },
  {
    name: 'wrangler.jsonc local env',
    parsed: production,
    select: (config: Config) => config.env?.local,
  },
  { name: 'wrangler.test.jsonc', parsed: testConfig, select: (config: Config) => config },
];

it.each(configs)(
  '$name parses and binds all five policies matching the runtime table',
  ({ name, parsed, select }) => {
    expect(parsed.errors, `${name} must parse without JSONC errors`).toEqual([]);
    expect(policy(select(parsed.config))).toEqual(RATE_LIMIT_POLICIES);
  }
);

it('derives shared runtime limits from the canonical policy table', () => {
  expect(RATE_LIMIT_POLICIES).toHaveLength(5);
  expect(RATE_LIMIT_PERIOD_MS).toBe(60_000);
  expect(RATE_LIMIT_RETRY_AFTER).toBe(String(RATE_LIMIT_PERIOD_MS / 1000));
  for (const entry of RATE_LIMIT_POLICIES) {
    expect(entry.period).toBe(RATE_LIMIT_PERIOD_MS / 1000);
  }
  const request = RATE_LIMIT_POLICIES.find(({ name }) => name === 'USER_REQUEST_LIMITER');
  const block = RATE_LIMIT_POLICIES.find(({ name }) => name === 'USER_DATA_BLOCK_LIMITER');
  expect(request?.limit).toBe(RATE_LIMIT_SESSION_REQUESTS);
  expect(block?.limit).toBeDefined();
  expect((block?.limit ?? 0) * RATE_LIMIT_BLOCK_REQUESTS).toBe(RATE_LIMIT_SESSION_REQUESTS);
});
