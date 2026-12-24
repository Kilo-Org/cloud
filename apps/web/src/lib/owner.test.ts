import * as z from 'zod';
import { createOwnerSchema } from '@/lib/owner';

const USER_ID = 'user_123';
const ORG_ID = '00000000-0000-4000-8000-000000000001';

describe('createOwnerSchema', () => {
  describe('without extra fields', () => {
    const schema = createOwnerSchema({
      userId: z.string().min(1),
      orgId: z.string().uuid(),
    });

    test('validates the user branch on userId', () => {
      expect(schema.safeParse({ type: 'user', id: USER_ID })).toEqual({
        success: true,
        data: { type: 'user', id: USER_ID },
      });
      expect(schema.safeParse({ type: 'user', id: '' }).success).toBe(false);
    });

    test('validates the org branch on orgId', () => {
      expect(schema.safeParse({ type: 'org', id: ORG_ID })).toEqual({
        success: true,
        data: { type: 'org', id: ORG_ID },
      });
      expect(schema.safeParse({ type: 'org', id: 'org_123' }).success).toBe(false);
    });

    test('rejects unknown type discriminators', () => {
      expect(schema.safeParse({ type: 'team', id: USER_ID }).success).toBe(false);
    });

    test('strips undeclared properties on both branches', () => {
      const user = schema.safeParse({ type: 'user', id: USER_ID, extraField: 'ignored' });
      expect(user).toEqual({ success: true, data: { type: 'user', id: USER_ID } });

      const org = schema.safeParse({ type: 'org', id: ORG_ID, extraField: 'ignored' });
      expect(org).toEqual({ success: true, data: { type: 'org', id: ORG_ID } });
    });
  });

  describe('with extra fields', () => {
    const schema = createOwnerSchema({
      userId: z.string().min(1),
      orgId: z.string().uuid(),
      extra: {
        requiredLabel: z.string().min(1),
        optionalCount: z.number().int().optional(),
        defaultedFlag: z.boolean().default(true),
        trimmedName: z.string().transform(value => value.trim().toUpperCase()),
      },
    });

    test.each([
      ['user', USER_ID],
      ['org', ORG_ID],
    ] as const)('enforces required and optional extra fields on the %s branch', (type, id) => {
      const base = {
        type,
        id,
        requiredLabel: 'label',
        trimmedName: '  name  ',
      };

      const valid = schema.safeParse(base);
      expect(valid.success).toBe(true);
      expect(valid.success && valid.data).toMatchObject({
        type,
        id,
        requiredLabel: 'label',
        trimmedName: 'NAME',
      });

      expect(schema.safeParse({ ...base, requiredLabel: '' }).success).toBe(false);
      expect(schema.safeParse({ type, id, trimmedName: 'name' }).success).toBe(false);
      expect(schema.safeParse({ ...base, optionalCount: 1.5 }).success).toBe(false);
      expect(schema.safeParse({ ...base, trimmedName: 42 }).success).toBe(false);
    });

    test.each([
      ['user', USER_ID],
      ['org', ORG_ID],
    ] as const)(
      'preserves extra fields and strips undeclared ones on the %s branch',
      (type, id) => {
        const result = schema.safeParse({
          type,
          id,
          requiredLabel: 'label',
          optionalCount: 3,
          trimmedName: '  name  ',
          undeclared: 'ignored',
        });

        expect(result).toEqual({
          success: true,
          data: {
            type,
            id,
            requiredLabel: 'label',
            optionalCount: 3,
            defaultedFlag: true,
            trimmedName: 'NAME',
          },
        });

        const withoutOptional = schema.safeParse({
          type,
          id,
          requiredLabel: 'label',
          trimmedName: 'name',
        });

        expect(withoutOptional).toEqual({
          success: true,
          data: {
            type,
            id,
            requiredLabel: 'label',
            defaultedFlag: true,
            trimmedName: 'NAME',
          },
        });
      }
    );

    test('enforces branch-specific id validators alongside extra fields', () => {
      const orgWithInvalidId = schema.safeParse({
        type: 'org',
        id: 'org_123',
        requiredLabel: 'label',
        trimmedName: 'name',
      });
      expect(orgWithInvalidId.success).toBe(false);

      const userWithInvalidId = schema.safeParse({
        type: 'user',
        id: '',
        requiredLabel: 'label',
        trimmedName: 'name',
      });
      expect(userWithInvalidId.success).toBe(false);
    });
  });
});
