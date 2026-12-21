import { describe, expect, it } from 'vitest';
import {
  formatSandboxSessionKey,
  parseSandboxSessionKey,
  SandboxSessionKeySchema,
} from './sandbox';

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
