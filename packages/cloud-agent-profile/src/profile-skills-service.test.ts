import { describe, expect, test } from 'vitest';
import { agent_environment_profile_skills, agent_environment_profiles } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db';
import {
  parseSkillFrontmatter,
  MAX_PROFILE_SKILLS,
  createCustomSkill,
  createSkillsShSkill,
  skillsShInputSchema,
  updateSkill,
  type SkillCustomInput,
} from './profile-skills-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

function skillInput(name: string): SkillCustomInput {
  return { name, rawMarkdown: `# ${name}` };
}

function createUpdateSkillDb(options: {
  sourceType?: 'custom' | 'skills-sh';
  skillExists?: boolean;
}) {
  const skillSelections: Array<Record<string, unknown> | undefined> = [];
  const updates: Array<Record<string, unknown>> = [];
  const skillExists = options.skillExists ?? true;
  const sourceType = options.sourceType ?? 'custom';

  const db = {
    select(selection?: Record<string, unknown>) {
      return {
        from(table: unknown) {
          return {
            where() {
              return {
                limit() {
                  if (table === agent_environment_profiles) {
                    return Promise.resolve([{ id: TEST_PROFILE_ID }]);
                  }
                  if (table === agent_environment_profile_skills) {
                    skillSelections.push(selection);
                    if (!skillExists) return Promise.resolve([]);
                    if (!selection) {
                      return Promise.resolve([
                        {
                          id: 'skill_1',
                          profile_id: TEST_PROFILE_ID,
                          source_type: sourceType,
                          raw_markdown: '# body',
                          files: {},
                        },
                      ]);
                    }
                    return Promise.resolve([{ source_type: sourceType }]);
                  }
                  throw new Error('unexpected select table');
                },
              };
            },
          };
        },
      };
    },
    update(table: unknown) {
      if (table !== agent_environment_profile_skills) {
        throw new Error('unexpected update table');
      }
      return {
        set(values: Record<string, unknown>) {
          updates.push(values);
          return {
            where() {
              return {
                returning() {
                  return Promise.resolve([{ id: 'skill_1' }]);
                },
              };
            },
          };
        },
      };
    },
  } as unknown as WorkerDb;

  return { db, skillSelections, updates };
}

describe('updateSkill', () => {
  test('pre-check projects only source_type and updates a custom skill', async () => {
    const { db, skillSelections, updates } = createUpdateSkillDb({ sourceType: 'custom' });

    await updateSkill(
      db,
      TEST_PROFILE_ID,
      'skill_1',
      { description: 'Updated', enabled: false },
      OWNER
    );

    expect(skillSelections).toEqual([
      { source_type: agent_environment_profile_skills.source_type },
    ]);
    expect(updates).toEqual([{ description: 'Updated', enabled: false }]);
  });

  test('rejects modifying a skills.sh reference', async () => {
    const { db, updates } = createUpdateSkillDb({ sourceType: 'skills-sh' });

    await expect(
      updateSkill(db, TEST_PROFILE_ID, 'skill_1', { name: 'renamed' }, OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(updates).toEqual([]);
  });

  test('rejects a missing skill with NOT_FOUND', async () => {
    const { db } = createUpdateSkillDb({ skillExists: false });

    await expect(
      updateSkill(db, TEST_PROFILE_ID, 'missing', { enabled: false }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('parseSkillFrontmatter', () => {
  test('extracts name and description from YAML frontmatter', () => {
    expect(
      parseSkillFrontmatter('---\nname: deploy\ndescription: "Deploy services"\n---\nBody')
    ).toEqual({
      name: 'deploy',
      description: 'Deploy services',
    });
  });

  test('reads a +++ delimited frontmatter block', () => {
    expect(
      parseSkillFrontmatter('+++\nname: deploy\ndescription: Deploy services\n+++\nBody')
    ).toEqual({
      name: 'deploy',
      description: 'Deploy services',
    });
  });

  test('requires the closing delimiter to match the opener', () => {
    expect(parseSkillFrontmatter('---\nname: deploy\n+++\nBody')).toEqual({
      name: null,
      description: null,
    });
  });

  test('accepts delimiter lines with trailing horizontal whitespace', () => {
    expect(parseSkillFrontmatter('--- \t\nname: deploy\n--- \t\nBody')).toEqual({
      name: 'deploy',
      description: null,
    });
  });

  test('ignores long non-matching frontmatter lines', () => {
    expect(
      parseSkillFrontmatter(`---\n${'x'.repeat(100_000)}\ndescription: Ready\n---\nBody`)
    ).toEqual({
      name: null,
      description: 'Ready',
    });
  });

  test('returns null values for unterminated frontmatter-like input', () => {
    expect(parseSkillFrontmatter(`---\n${'\n\t'.repeat(50_000)}`)).toEqual({
      name: null,
      description: null,
    });
  });
});

describe.each(['custom', 'skills-sh'] as const)('%s skill cap enforcement', sourceType => {
  const createSkill: typeof createCustomSkill =
    sourceType === 'custom'
      ? createCustomSkill
      : (db, profileId, input, owner) =>
          createSkillsShSkill(
            db,
            profileId,
            skillsShInputSchema.parse({ source: `owner/repo@${input.name}` }),
            owner
          );

  test('stores a skill while the profile is below the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_SKILLS - 1);

    await expect(createSkill(db, TEST_PROFILE_ID, skillInput('deploy'), OWNER)).resolves.toEqual({
      id: expect.any(String),
    });
    expect(state.rowCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.lockCalls).toBe(1);
  });

  test('rejects a create at the cap without inserting', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_SKILLS);

    await expect(
      createSkill(db, TEST_PROFILE_ID, skillInput('deploy'), OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.rowCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.lockCalls).toBe(1);
  });

  test('keeps concurrent creates within the per-profile cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_SKILLS - 1);

    const results = await Promise.allSettled([
      createSkill(db, TEST_PROFILE_ID, skillInput('first'), OWNER),
      createSkill(db, TEST_PROFILE_ID, skillInput('second'), OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(state.rowCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.lockCalls).toBe(2);
  });
});
