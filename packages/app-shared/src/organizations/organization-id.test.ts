import { describe, expect, it } from 'vitest';
import * as z from 'zod';

import { canonicalOrganizationId, canonicalOrganizationIdSchema } from './organization-id';

const LOWER = '00000000-0000-4000-8000-00000000ffff';
const UPPER = LOWER.toUpperCase();
const MIXED = '00000000-0000-4000-8000-00000000FfFf';

describe('canonicalOrganizationIdSchema', () => {
  it.each([LOWER, UPPER, MIXED])('parses %s to its lowercase UUID', value => {
    expect(canonicalOrganizationIdSchema.parse(value)).toBe(LOWER);
  });

  it.each(['org_123', 'not-a-uuid', '', ` ${LOWER}`, `${LOWER} `, ` ${LOWER} `, `${LOWER}\n`])(
    'rejects non-canonical or non-UUID input %j',
    value => {
      expect(canonicalOrganizationIdSchema.safeParse(value).success).toBe(false);
    }
  );

  it('rejects non-string values', () => {
    expect(canonicalOrganizationIdSchema.safeParse(null).success).toBe(false);
    expect(canonicalOrganizationIdSchema.safeParse(123).success).toBe(false);
  });

  it('preserves UUID format metadata in JSON Schema', () => {
    const jsonSchema = z.toJSONSchema(canonicalOrganizationIdSchema) as {
      format?: string;
      type?: string;
    };
    expect(jsonSchema.type).toBe('string');
    expect(jsonSchema.format).toBe('uuid');
  });
});

describe('canonicalOrganizationId', () => {
  it.each([LOWER, UPPER, MIXED])('normalizes %s to its lowercase UUID', value => {
    expect(canonicalOrganizationId(value)).toBe(LOWER);
  });

  it.each(['not-a-uuid', 'org_123', ` ${LOWER}`, ` ${LOWER} `, '', 'UPPER-NOT-UUID'])(
    'leaves malformed identifier %j unchanged so callers fail closed',
    value => {
      expect(canonicalOrganizationId(value)).toBe(value);
    }
  );
});
