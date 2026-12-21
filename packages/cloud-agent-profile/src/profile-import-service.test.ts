import { describe, expect, test } from 'vitest';
import {
  collectFieldChanges,
  MAX_IMPORT_FIELD_CHANGES,
  MAX_IMPORT_FIELD_DEPTH,
  MAX_IMPORT_FIELD_PATH_LENGTH,
  type ImportFieldChange,
} from './profile-import-service';

describe('collectFieldChanges', () => {
  test('emits nested leaf changes and no changes for equal objects', () => {
    const changes: ImportFieldChange[] = [];
    collectFieldChanges(
      { config: { prompt: 'old', options: { a: 1 } } },
      { config: { prompt: 'new', options: { a: 1 } } },
      '',
      changes
    );
    expect(changes).toEqual([{ field: 'config.prompt', before: 'old', after: 'new' }]);

    const equalChanges: ImportFieldChange[] = [];
    collectFieldChanges(
      { config: { prompt: 'same', options: { a: [1, 2] } } },
      { config: { prompt: 'same', options: { a: [1, 2] } } },
      '',
      equalChanges
    );
    expect(equalChanges).toEqual([]);
  });

  test('bounds recursive depth and collapses deeper subtrees', () => {
    let before: Record<string, unknown> = { leaf: 1 };
    let after: Record<string, unknown> = { leaf: 2 };
    for (let index = 0; index < 100; index += 1) {
      before = { nested: before };
      after = { nested: after };
    }

    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_CHANGES);
    for (const change of changes) {
      expect(change.field.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_PATH_LENGTH);
      expect(change.field.split('.').length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_DEPTH);
    }
    expect(new Set(changes.map(change => change.field)).size).toBe(changes.length);
  });

  test('bounds field path length for long keys', () => {
    const longKey = 'k'.repeat(MAX_IMPORT_FIELD_PATH_LENGTH * 2);
    const changes: ImportFieldChange[] = [];
    collectFieldChanges({ [longKey]: 'old' }, { [longKey]: 'new' }, '', changes);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_CHANGES);
    for (const change of changes) {
      expect(change.field.length).toBeGreaterThan(0);
      expect(change.field.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_PATH_LENGTH);
    }
    expect(new Set(changes.map(change => change.field)).size).toBe(changes.length);
  });

  test('caps the number of changes while still reporting unequal items', () => {
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (let index = 0; index < MAX_IMPORT_FIELD_CHANGES * 5; index += 1) {
      before[`field${index}`] = 'old';
      after[`field${index}`] = 'new';
    }

    const changes: ImportFieldChange[] = [];
    collectFieldChanges(before, after, '', changes);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_FIELD_CHANGES);
    expect(new Set(changes.map(change => change.field)).size).toBe(changes.length);
  });
});
