import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  passkeyOptionsEnvelopeSchema,
  passkeyOptionsResponseSchema,
} from './passkey-options-envelope';

describe('passkey options envelope', () => {
  it('accepts a non-empty challenge id and an object payload', () => {
    expect(
      passkeyOptionsResponseSchema.safeParse({
        challengeId: 'challenge-1',
        options: { challenge: 'fixture', rpId: 'example.com' },
      }).success
    ).toBe(true);
  });

  it('rejects empty challenge ids and non-object options', () => {
    expect(
      passkeyOptionsResponseSchema.safeParse({
        challengeId: '',
        options: { challenge: 'fixture' },
      }).success
    ).toBe(false);
    expect(
      passkeyOptionsResponseSchema.safeParse({
        challengeId: 'challenge-1',
        options: null,
      }).success
    ).toBe(false);
    expect(
      passkeyOptionsResponseSchema.safeParse({
        challengeId: 'challenge-1',
        options: [],
      }).success
    ).toBe(false);
    expect(
      passkeyOptionsResponseSchema.safeParse({
        challengeId: 'challenge-1',
        options: 'not-an-object',
      }).success
    ).toBe(false);
  });

  it('wraps a caller-supplied options schema', () => {
    const schema = passkeyOptionsEnvelopeSchema(
      z.object({ challenge: z.string().min(1), rpId: z.string().optional() })
    );
    expect(
      schema.safeParse({
        challengeId: 'challenge-1',
        options: { challenge: 'fixture' },
      }).success
    ).toBe(true);
    expect(
      schema.safeParse({
        challengeId: 'challenge-1',
        options: {},
      }).success
    ).toBe(false);
  });
});
