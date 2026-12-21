import { parse } from 'jsonc-parser';
import { expect, it } from 'vitest';

import {
  RATE_LIMIT_BLOCK_REQUESTS,
  RATE_LIMIT_PERIOD_MS,
  RATE_LIMIT_SESSION_REQUESTS,
} from '../src/rate-limit';
import wrangler from '../wrangler.jsonc?raw';
import wranglerTest from '../wrangler.test.jsonc?raw';

type RateLimitBinding = { name: string; simple: { limit: number; period: number } };
type Config = {
  ratelimits?: RateLimitBinding[];
  env?: { local?: { ratelimits?: RateLimitBinding[] } };
};

const production = parse(wrangler) as Config;
const configs: [string, RateLimitBinding[] | undefined][] = [
  ['wrangler.jsonc', production.ratelimits],
  ['wrangler.jsonc local env', production.env?.local?.ratelimits],
  ['wrangler.test.jsonc', (parse(wranglerTest) as Config).ratelimits],
];

it.each(configs)(
  '%s binds periods and user limits matching the runtime constants',
  (_name, limits) => {
    expect(limits?.length).toBeGreaterThan(0);
    const request = limits?.find(entry => entry.name === 'USER_REQUEST_LIMITER');
    const block = limits?.find(entry => entry.name === 'USER_DATA_BLOCK_LIMITER');
    expect(request?.simple.period).toBe(RATE_LIMIT_PERIOD_MS / 1000);
    expect(block?.simple.period).toBe(RATE_LIMIT_PERIOD_MS / 1000);
    expect(request?.simple.limit).toBe(RATE_LIMIT_SESSION_REQUESTS);
    expect(block?.simple.limit).toBe(RATE_LIMIT_SESSION_REQUESTS / RATE_LIMIT_BLOCK_REQUESTS);
  }
);
