import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db';
import { agent_environment_profiles } from '@kilocode/db/schema';
import type { ProfileOwner } from './types';
import {
  mergeExplicitProfileConfiguration,
  mergeProfileConfiguration,
  ProfileNotFoundError,
} from './profile-session-config';

const OWNER: ProfileOwner = { type: 'user', id: 'user-1' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const DEFAULT_PROFILE_ID = '22222222-2222-4222-8222-222222222222';
const BINDING_PROFILE_ID = '33333333-3333-4333-8333-333333333333';

function environmentVar(key: string, value: string) {
  return {
    key,
    value,
    isSecret: false,
    delivery: 'env' as const,
    allowedHosts: null,
    locations: null,
  };
}

type ProfileCandidateRow = {
  id: string;
  vars?: ReturnType<typeof environmentVar>[];
  commands?: string[];
  mcpServers?: unknown[];
  skills?: unknown[];
  agents?: unknown[];
  kiloCommands?: unknown[];
  instructions?: unknown[];
  repoBindingProfileId?: string | null;
  topProfileId?: string | null;
};

function profileRow(id: string, overrides: Partial<ProfileCandidateRow> = {}): ProfileCandidateRow {
  return {
    id,
    vars: [],
    commands: [],
    mcpServers: [],
    skills: [],
    agents: [],
    kiloCommands: [],
    instructions: [],
    repoBindingProfileId: null,
    topProfileId: null,
    ...overrides,
  };
}

/**
 * The merge resolves candidate layers and all collections in one SELECT. The
 * fake exposes the statement counters so tests can pin that exact query shape.
 */
function fakeDb(rows: ProfileCandidateRow[] = []) {
  const calls: Array<{
    selection: Record<string, unknown>;
    table: unknown;
    where: unknown;
    limit: number | undefined;
  }> = [];
  const limit = vi.fn(async () => rows);
  const select = vi.fn((selection: Record<string, unknown>) => {
    const call = {
      selection,
      table: undefined,
      where: undefined,
      limit: undefined,
    } as (typeof calls)[number];
    calls.push(call);
    return {
      from: vi.fn((table: unknown) => {
        call.table = table;
        return {
          where: vi.fn((where: unknown) => {
            call.where = where;
            return {
              limit: vi.fn(async (n: number) => {
                call.limit = n;
                return limit();
              }),
            };
          }),
        };
      }),
    };
  });
  const transaction = vi.fn(async () => {
    throw new Error('profile resolution must not open a transaction');
  });
  return { db: { select, transaction } as unknown as WorkerDb, select, limit, transaction, calls };
}

describe('explicit-profile-only resolution', () => {
  it('resolves no profile and issues no SQL when the caller names none', async () => {
    const { db, select, transaction } = fakeDb();

    const merged = await mergeExplicitProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged).toMatchObject({
      envVars: undefined,
      setupCommands: undefined,
      mcpServers: undefined,
      skills: undefined,
      agents: undefined,
    });
    expect(merged.resolvedProfileId).toBeUndefined();
    expect(select).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });

  it('uses only the named profile in one SELECT without a transaction', async () => {
    const { db, select, transaction, calls } = fakeDb([
      profileRow(PROFILE_ID, {
        topProfileId: PROFILE_ID,
        vars: [environmentVar('EXPLICIT_VAR', 'explicit')],
      }),
    ]);

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(merged.envVars).toEqual({ EXPLICIT_VAR: 'explicit' });
    expect(select).toHaveBeenCalledTimes(1);
    expect(calls[0].limit).toBe(2);
    expect(transaction).not.toHaveBeenCalled();

    const dialect = new PgDialect();
    const built = dialect.sqlToQuery(
      dialect.buildSelectQuery({
        table: agent_environment_profiles,
        fields: calls[0].selection,
        where: calls[0].where as SQL,
        limit: calls[0].limit,
        setOperators: [],
      })
    );
    // Every child collection subquery must correlate on the outer profile
    // row's qualified id; a bare `"id"` binds to the child table's own id.
    expect(built.sql).not.toMatch(/"profile_id"\s*=\s*"id"/);
    expect(
      (built.sql.match(/"agent_environment_profiles"\."id"/g) ?? []).length
    ).toBeGreaterThanOrEqual(7);
  });

  it('keeps the environment layer under the explicit profile', async () => {
    const { db } = fakeDb([
      profileRow(PROFILE_ID, {
        topProfileId: PROFILE_ID,
        vars: [environmentVar('EXPLICIT_VAR', 'explicit')],
      }),
    ]);

    const merged = await mergeExplicitProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      environment: {
        envVars: { ENVIRONMENT_VAR: 'environment' },
        setupCommands: ['environment-setup'],
        startCommands: ['environment-start'],
      },
    });

    expect(merged.envVars).toEqual({
      ENVIRONMENT_VAR: 'environment',
      EXPLICIT_VAR: 'explicit',
    });
    expect(merged.setupCommands).toEqual(['environment-setup']);
    expect(merged.startCommands).toEqual(['environment-start']);
    expect(merged.environmentSetupCommandCount).toBe(1);
  });

  it('throws when a named profile is inaccessible even if a repo binding matched', async () => {
    const { db, select, calls } = fakeDb([
      profileRow(BINDING_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: null,
        vars: [environmentVar('BINDING_VAR', 'binding')],
      }),
    ]);

    await expect(
      mergeExplicitProfileConfiguration(db, {
        profileId: PROFILE_ID,
        owner: OWNER,
        repoFullName: 'o/r',
        platform: 'github',
      })
    ).rejects.toThrow(ProfileNotFoundError);
    expect(select).toHaveBeenCalledTimes(1);
    const dialect = new PgDialect();
    const topSelection = dialect.sqlToQuery(calls[0].selection.topProfileId as SQL);
    expect(topSelection.sql).toContain('"owned_by_user_id"');
    expect(topSelection.params).toContain(OWNER.id);
    expect(topSelection.params).toContain(PROFILE_ID);
  });

  it('throws when the named profile is inaccessible even if the repo binding points at it', async () => {
    const { db, select } = fakeDb([
      profileRow(PROFILE_ID, {
        repoBindingProfileId: PROFILE_ID,
        topProfileId: null,
      }),
    ]);

    await expect(
      mergeProfileConfiguration(db, {
        profileId: PROFILE_ID,
        owner: OWNER,
        repoFullName: 'o/r',
        platform: 'github',
      })
    ).rejects.toThrow(ProfileNotFoundError);
    expect(select).toHaveBeenCalledTimes(1);
  });
});

describe('the Web and session resolution', () => {
  it('resolves repo binding plus default in a single SELECT without a transaction', async () => {
    const { db, select, transaction } = fakeDb([
      profileRow(BINDING_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: DEFAULT_PROFILE_ID,
        vars: [environmentVar('BINDING_VAR', 'binding'), environmentVar('SHARED', 'from-binding')],
      }),
      profileRow(DEFAULT_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: DEFAULT_PROFILE_ID,
        vars: [environmentVar('SHARED', 'from-default'), environmentVar('DEFAULT_VAR', 'default')],
      }),
    ]);

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({
      BINDING_VAR: 'binding',
      SHARED: 'from-default',
      DEFAULT_VAR: 'default',
    });
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
    expect(select).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('keeps the binding as base and the explicit profile as top in one SELECT', async () => {
    const { db, select } = fakeDb([
      profileRow(BINDING_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: PROFILE_ID,
        vars: [environmentVar('SHARED', 'from-binding')],
      }),
      profileRow(PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: PROFILE_ID,
        vars: [environmentVar('SHARED', 'from-explicit')],
      }),
    ]);

    const merged = await mergeProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(merged.envVars).toEqual({ SHARED: 'from-explicit' });
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('preserves base < top precedence and [base, top] skippedAgentSlugs even when DB returns [top, base]', async () => {
    const { db, select } = fakeDb([
      profileRow(DEFAULT_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: DEFAULT_PROFILE_ID,
        vars: [environmentVar('SHARED', 'from-default')],
        commands: ['default-cmd'],
        agents: [
          { slug: 'code', name: 'Reserved Top', config: { prompt: 'ignored' } },
          { slug: 'reviewer', name: 'Reviewer Top', config: { prompt: 'top prompt' } },
        ],
        mcpServers: [
          {
            name: 'shared-mcp',
            type: 'local',
            enabled: true,
            timeout: null,
            config: { command: ['node', 'top.js'] },
          },
        ],
        skills: [
          {
            name: 'deploy',
            sourceType: 'skills-sh',
            sourceUrl: 'https://skills.sh/owner/repo/deploy',
            rawMarkdown: '',
            files: {},
          },
        ],
      }),
      profileRow(BINDING_PROFILE_ID, {
        repoBindingProfileId: BINDING_PROFILE_ID,
        topProfileId: DEFAULT_PROFILE_ID,
        vars: [environmentVar('SHARED', 'from-binding')],
        commands: ['binding-cmd'],
        agents: [
          { slug: 'ask', name: 'Reserved Base', config: { prompt: 'ignored' } },
          { slug: 'reviewer', name: 'Reviewer Base', config: { prompt: 'base prompt' } },
        ],
        mcpServers: [
          {
            name: 'shared-mcp',
            type: 'local',
            enabled: true,
            timeout: 5000,
            config: { command: ['node', 'base.js'] },
          },
        ],
        skills: [
          {
            name: 'custom-skill',
            sourceType: 'custom',
            sourceUrl: null,
            rawMarkdown: '# Custom',
            files: { 'valid.md': 'ok', '../escape.md': 'dropped' },
          },
        ],
      }),
    ]);

    const merged = await mergeProfileConfiguration(db, {
      owner: OWNER,
      repoFullName: '  Org/Repo  ',
      platform: 'github',
    });

    expect(select).toHaveBeenCalledTimes(1);
    expect(merged.envVars).toEqual({ SHARED: 'from-default' });
    expect(merged.setupCommands).toEqual(['binding-cmd', 'default-cmd']);
    expect(merged.skippedAgentSlugs).toEqual(['ask', 'code']);
    expect(merged.agents).toEqual([
      { slug: 'reviewer', name: 'Reviewer Top', config: { prompt: 'top prompt' } },
    ]);
    expect(merged.mcpServers).toEqual([
      {
        name: 'shared-mcp',
        type: 'local',
        enabled: true,
        timeout: undefined,
        command: ['node', 'top.js'],
        environment: undefined,
      },
    ]);
    expect(merged.skills).toEqual([
      { name: 'custom-skill', rawMarkdown: '# Custom', files: { 'valid.md': 'ok' } },
      { name: 'deploy', source: 'owner/repo' },
    ]);
    expect(merged.resolvedProfileId).toBe(DEFAULT_PROFILE_ID);
  });

  it('deduplicates when repo binding equals the top profile', async () => {
    const { db, select } = fakeDb([
      profileRow(PROFILE_ID, {
        repoBindingProfileId: PROFILE_ID,
        topProfileId: PROFILE_ID,
        commands: ['only-once'],
      }),
    ]);

    const merged = await mergeProfileConfiguration(db, {
      profileId: PROFILE_ID,
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
    });

    expect(select).toHaveBeenCalledTimes(1);
    expect(merged.setupCommands).toEqual(['only-once']);
    expect(merged.resolvedProfileId).toBe(PROFILE_ID);
  });

  it('emits personal-over-org coalesce default SQL, canonical repo lookup, and V2 binding suppression', async () => {
    const dialect = new PgDialect();
    const orgOwner: ProfileOwner = { type: 'organization', id: 'org-1' };

    const { db: orgDb, calls: orgCalls } = fakeDb();
    await mergeProfileConfiguration(orgDb, {
      owner: orgOwner,
      userId: 'user-1',
      repoFullName: '  MyOrg/MyRepo  ',
      platform: 'gitlab',
    });
    const bindingQuery = dialect.sqlToQuery(orgCalls[0].selection.repoBindingProfileId as SQL);
    expect(bindingQuery.params).toContain('myorg/myrepo');
    expect(bindingQuery.params).toContain('gitlab');
    const defaultQuery = dialect.sqlToQuery(orgCalls[0].selection.topProfileId as SQL);
    expect(defaultQuery.sql).toMatch(/^coalesce\(/);
    expect(defaultQuery.params).toEqual(['user-1', true, 'org-1', true]);

    const { db: v2Db, calls: v2Calls } = fakeDb();
    await mergeProfileConfiguration(v2Db, {
      owner: OWNER,
      repoFullName: 'o/r',
      platform: 'github',
      environment: {
        repositories: [
          {
            identity: { platform: 'github', repoFullName: 'o/r' },
            repoFullName: 'o/r',
            leaf: 'r',
          },
        ],
      },
    });
    const v2Binding = dialect.sqlToQuery(v2Calls[0].selection.repoBindingProfileId as SQL);
    expect(v2Binding.sql).toBe('null::uuid');
  });
});
