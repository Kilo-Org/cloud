import { describe, expect, test } from 'vitest';
import {
  parseSkillFrontmatter,
  MAX_PROFILE_SKILLS,
  getProfileSkills,
  createCustomSkill,
  createSkillsShSkill,
  skillsShInputSchema,
  type SkillCustomInput,
} from './profile-skills-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profile_skills, agent_environment_profiles } from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

function skillInput(name: string): SkillCustomInput {
  return { name, rawMarkdown: `# ${name}` };
}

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

describe('getProfileSkills ownership and query shape', () => {
  const DIALECT = new PgDialect();
  type SkillsQuery = {
    selection: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
  };

  function createGetSkillsDb(rows: unknown[]) {
    const queries: SkillsQuery[] = [];
    const db = {
      select(selection: Record<string, unknown>) {
        const entry = { selection } as SkillsQuery;
        const query = {
          from(table: unknown) {
            entry.table = table;
            queries.push(entry);
            return query;
          },
          leftJoin(table: unknown, condition: unknown) {
            entry.joinTable = table;
            entry.joinCondition = condition;
            return query;
          },
          where(condition: unknown) {
            entry.where = condition;
            return query;
          },
          orderBy(column: unknown) {
            entry.orderBy = column;
            return Promise.resolve(rows);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  const storedSkill = {
    id: 'skill_1',
    profile_id: TEST_PROFILE_ID,
    name: 'deploy',
    description: 'Deploy services',
    source_type: 'custom',
    source_url: null,
    raw_markdown: '# Deploy',
    files: { 'run.sh': 'echo ok' },
    enabled: true,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  test('resolves an owned profile and its skills in one LEFT JOIN query', async () => {
    const { db, queries } = createGetSkillsDb([{ profileId: TEST_PROFILE_ID, skill: storedSkill }]);

    await expect(getProfileSkills(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: 'skill_1',
        name: 'deploy',
        description: 'Deploy services',
        sourceType: 'custom',
        sourceUrl: null,
        rawMarkdown: '# Deploy',
        files: { 'run.sh': 'echo ok' },
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_skills);
    const joinSql = DIALECT.sqlToQuery(queries[0].joinCondition as SQL).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_skills"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
    expect(DIALECT.sqlToQuery(sql`${queries[0].orderBy as SQL}`).sql.toLowerCase()).toContain(
      '"name"'
    );
  });

  test('returns an empty list for an accessible profile with no skills', async () => {
    const { db, queries } = createGetSkillsDb([{ profileId: TEST_PROFILE_ID, skill: null }]);

    await expect(getProfileSkills(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createGetSkillsDb([]);

    await expect(getProfileSkills(db, TEST_PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });
});
