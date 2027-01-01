import { describe, expect, expectTypeOf, it } from 'vitest';
import { runtimeAuthorizationLifetime } from './runtime-authorization-lifetime.js';

describe('runtimeAuthorizationLifetime', () => {
  it('types lifetimeMs as optional', () => {
    expectTypeOf(runtimeAuthorizationLifetime({})).toEqualTypeOf<{ lifetimeMs?: number }>();
    expectTypeOf(runtimeAuthorizationLifetime({}).lifetimeMs).toEqualTypeOf<number | undefined>();
  });
  it('shortens delegations only in development', () => {
    const development = runtimeAuthorizationLifetime({
      ENVIRONMENT: 'development',
      RUNTIME_AUTHORIZATION_LIFETIME_MS: '300000',
    } as never);
    expect(development).toEqual({ lifetimeMs: 300_000 });
    expect(development.lifetimeMs).toBe(300_000);

    const production = runtimeAuthorizationLifetime({
      ENVIRONMENT: 'production',
      RUNTIME_AUTHORIZATION_LIFETIME_MS: '300000',
    } as never);
    expect(production).toEqual({});
    expect(production.lifetimeMs).toBeUndefined();
  });

  it.each(['59999', '86400001', '5m', ''])('ignores the out-of-range value %j', value => {
    const result = runtimeAuthorizationLifetime({
      ENVIRONMENT: 'development',
      RUNTIME_AUTHORIZATION_LIFETIME_MS: value,
    } as never);
    expect(result).toEqual({});
    expect(result.lifetimeMs).toBeUndefined();
  });
});
