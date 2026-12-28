import { describe, expect, test } from '@jest/globals';
import { z } from 'zod';
import { CustomPricingConfigSchema } from '@kilocode/db/schema-types';
import { deepStrict } from './deep-strict';

describe('deepStrict', () => {
  test('rejects unknown keys at the top level', () => {
    const schema = deepStrict(z.object({ a: z.string() }));
    expect(schema.safeParse({ a: 'x', extra: 1 }).success).toBe(false);
    expect(schema.safeParse({ a: 'x' }).success).toBe(true);
  });

  test('rejects unknown keys in nested objects', () => {
    const schema = deepStrict(
      z.object({
        outer: z.object({
          inner: z.string(),
        }),
      })
    );
    expect(schema.safeParse({ outer: { inner: 'x', typo: 1 } }).success).toBe(false);
    expect(schema.safeParse({ outer: { inner: 'x' } }).success).toBe(true);
  });

  test('rejects unknown keys inside optional objects', () => {
    const schema = deepStrict(
      z.object({
        settings: z.object({ flag: z.boolean() }).optional(),
      })
    );
    expect(schema.safeParse({ settings: { flag: true, typo: 1 } }).success).toBe(false);
    expect(schema.safeParse({ settings: { flag: true } }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(true);
  });

  test('rejects unknown keys inside nullable objects', () => {
    const schema = deepStrict(
      z.object({
        profile: z.object({ name: z.string() }).nullable(),
      })
    );
    expect(schema.safeParse({ profile: { name: 'a', typo: 1 } }).success).toBe(false);
    expect(schema.safeParse({ profile: null }).success).toBe(true);
  });

  test('rejects unknown keys inside array elements', () => {
    const schema = deepStrict(
      z.object({
        items: z.array(z.object({ id: z.string() })),
      })
    );
    expect(schema.safeParse({ items: [{ id: 'a' }, { id: 'b', typo: 1 }] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ id: 'a' }, { id: 'b' }] }).success).toBe(true);
  });

  test('rejects unknown keys inside tuple items and rest elements', () => {
    const schema = deepStrict(z.tuple([z.object({ id: z.string() })], z.object({ n: z.number() })));
    expect(schema.safeParse([{ id: 'a', typo: 1 }]).success).toBe(false);
    expect(schema.safeParse([{ id: 'a' }, { n: 1, typo: 1 }]).success).toBe(false);
    expect(schema.safeParse([{ id: 'a' }, { n: 1 }, { n: 2 }]).success).toBe(true);
    expect(schema.safeParse([]).success).toBe(false);
  });

  test('rejects unknown keys inside record values', () => {
    const schema = deepStrict(
      z.object({
        by_id: z.record(z.string(), z.object({ name: z.string() })),
      })
    );
    expect(schema.safeParse({ by_id: { x: { name: 'a', typo: 1 } } }).success).toBe(false);
    expect(schema.safeParse({ by_id: { x: { name: 'a' } } }).success).toBe(true);
  });

  test('keeps enum-keyed partial records sparse', () => {
    const effort = z.enum(['low', 'high']);
    const schema = deepStrict(z.object({ map: z.partialRecord(effort, effort) }));
    expect(schema.safeParse({ map: { high: 'low' } }).success).toBe(true);
    expect(schema.safeParse({ map: { medium: 'low' } }).success).toBe(false);
    expect(deepStrict(z.record(effort, effort)).safeParse({ high: 'low' }).success).toBe(false);
  });

  test('keeps loose records loose', () => {
    const schema = deepStrict(z.looseRecord(z.string().regex(/^a/), z.object({ n: z.number() })));
    expect(schema.safeParse({ a1: { n: 1 }, other: 'kept' }).success).toBe(true);
    expect(schema.safeParse({ a1: { n: 1, typo: 1 } }).success).toBe(false);
  });

  test('rejects unknown keys inside union members', () => {
    const schema = deepStrict(
      z.union([
        z.object({ kind: z.literal('a'), foo: z.string() }),
        z.object({ kind: z.literal('b'), bar: z.number() }),
      ])
    );
    expect(schema.safeParse({ kind: 'a', foo: 'x', typo: 1 }).success).toBe(false);
    expect(schema.safeParse({ kind: 'a', foo: 'x' }).success).toBe(true);
    expect(schema.safeParse({ kind: 'b', bar: 1 }).success).toBe(true);
  });

  test('rejects unknown keys inside defaulted values and keeps the default', () => {
    const schema = deepStrict(
      z.object({
        items: z.array(z.object({ id: z.string() })).default([]),
      })
    );
    expect(schema.safeParse({ items: [{ id: 'a', typo: 1 }] }).success).toBe(false);
    expect(schema.safeParse({ items: [{ id: 'a' }] }).success).toBe(true);
    const first = schema.parse({});
    const second = schema.parse({});
    expect(first).toEqual({ items: [] });
    expect(first.items).not.toBe(second.items);
  });

  test('accepts the custom pricing config schema', () => {
    const schema = deepStrict(CustomPricingConfigSchema);
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ free_models: ['a/b'], typo: 1 }).success).toBe(false);
  });

  test('rejects deeply nested unknown keys', () => {
    const schema = deepStrict(
      z.object({
        a: z.object({
          b: z.object({
            c: z.object({
              d: z.string(),
            }),
          }),
        }),
      })
    );
    expect(schema.safeParse({ a: { b: { c: { d: 'x', typo: 1 } } } }).success).toBe(false);
    expect(schema.safeParse({ a: { b: { c: { d: 'x' } } } }).success).toBe(true);
  });

  test('preserves leaf validation', () => {
    const schema = deepStrict(z.object({ n: z.number() }));
    expect(schema.safeParse({ n: 'not-a-number' }).success).toBe(false);
    expect(schema.safeParse({ n: 5 }).success).toBe(true);
  });

  test('passes recognised leaves through unchanged', () => {
    const leaves = [
      z.string(),
      z.number(),
      z.boolean(),
      z.date(),
      z.literal('x'),
      z.enum(['a', 'b']),
      z.any(),
      z.unknown(),
      z.bigint(),
    ];
    for (const leaf of leaves) {
      expect(() => deepStrict(leaf)).not.toThrow();
    }
  });

  test('rejects unknown keys inside object intersections', () => {
    const schema = deepStrict(
      z.intersection(z.object({ a: z.object({ value: z.string() }) }), z.object({ b: z.number() }))
    );

    expect(schema.safeParse({ a: { value: 'x' }, b: 1 }).success).toBe(true);
    expect(schema.safeParse({ a: { value: 'x' }, b: 1, typo: true }).success).toBe(false);
    expect(schema.safeParse({ a: { value: 'x', typo: true }, b: 1 }).success).toBe(false);
  });

  test('supports chained object intersections', () => {
    const schema = deepStrict(
      z
        .object({ a: z.string() })
        .and(z.object({ b: z.number() }))
        .and(z.object({ c: z.boolean() }))
    );

    expect(schema.safeParse({ a: 'x', b: 1, c: true }).success).toBe(true);
    expect(schema.safeParse({ a: 'x', b: 1, c: true, typo: 1 }).success).toBe(false);
  });

  test('preserves validation for overlapping intersection keys', () => {
    const schema = deepStrict(
      z.intersection(z.object({ value: z.string() }), z.object({ value: z.string().min(2) }))
    );

    expect(schema.safeParse({ value: 'ok' }).success).toBe(true);
    expect(schema.safeParse({ value: 'x' }).success).toBe(false);
  });

  test('throws on unsupported wrappers so new Zod types surface loudly', () => {
    expect(() => deepStrict(z.map(z.string(), z.number()))).toThrow(
      /deepStrict: unsupported Zod type 'map'/
    );
    expect(() => deepStrict(z.string().transform(s => s.length))).toThrow(
      /deepStrict: unsupported Zod type/
    );
  });
});
