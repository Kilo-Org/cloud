import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyProfileOwnership: vi.fn(),
  listAgentsForProfile: vi.fn(),
  listKiloCommandsForProfile: vi.fn(),
  listSkillsForProfile: vi.fn(),
  listInstructionsForProfile: vi.fn(),
}));

vi.mock('./profile-utils', () => ({ verifyProfileOwnership: mocks.verifyProfileOwnership }));
vi.mock('./profile-agents-service', () => ({ listAgentsForProfile: mocks.listAgentsForProfile }));
vi.mock('./profile-kilo-commands-service', () => ({
  listKiloCommandsForProfile: mocks.listKiloCommandsForProfile,
}));
vi.mock('./profile-skills-service', () => ({ listSkillsForProfile: mocks.listSkillsForProfile }));
vi.mock('./profile-instructions-service', () => ({
  listInstructionsForProfile: mocks.listInstructionsForProfile,
}));

import { buildImportPreview } from './profile-import-service';
import type { ProfileOwner } from './types';
import type { ImportPreview, ParsedLocalConfig } from './import/types';

const owner: ProfileOwner = { type: 'user', id: 'user-1' };
const db = {} as never;

function previewOf(config: Partial<ParsedLocalConfig>): ImportPreview {
  return {
    config: { agents: [], commands: [], skills: [], instructions: [], ...config },
    issues: [],
    hasErrors: false,
  };
}

function storedAgent(slug: string, config: Record<string, unknown>) {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    slug,
    name: slug,
    config,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function storedSkill(name: string, files: Record<string, string>) {
  return {
    id: '00000000-0000-4000-8000-000000000002',
    name,
    description: null,
    rawMarkdown: '# Skill',
    files,
    enabled: true,
    sourceType: 'custom' as const,
    sourceUrl: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function nest(value: Record<string, unknown>, depth: number): Record<string, unknown> {
  let current: Record<string, unknown> = value;
  for (let index = 0; index < depth; index += 1) {
    current = { n: current };
  }
  return current;
}

beforeEach(() => {
  mocks.verifyProfileOwnership.mockReset().mockResolvedValue(undefined);
  mocks.listAgentsForProfile.mockReset().mockResolvedValue([]);
  mocks.listKiloCommandsForProfile.mockReset().mockResolvedValue([]);
  mocks.listSkillsForProfile.mockReset().mockResolvedValue([]);
  mocks.listInstructionsForProfile.mockReset().mockResolvedValue([]);
});

describe('buildImportPreview field changes', () => {
  test('keeps exact leaf paths for normal agent config diffs', async () => {
    mocks.listAgentsForProfile.mockResolvedValue([
      storedAgent('reviewer', {
        prompt: 'old',
        permission: { bash: { 'git *': 'ask' } },
        options: { model: 'x', nested: { a: 1 } },
      }),
    ]);

    const preview = await buildImportPreview(
      db,
      'profile-1',
      previewOf({
        agents: [
          {
            slug: 'reviewer',
            name: 'reviewer',
            config: {
              prompt: 'new',
              permission: { bash: { 'git *': 'allow' } },
              options: { model: 'y', nested: { a: 2 } },
            },
          },
        ],
      }),
      owner
    );

    expect(preview.agents.changed).toHaveLength(1);
    expect(preview.agents.changed[0].changes.map(change => change.field)).toEqual([
      'config.prompt',
      'config.permission.bash.git *',
      'config.options.model',
      'config.options.nested.a',
    ]);
  });

  test('caps field changes and collapses wide option diffs', async () => {
    const beforeOptions: Record<string, string> = {};
    const afterOptions: Record<string, string> = {};
    for (let index = 0; index < 400; index += 1) {
      beforeOptions[`option${index}`] = 'old';
      afterOptions[`option${index}`] = 'new';
    }
    mocks.listAgentsForProfile.mockResolvedValue([
      storedAgent('reviewer', { options: beforeOptions }),
    ]);

    const preview = await buildImportPreview(
      db,
      'profile-1',
      previewOf({
        agents: [{ slug: 'reviewer', name: 'reviewer', config: { options: afterOptions } }],
      }),
      owner
    );

    const changes = preview.agents.changed[0].changes;
    expect(changes.length).toBeLessThanOrEqual(200);
    expect(new Set(changes.map(change => change.field)).size).toBe(changes.length);
    expect(changes.some(change => change.field === 'config.options')).toBe(true);
  });

  test('collapses overlong field paths at the parent path', async () => {
    const longKey = 'p'.repeat(2000);
    mocks.listSkillsForProfile.mockResolvedValue([
      storedSkill('skill', { short: 'old', [longKey]: 'old' }),
    ]);

    const preview = await buildImportPreview(
      db,
      'profile-1',
      previewOf({
        skills: [
          {
            name: 'skill',
            description: undefined,
            rawMarkdown: '# Skill',
            files: { short: 'new', [longKey]: 'new' },
          },
        ],
      }),
      owner
    );

    const changes = preview.skills.changed[0].changes;
    expect(changes).toHaveLength(1);
    expect(changes[0].field).toBe('files');
    expect(changes.every(change => change.field.length <= 512)).toBe(true);
  });

  test('collapses deeply nested config diffs at the bounded depth', async () => {
    mocks.listAgentsForProfile.mockResolvedValue([
      storedAgent('reviewer', { options: nest({ leaf: 'old' }, 31) }),
    ]);

    const preview = await buildImportPreview(
      db,
      'profile-1',
      previewOf({
        agents: [
          {
            slug: 'reviewer',
            name: 'reviewer',
            config: { options: nest({ leaf: 'new' }, 31) },
          },
        ],
      }),
      owner
    );

    const changes = preview.agents.changed[0].changes;
    expect(changes).toHaveLength(1);
    expect(changes[0].field.split('.')).toHaveLength(33);
  });
});
