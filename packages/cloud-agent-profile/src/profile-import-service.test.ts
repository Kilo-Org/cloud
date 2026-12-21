import { describe, expect, test } from 'vitest';
import {
  collectFieldChanges,
  MAX_IMPORT_FIELD_CHANGE_DEPTH,
  MAX_IMPORT_FIELD_CHANGE_PATH_LENGTH,
  MAX_IMPORT_FIELD_CHANGES_PER_ITEM,
  type ImportFieldChange,
} from './profile-import-service';

function collect(before: unknown, after: unknown, path = ''): ImportFieldChange[] {
  const changes: ImportFieldChange[] = [];
  collectFieldChanges(before, after, path, changes);
  return changes;
}

function nested(depth: number, leaf: unknown): Record<string, unknown> {
  let value: unknown = leaf;
  for (let index = 0; index < depth; index += 1) value = { a: value };
  return value as Record<string, unknown>;
}

describe('collectFieldChanges', () => {
  test('preserves field-level diffs for normal items', () => {
    expect(
      collect(
        { name: 'Reviewer', config: { prompt: 'old', options: { a: 1, b: 2 } } },
        { name: 'Reviewer', config: { prompt: 'new', options: { a: 1, b: 3 } } }
      )
    ).toEqual([
      { field: 'config.prompt', before: 'old', after: 'new' },
      { field: 'config.options.b', before: 2, after: 3 },
    ]);
  });

  test('collapses a wide changed object to one parent-path change', () => {
    const before = { config: { options: {} as Record<string, number> } };
    const after = {
      config: {
        options: Object.fromEntries(
          Array.from({ length: MAX_IMPORT_FIELD_CHANGES_PER_ITEM + 1 }, (_, index) => [
            `k${index}`,
            index,
          ])
        ),
      },
    };

    expect(collect(before, after)).toEqual([
      { field: 'config.options', before: {}, after: after.config.options },
    ]);
  });

  test('caps recursion depth and collapses the subtree at its parent path', () => {
    const depth = MAX_IMPORT_FIELD_CHANGE_DEPTH + 12;
    const changes = collect(nested(depth, 1), nested(depth, 2), 'root');

    expect(changes).toHaveLength(1);
    expect(changes[0].field.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_CHANGE_PATH_LENGTH);
    expect(changes[0].field.split('.').length).toBeLessThanOrEqual(
      MAX_IMPORT_FIELD_CHANGE_DEPTH + 2
    );
    expect(changes[0].before).not.toEqual(changes[0].after);
  });

  test('caps path length and collapses over-long keys at the parent path', () => {
    const longKey = 'k'.repeat(MAX_IMPORT_FIELD_CHANGE_PATH_LENGTH);
    const changes = collect({ [longKey]: 1 }, { [longKey]: 2 }, 'root');

    expect(changes).toEqual([{ field: 'root', before: { [longKey]: 1 }, after: { [longKey]: 2 } }]);
  });

  test('never emits more than the per-item field-change cap', () => {
    const before: Record<string, number> = {};
    const after: Record<string, number> = {};
    for (let index = 0; index < MAX_IMPORT_FIELD_CHANGES_PER_ITEM * 3; index += 1) {
      before[`k${index}`] = index;
      after[`k${index}`] = index + 1;
    }

    const changes = collect(before, after);

    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_CHANGES_PER_ITEM);
    expect(changes[0]).toEqual({ field: '', before, after });
  });
});
