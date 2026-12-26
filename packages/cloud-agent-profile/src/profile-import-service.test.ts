import { AgentConfigSchema, StoredAgentConfigSchema } from '@kilocode/db/schema-types';
import { describe, expect, test } from 'vitest';
import {
  MAX_IMPORT_DIFF_CHANGES,
  MAX_IMPORT_DIFF_DEPTH,
  MAX_IMPORT_DIFF_PATH_LENGTH,
} from './import/limits';
import {
  collectFieldChanges,
  configImportPreviewSchema,
  type ConfigImportPreview,
  type ImportFieldChange,
} from './profile-import-service';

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

  test('keeps truncated field names distinct for long sibling keys', () => {
    const prefix = 'k'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH + 50);
    const before = { [`${prefix}a`]: 'before-a', [`${prefix}b`]: 'before-b' };
    const after = { [`${prefix}a`]: 'after-a', [`${prefix}b`]: 'after-b' };

    const changes = diff(before, after);
    const fields = changes.map(change => change.field);

    expect(changes).toHaveLength(2);
    expect(new Set(fields).size).toBe(2);
    for (const field of fields) {
      expect(field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
      expect(field).toContain('…');
    }
  });

  test('stops descending when a field path reaches the length limit', () => {
    const parentKey = 'p'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH - 2);
    const before = { [parentKey]: { b: { first: 1, second: 2 } } };
    const after = { [parentKey]: { b: { first: 3, second: 4 } } };

    const changes = diff(before, after);

    expect(changes).toHaveLength(1);
    expect(changes[0].field).toBe(`${parentKey}.b`);
    expect(changes[0].field.length).toBe(MAX_IMPORT_DIFF_PATH_LENGTH);
    expect(changes[0].before).toEqual({ first: 1, second: 2 });
    expect(changes[0].after).toEqual({ first: 3, second: 4 });
  });

  test('ignores deeply nested identical objects without emitting changes', () => {
    const before = nest(20_000, { leaf: 'same' });
    const after = nest(20_000, { leaf: 'same' });
    expect(diff(before, after)).toEqual([]);
  });
});

describe('configImportPreviewSchema', () => {
  const legacyConfig = {
    prompt: 'Legacy prompt',
    options: { oversized: 'x'.repeat(100 * 1024) },
  };

  const preview: ConfigImportPreview = {
    agents: {
      added: [
        {
          id: 'reviewer',
          item: {
            slug: 'reviewer',
            name: 'Reviewer',
            config: legacyConfig,
          },
        },
      ],
      changed: [
        {
          id: 'planner',
          before: {
            slug: 'planner',
            name: 'Planner',
            config: { description: 'Old' },
          },
          after: {
            slug: 'planner',
            name: 'Planner',
            config: { description: 'New' },
          },
          changes: [{ field: 'config.description', before: 'Old', after: 'New' }],
        },
      ],
    },
    commands: {
      added: [
        {
          id: 'deploy',
          item: {
            name: 'deploy',
            description: null,
            template: 'Deploy $ARGUMENTS',
            agent: null,
            model: null,
            subtask: false,
            enabled: true,
          },
        },
      ],
      changed: [
        {
          id: 'review',
          before: {
            name: 'review',
            description: 'Old',
            template: 'Review',
            agent: 'reviewer',
            model: 'provider/model',
            subtask: true,
            enabled: false,
          },
          after: {
            name: 'review',
            description: 'New',
            template: 'Review',
            agent: 'reviewer',
            model: 'provider/model',
            subtask: true,
            enabled: true,
          },
          changes: [
            { field: 'description', before: 'Old', after: 'New' },
            { field: 'enabled', before: false, after: true },
          ],
        },
      ],
    },
    skills: {
      added: [
        {
          id: 'release',
          item: {
            name: 'release',
            description: 'Release helper',
            rawMarkdown: '# Release',
            files: { 'scripts/release.sh': 'echo release' },
            enabled: true,
            sourceType: 'skills-sh',
            sourceUrl: 'https://skills.sh/example/release',
          },
        },
      ],
      changed: [
        {
          id: 'lint',
          before: {
            name: 'lint',
            description: null,
            rawMarkdown: '# Lint',
            files: {},
            enabled: false,
            sourceType: 'custom',
            sourceUrl: null,
          },
          after: {
            name: 'lint',
            description: 'Lint helper',
            rawMarkdown: '# Lint',
            files: {},
            enabled: true,
            sourceType: 'custom',
            sourceUrl: null,
          },
          changes: [
            { field: 'description', before: null, after: 'Lint helper' },
            { field: 'enabled', before: false, after: true },
          ],
        },
      ],
    },
    instructions: {
      added: [
        {
          id: 'style',
          item: { name: 'style', content: 'Use tabs', enabled: true },
        },
      ],
      changed: [
        {
          id: 'testing',
          before: { name: 'testing', content: 'Old', enabled: true },
          after: { name: 'testing', content: 'New', enabled: true },
          changes: [{ field: 'content', before: 'Old', after: 'New' }],
        },
      ],
    },
    issues: [
      {
        severity: 'warning',
        code: 'unmapped-entry',
        category: 'archive',
        path: 'unmapped.txt',
        field: null,
        message: 'Ignored unmapped entry',
      },
      {
        severity: 'error',
        code: 'agent-config-invalid',
        category: 'agents',
        path: null,
        field: 'config',
        message: 'Invalid config',
      },
    ],
  };

  test('round-trips every field of the canonical preview contract', () => {
    expect(AgentConfigSchema.safeParse(legacyConfig).success).toBe(false);
    expect(StoredAgentConfigSchema.safeParse(legacyConfig).success).toBe(true);

    const parsed = configImportPreviewSchema.parse(preview);
    expect(parsed).toEqual(preview);
  });
});
