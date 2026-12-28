import * as z from 'zod';
import { describe, expect, it } from 'vitest';

import { canonicalOrganizationIdSchema, normalizeOrganizationId } from './organization-id';

const CANONICAL_ID = '550e8400-e29b-41d4-a716-446655440000';
const MIXED_CASE_ID = '550e8400-E29B-41d4-A716-446655440000';
const UPPERCASE_ID = '550E8400-E29B-41D4-A716-446655440000';

describe('canonicalOrganizationIdSchema', () => {
  it('emits the canonical lowercase spelling for every UUID case', () => {
    expect(canonicalOrganizationIdSchema.parse(CANONICAL_ID)).toBe(CANONICAL_ID);
    expect(canonicalOrganizationIdSchema.parse(MIXED_CASE_ID)).toBe(CANONICAL_ID);
    expect(canonicalOrganizationIdSchema.parse(UPPERCASE_ID)).toBe(CANONICAL_ID);
  });

  it('rejects non-strings, invalid UUIDs and whitespace-padded UUIDs', () => {
    expect(canonicalOrganizationIdSchema.safeParse(null).success).toBe(false);
    expect(canonicalOrganizationIdSchema.safeParse(123).success).toBe(false);
    expect(canonicalOrganizationIdSchema.safeParse('not-a-uuid').success).toBe(false);
    expect(canonicalOrganizationIdSchema.safeParse(` ${CANONICAL_ID}`).success).toBe(false);
    expect(canonicalOrganizationIdSchema.safeParse(`${CANONICAL_ID} `).success).toBe(false);
  });

  it('stays representable as an input JSON schema', () => {
    expect(z.toJSONSchema(canonicalOrganizationIdSchema, { io: 'input' })).toMatchObject({
      type: 'string',
    });
  });
});

describe('normalizeOrganizationId', () => {
  it('lowercases valid and legacy non-UUID identifiers', () => {
    expect(normalizeOrganizationId(MIXED_CASE_ID)).toBe(CANONICAL_ID);
    expect(normalizeOrganizationId('ORG_123')).toBe('org_123');
    expect(normalizeOrganizationId('org_123')).toBe('org_123');
  });
});
