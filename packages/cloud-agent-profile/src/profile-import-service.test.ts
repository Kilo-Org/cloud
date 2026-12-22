import { describe, expect, test } from 'vitest';
import {
  MAX_IMPORT_DIFF_CHANGES,
  MAX_IMPORT_DIFF_DEPTH,
  MAX_IMPORT_DIFF_PATH_LENGTH,
} from './import/limits';
import { collectFieldChanges, type ImportFieldChange } from './profile-import-service';

function diff(before: unknown, after: unknown): ImportFieldChange[] {
  const changes: ImportFieldChange[] = [];
  collectFieldChanges(before, after, '', changes);
  return changes;
}

function nest(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) {
    value = { nested: value };
  }
  return { root: value };
}

describe('collectFieldChanges', () => {
  test('returns exact field-level diffs for normal profile items', () => {
    const before = {
      name: 'Reviewer',
      config: {
        description: 'Old',
        options: { nested: { count: 1 }, list: [1, 2] },
      },
    };
    const after = {
      name: 'Reviewer',
      config: {
        description: 'New',
        options: { nested: { count: 2 }, list: [1, 3] },
      },
    };

    expect(diff(before, after)).toEqual([
      { field: 'config.description', before: 'Old', after: 'New' },
      { field: 'config.options.nested.count', before: 1, after: 2 },
      { field: 'config.options.list', before: [1, 2], after: [1, 3] },
    ]);
    expect(diff(before, structuredClone(before))).toEqual([]);
  });

  test('bounds depth for deeply nested objects without overflowing the stack', () => {
    const depth = 20_000;
    const changes = diff(nest(depth, { leaf: 1 }), nest(depth, { leaf: 2 }));

    expect(changes.length).toBeGreaterThan(0);
    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_CHANGES);
    for (const change of changes) {
      expect(change.field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
      expect(change.field.split('.').length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_DEPTH);
    }
  });

  test('caps total emitted changes for wide objects', () => {
    const before = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`key_${index}`, `before_${index}`])
    );
    const after = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`key_${index}`, `after_${index}`])
    );

    const changes = diff(before, after);
    expect(changes).toHaveLength(MAX_IMPORT_DIFF_CHANGES);
  });

  test('caps long field paths and still reports the change', () => {
    const longKey = 'k'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH + 500);
    const changes = diff({ [longKey]: 'before' }, { [longKey]: 'after' });

    expect(changes).toHaveLength(1);
    expect(changes[0].field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
    expect(changes[0].before).toBe('before');
    expect(changes[0].after).toBe('after');
  });

  test('ignores deeply nested identical objects without emitting changes', () => {
    const before = nest(20_000, { leaf: 'same' });
    const after = nest(20_000, { leaf: 'same' });
    expect(diff(before, after)).toEqual([]);
  });
});
