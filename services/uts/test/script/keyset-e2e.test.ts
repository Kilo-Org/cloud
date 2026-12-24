import {
  UTS_JWKS_MAX_AGE_SECONDS,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_STALE_IF_ERROR_SECONDS,
  UTS_SIGNER_KEYS_HOLD_MS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { cacheWindow } from '../../scripts/keyset-e2e';

const HOLD_SECONDS = Math.floor(UTS_SIGNER_KEYS_HOLD_MS / 1000);

type JwksHeaderOptions = {
  maxAge?: number;
  staleIfError?: number;
  age?: number;
  oldest?: number;
};

function jwksHeaders(options: JwksHeaderOptions): Headers {
  const headers = new Headers();
  const maxAge = options.maxAge ?? UTS_JWKS_MAX_AGE_SECONDS;
  const staleIfError = options.staleIfError ?? UTS_JWKS_STALE_IF_ERROR_SECONDS;
  headers.set('cache-control', `max-age=${maxAge}, stale-if-error=${staleIfError}`);
  if (options.age !== undefined) headers.set('age', String(options.age));
  if (options.oldest !== undefined) headers.set(UTS_JWKS_OLDEST_AGE_HEADER, String(options.oldest));
  return headers;
}

/**
 * The `Age` that makes the cache window end `offset` seconds from the oldest keys' hold,
 * derived from the canonical policy constants so the fixture tracks them if they change.
 */
function ageForWindowEnd(offset: number, options: Omit<JwksHeaderOptions, 'age'> = {}): number {
  const maxAge = options.maxAge ?? UTS_JWKS_MAX_AGE_SECONDS;
  const staleIfError = options.staleIfError ?? UTS_JWKS_STALE_IF_ERROR_SECONDS;
  const oldest = options.oldest ?? 0;
  const holdLeft = HOLD_SECONDS - oldest;
  return maxAge + staleIfError - (holdLeft + offset);
}

describe('keyset-e2e cacheWindow', () => {
  it('accepts a cache window that ends exactly when the oldest keys hold ends', () => {
    const headers = jwksHeaders({ age: ageForWindowEnd(0), oldest: 0 });
    expect(cacheWindow(headers, UTS_JWKS_MAX_AGE_SECONDS)).toBe(true);
  });

  it('accepts a cache window one second short of the hold', () => {
    const headers = jwksHeaders({ age: ageForWindowEnd(-1), oldest: 0 });
    expect(cacheWindow(headers, UTS_JWKS_MAX_AGE_SECONDS)).toBe(true);
  });

  it('rejects a max-age above the canonical JWKS max-age', () => {
    const maxAge = UTS_JWKS_MAX_AGE_SECONDS + 1;
    const headers = jwksHeaders({ maxAge, age: ageForWindowEnd(0, { maxAge }), oldest: 0 });
    expect(cacheWindow(headers)).toBe(false);
  });

  it('rejects a stale-if-error above the canonical JWKS stale-if-error', () => {
    const staleIfError = UTS_JWKS_STALE_IF_ERROR_SECONDS + 1;
    const headers = jwksHeaders({
      staleIfError,
      age: ageForWindowEnd(0, { staleIfError }),
      oldest: 0,
    });
    expect(cacheWindow(headers)).toBe(false);
  });

  it('rejects a cache window that ends two seconds short of the signer-key hold', () => {
    const headers = jwksHeaders({ age: ageForWindowEnd(-2, { oldest: 1 }), oldest: 1 });
    expect(cacheWindow(headers)).toBe(false);
  });

  it('rejects a cache window that outlives the signer-key hold', () => {
    const headers = jwksHeaders({ age: ageForWindowEnd(1), oldest: 0 });
    expect(cacheWindow(headers)).toBe(false);
  });

  it('checks the expected max-age when one is given', () => {
    const headers = jwksHeaders({ age: ageForWindowEnd(0), oldest: 0 });
    expect(cacheWindow(headers, UTS_JWKS_MAX_AGE_SECONDS + 1)).toBe(false);
  });

  it('rejects headers without the required ages', () => {
    expect(cacheWindow(jwksHeaders({ age: ageForWindowEnd(0) }))).toBe(false);
    expect(cacheWindow(jwksHeaders({ oldest: 0 }))).toBe(false);
  });
});
