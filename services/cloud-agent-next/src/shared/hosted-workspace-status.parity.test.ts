import { billingActorSchema, billingSubjectSchema } from '@kilocode/container-usage';
import { describe, expect, it } from 'vitest';
import type { ZodType } from 'zod';
import {
  hostedWorkspaceBillingActorSchema,
  hostedWorkspaceBillingSubjectSchema,
} from './hosted-workspace-status.js';

function expectParity(canonical: ZodType, mirror: ZodType, inputs: unknown[]) {
  for (const input of inputs) {
    const canonicalResult = canonical.safeParse(input);
    const mirrorResult = mirror.safeParse(input);
    expect(mirrorResult.success).toBe(canonicalResult.success);
    if (canonicalResult.success && mirrorResult.success) {
      expect(mirrorResult.data).toEqual(canonicalResult.data);
    }
  }
}

const subjectInputs = [
  { type: 'user', id: 'user_1' },
  { type: 'org', id: 'org_1' },
  { type: 'user', id: '' },
  { type: 'user', id: 'a'.repeat(256) },
  { type: 'user', id: 'a'.repeat(257) },
  { type: 'bot', id: 'bot_1' },
  { type: 'user', id: 'user_1', extra: true },
  { type: 'user' },
  { id: 'user_1' },
  null,
  'user_1',
];

const actorInputs = [
  { type: 'user', id: 'user_1' },
  { type: 'bot', id: 'bot_1' },
  { type: 'user', id: '' },
  { type: 'user', id: 'a'.repeat(256) },
  { type: 'user', id: 'a'.repeat(257) },
  { type: 'org', id: 'org_1' },
  { type: 'user', id: 'user_1', extra: true },
  { type: 'user' },
  { id: 'user_1' },
  null,
  'user_1',
];

describe('hosted workspace billing wire schemas', () => {
  it('parse subjects identically to the container-usage contract', () => {
    expectParity(billingSubjectSchema, hostedWorkspaceBillingSubjectSchema, subjectInputs);
  });

  it('parse actors identically to the container-usage contract', () => {
    expectParity(billingActorSchema, hostedWorkspaceBillingActorSchema, actorInputs);
  });
});
