import {
  chaosAuthS256Challenge,
  CHAOS_AUTH_CODE_CHALLENGE_PATTERN,
  CHAOS_AUTH_CODE_PATTERN,
  CHAOS_AUTH_CODE_VERIFIER_PATTERN,
  CHAOS_AUTH_STATE_PATTERN,
  hashChaosAuthCode,
} from './chaos-auth-code';

describe('chaos auth code primitives', () => {
  it('computes the RFC 7636 S256 challenge example', () => {
    expect(chaosAuthS256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });

  it('stores only a SHA-256 hash of the raw code', () => {
    const code = 'a'.repeat(43);

    expect(hashChaosAuthCode(code)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashChaosAuthCode(code)).toBe(hashChaosAuthCode(code));
    expect(hashChaosAuthCode(code)).not.toContain(code);
  });

  it('accepts the state, S256 challenge, code and verifier shapes', () => {
    expect(CHAOS_AUTH_STATE_PATTERN.test('S'.repeat(32))).toBe(true);
    expect(CHAOS_AUTH_STATE_PATTERN.test('short')).toBe(false);
    expect(CHAOS_AUTH_CODE_CHALLENGE_PATTERN.test('C'.repeat(43))).toBe(true);
    expect(CHAOS_AUTH_CODE_CHALLENGE_PATTERN.test(`${'C'.repeat(42)}/`)).toBe(false);
    expect(CHAOS_AUTH_CODE_PATTERN.test('k'.repeat(43))).toBe(true);
    expect(CHAOS_AUTH_CODE_VERIFIER_PATTERN.test('v'.repeat(43))).toBe(true);
    expect(CHAOS_AUTH_CODE_VERIFIER_PATTERN.test('v'.repeat(42))).toBe(false);
  });
});
