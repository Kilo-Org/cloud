import { describe, expect, it } from 'vitest';
import { sessionGrantSchema } from './session-grant';

const validGrant = {
  sub: 'usr_1',
  sid: crypto.randomUUID(),
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_000_600,
  kid: 'uts-token-00',
};

describe('sessionGrantSchema', () => {
  it('accepts a canonical UTC-second grant with an optional kid', () => {
    expect(sessionGrantSchema.parse(validGrant)).toEqual(validGrant);
    const { kid: _kid, ...withoutKid } = validGrant;
    expect(sessionGrantSchema.parse(withoutKid)).toEqual(withoutKid);
  });

  it.each([
    ['empty sub', { ...validGrant, sub: '' }],
    ['non-uuid sid', { ...validGrant, sid: 'sid-1' }],
    ['zero issuedAt', { ...validGrant, issuedAt: 0 }],
    ['zero expiresAt', { ...validGrant, expiresAt: 0 }],
    ['fractional issuedAt', { ...validGrant, issuedAt: validGrant.issuedAt + 0.5 }],
    ['empty kid', { ...validGrant, kid: '' }],
  ])('rejects a malformed grant: %s', (_name, candidate) => {
    expect(sessionGrantSchema.safeParse(candidate).success).toBe(false);
  });
});
