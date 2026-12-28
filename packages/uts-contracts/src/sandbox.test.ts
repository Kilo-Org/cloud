import { describe, expect, it } from 'vitest';
import {
  formatSandboxSessionKey,
  parseSandboxSessionKey,
  SandboxGrantRequestSchema,
  SandboxGrantTtlSchema,
  SandboxResourceIdSchema,
  SandboxScopeSchema,
  SandboxSessionKeySchema,
  SandboxTokenRequestSchema,
  sandboxDestinationScopeAllowed,
} from './sandbox';
import {
  AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE,
  AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SANDBOX_DESTINATION_SCOPES,
} from './scopes';

describe('sandbox session keys', () => {
  it('formats and round-trips keys, including session ids containing colons', () => {
    for (const [sessionId, generation] of [
      ['session-1', 0],
      ['session-1', 3],
      ['agent:with:colons', 12],
    ] as const) {
      const key = formatSandboxSessionKey(sessionId, generation);
      expect(key).toBe(`${sessionId}:${generation}`);
      expect(SandboxSessionKeySchema.parse(key)).toBe(key);
      expect(parseSandboxSessionKey(key)).toEqual({ sessionId, generation });
    }
  });

  it('returns null for keys the contract rejects', () => {
    for (const key of [
      '',
      ':0',
      'missing-counter',
      'session-1:',
      'session-1:01',
      'session-1:1a',
      'session-1:-1',
      'session-1\n:0',
      'session-1:\n0',
      'session-1:9007199254740992',
      'session-1:999999999999999999999999',
    ]) {
      expect(SandboxSessionKeySchema.safeParse(key).success).toBe(false);
      expect(parseSandboxSessionKey(key)).toBeNull();
    }
  });

  it('accepts the largest safe generation without losing precision', () => {
    const key = formatSandboxSessionKey('session-1', Number.MAX_SAFE_INTEGER);
    expect(SandboxSessionKeySchema.parse(key)).toBe(key);
    expect(parseSandboxSessionKey(key)).toEqual({
      sessionId: 'session-1',
      generation: Number.MAX_SAFE_INTEGER,
    });
  });
});

const TEST_GRANT_ID = '123e4567-e89b-12d3-a456-426614174000';

describe('sandbox destination policy and request primitives', () => {
  it('derives the destination allowlist and role admission from the scope registry', () => {
    expect([...SANDBOX_DESTINATION_SCOPES].sort()).toEqual(
      [
        AI_ATTRIBUTION_IDENTITY_READ_SCOPE,
        KILO_API_PROFILE_READ_SCOPE,
        KILO_GATEWAY_INFERENCE_SCOPE,
      ].sort()
    );
    expect(sandboxDestinationScopeAllowed(KILO_API_PROFILE_READ_SCOPE, null)).toBe(true);
    expect(sandboxDestinationScopeAllowed(KILO_GATEWAY_INFERENCE_SCOPE, 'admin')).toBe(true);
    expect(sandboxDestinationScopeAllowed(AI_ATTRIBUTION_IDENTITY_READ_SCOPE, 'owner')).toBe(true);
    expect(sandboxDestinationScopeAllowed(AI_ATTRIBUTION_IDENTITY_READ_SCOPE, 'member')).toBe(true);
    expect(sandboxDestinationScopeAllowed(AI_ATTRIBUTION_IDENTITY_READ_SCOPE, 'admin')).toBe(false);
    expect(sandboxDestinationScopeAllowed(AI_ATTRIBUTION_IDENTITY_READ_SCOPE, null)).toBe(false);
    expect(sandboxDestinationScopeAllowed(AI_ATTRIBUTION_ATTRIBUTIONS_WRITE_SCOPE, 'owner')).toBe(
      false
    );
  });

  it('shares TTL, resource-id, and scope validation with the request schemas', () => {
    expect(SandboxGrantTtlSchema.safeParse(59).success).toBe(false);
    expect(SandboxGrantTtlSchema.safeParse(60).success).toBe(true);
    expect(SandboxGrantTtlSchema.safeParse(86_400).success).toBe(true);
    expect(SandboxGrantTtlSchema.safeParse(86_401).success).toBe(false);
    expect(SandboxGrantTtlSchema.safeParse(60.5).success).toBe(false);
    expect(SandboxResourceIdSchema.safeParse('').success).toBe(false);
    expect(SandboxResourceIdSchema.safeParse('x'.repeat(256)).success).toBe(true);
    expect(SandboxResourceIdSchema.safeParse('x'.repeat(257)).success).toBe(false);
    expect(SandboxResourceIdSchema.safeParse('𐀀'.repeat(256)).success).toBe(true);
    expect(SandboxResourceIdSchema.safeParse('𐀀'.repeat(257)).success).toBe(false);
    expect(SandboxSessionKeySchema.safeParse(`${'𐀀'.repeat(254)}:0`).success).toBe(true);
    expect(SandboxSessionKeySchema.safeParse(`${'𐀀'.repeat(255)}:0`).success).toBe(false);
    expect(SandboxScopeSchema.safeParse('kilo-api:profile.read').success).toBe(true);
    expect(SandboxScopeSchema.safeParse('Invalid Scope!').success).toBe(false);
    expect(
      SandboxGrantRequestSchema.safeParse({
        sub: 'user-1',
        session_id: 'session-1:0',
        authorization_id: 'auth-1',
        allocation_id: 'alloc-1',
        scopes: [KILO_API_PROFILE_READ_SCOPE],
        ttl: 60,
      }).success
    ).toBe(true);
    expect(
      SandboxTokenRequestSchema.safeParse({
        grant_id: TEST_GRANT_ID,
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
      }).success
    ).toBe(true);
  });
});
