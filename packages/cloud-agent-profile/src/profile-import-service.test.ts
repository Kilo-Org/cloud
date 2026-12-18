import { describe, expect, test } from 'vitest';
import {
  collectFieldChanges,
  IMPORT_DIFF_MAX_CHANGES_PER_ITEM,
  IMPORT_DIFF_MAX_DEPTH,
  IMPORT_DIFF_MAX_PATH_LENGTH,
  type ImportFieldChange,
} from './profile-import-service';

describe('collectFieldChanges', () => {
  test('reports standard field-level diffs unchanged', () => {
    const before = {
      slug: 'reviewer',
      config: {
        prompt: 'old',
        permission: { bash: { 'git *': 'ask' } },
        options: { theme: { color: 'red' } },
      },
    };
    const after = {
      slug: 'reviewer',
      config: {
        prompt: 'new',
        permission: { bash: { 'git *': 'allow' } },
        options: { theme: { color: 'blue' } },
      },
    };
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes).toEqual([
      { field: 'config.prompt', before: 'old', after: 'new' },
      { field: 'config.permission.bash.git *', before: 'ask', after: 'allow' },
      { field: 'config.options.theme.color', before: 'red', after: 'blue' },
    ]);
  });

  test('caps nested recursion without overflowing the stack or dropping the diff', () => {
    const nested = (leaf: string) => {
      let value: unknown = leaf;
      for (let index = 0; index < 50_000; index += 1) value = { nested: value };
      return value as Record<string, unknown>;
    };
    const changes: ImportFieldChange[] = [];
    expect(() => collectFieldChanges(nested('before'), nested('after'), '', changes)).not.toThrow();
    expect(changes).toHaveLength(1);
    expect(changes[0]?.field.split('.')).toHaveLength(IMPORT_DIFF_MAX_DEPTH);
    expect(changes[0]?.field.length).toBeLessThanOrEqual(IMPORT_DIFF_MAX_PATH_LENGTH);
  });

  test('caps the number of field changes per item', () => {
    const before = Object.fromEntries(
      Array.from({ length: IMPORT_DIFF_MAX_CHANGES_PER_ITEM + 50 }, (_, index) => [
        `key${index}`,
        0,
      ])
    );
    const after = Object.fromEntries(
      Array.from({ length: IMPORT_DIFF_MAX_CHANGES_PER_ITEM + 50 }, (_, index) => [
        `key${index}`,
        1,
      ])
    );
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes).toHaveLength(IMPORT_DIFF_MAX_CHANGES_PER_ITEM);
  });

  test('caps field path length without dropping the diff', () => {
    const key = 'k'.repeat(1000);
    const before = { [key]: { [key]: { [key]: { value: 1 } } } };
    const after = { [key]: { [key]: { [key]: { value: 2 } } } };
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes).toEqual([
      {
        field: `${key}.${key}`,
        before: { [key]: { value: 1 } },
        after: { [key]: { value: 2 } },
      },
    ]);
    for (const change of changes) {
      expect(change.field.length).toBeLessThanOrEqual(IMPORT_DIFF_MAX_PATH_LENGTH);
    }
  });

  test('records one parent-level diff when sibling keys overflow the path limit', () => {
    const prefix = 'p'.repeat(1000);
    const overflowA = 'a'.repeat(1100);
    const overflowB = 'b'.repeat(1100);
    const before = { [prefix]: { [overflowA]: 1, [overflowB]: 1, short: 'old' } };
    const after = { [prefix]: { [overflowA]: 2, [overflowB]: 2, short: 'new' } };
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes).toEqual([
      {
        field: prefix,
        before: before[prefix],
        after: after[prefix],
      },
    ]);
  });

  test('keeps child-level diffs when only an unchanged sibling exceeds the path limit', () => {
    const prefix = 'p'.repeat(1000);
    const overflow = 'a'.repeat(1100);
    const before = { [prefix]: { [overflow]: { equal: true }, short: 'old' } };
    const after = { [prefix]: { [overflow]: { equal: true }, short: 'new' } };
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes).toEqual([{ field: `${prefix}.short`, before: 'old', after: 'new' }]);
  });
});
