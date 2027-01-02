import { agent_environment_profile_skills, agent_environment_profiles } from '@kilocode/db/schema';
import type { WorkerDb } from '@kilocode/db';
import { MAX_PROFILE_SKILLS } from '@kilocode/cloud-agent-profile';
import { createCloudProfileStore, type KFactorySkillSyncPlan } from './profile-store';

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = 'user-other';
const OWNER_ID = 'user-owner';

type StoredProfile = {
  id: string;
  name: string;
  owned_by_user_id: string | null;
  owned_by_organization_id: string | null;
};

type StoredSkill = {
  id: string;
  profile_id: string;
  name: string;
  description: string | null;
  source_type: 'custom' | 'marketplace' | 'skills-sh';
  source_url: string | null;
  raw_markdown: string;
  files: Record<string, string>;
  enabled: boolean;
};

type Token =
  | { kind: 'column'; name: string }
  | { kind: 'param'; value: unknown }
  | { kind: 'text'; value: string };

function flattenQueryTokens(node: unknown, tokens: Token[] = []): Token[] {
  if (Array.isArray(node)) {
    for (const item of node) flattenQueryTokens(item, tokens);
    return tokens;
  }
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    tokens.push({ kind: 'param', value: node });
    return tokens;
  }
  if (typeof node !== 'object' || node === null) return tokens;
  const record = node as Record<string, unknown>;
  if (Array.isArray(record.queryChunks)) {
    for (const chunk of record.queryChunks) flattenQueryTokens(chunk, tokens);
    return tokens;
  }
  if (typeof record.name === 'string' && 'table' in record && 'columnType' in record) {
    tokens.push({ kind: 'column', name: record.name });
    return tokens;
  }
  if ('value' in record && 'encoder' in record) {
    tokens.push({ kind: 'param', value: record.value });
    return tokens;
  }
  if (Array.isArray(record.value)) {
    tokens.push({ kind: 'text', value: record.value.join('') });
    return tokens;
  }
  return tokens;
}

type ParsedCondition = {
  equals: Array<{ column: string; value: unknown }>;
  in: Array<{ column: string; values: unknown[] }>;
  isNull: string[];
  isNotNull: string[];
};

function parseCondition(condition: unknown): ParsedCondition {
  const parsed: ParsedCondition = { equals: [], in: [], isNull: [], isNotNull: [] };
  if (condition === undefined) return parsed;
  const tokens = flattenQueryTokens(condition);
  if (tokens.some(token => token.kind === 'text' && token.value.trim() === 'false')) return parsed;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (!token || token.kind !== 'column') {
      index += 1;
      continue;
    }
    const operator = tokens[index + 1];
    if (!operator || operator.kind !== 'text') {
      throw new Error(`Unsupported condition near column ${token.name}`);
    }
    if (/^\s*=\s*$/.test(operator.value)) {
      const value = tokens[index + 2];
      if (!value || value.kind !== 'param') {
        throw new Error(`Unsupported equality condition for column ${token.name}`);
      }
      parsed.equals.push({ column: token.name, value: value.value });
      index += 3;
      continue;
    }
    if (operator.value.includes(' in ')) {
      const values: unknown[] = [];
      let cursor = index + 2;
      while (cursor < tokens.length) {
        const next = tokens[cursor];
        if (next && next.kind === 'text' && next.value.includes(')')) {
          cursor += 1;
          break;
        }
        if (next && next.kind === 'param') {
          if (Array.isArray(next.value)) values.push(...next.value);
          else values.push(next.value);
        }
        cursor += 1;
      }
      parsed.in.push({ column: token.name, values });
      index = cursor;
      continue;
    }
    if (/^\s+is\s+null\s*$/i.test(operator.value)) {
      parsed.isNull.push(token.name);
      index += 2;
      continue;
    }
    if (/^\s+is\s+not\s+null\s*$/i.test(operator.value)) {
      parsed.isNotNull.push(token.name);
      index += 2;
      continue;
    }
    throw new Error(`Unsupported condition operator ${operator.value} for column ${token.name}`);
  }
  return parsed;
}

function rowMatches(row: Record<string, unknown>, condition: ParsedCondition): boolean {
  return (
    condition.equals.every(item => row[item.column] === item.value) &&
    condition.in.every(item => item.values.includes(row[item.column])) &&
    condition.isNull.every(column => row[column] === null) &&
    condition.isNotNull.every(column => row[column] !== null)
  );
}

function projectRow(
  row: Record<string, unknown>,
  selection: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!selection) return { ...row };
  const projected: Record<string, unknown> = {};
  for (const [key, column] of Object.entries(selection)) {
    if (
      typeof column === 'object' &&
      column !== null &&
      'name' in column &&
      typeof (column as { name: unknown }).name === 'string'
    ) {
      projected[key] = row[(column as { name: string }).name];
    } else {
      projected[key] = column;
    }
  }
  return projected;
}

function selectionIsCount(selection: Record<string, unknown> | undefined): boolean {
  if (!selection) return false;
  return Object.values(selection).some(value =>
    flattenQueryTokens(value).some(
      token => token.kind === 'text' && token.value.toLowerCase().includes('count(')
    )
  );
}

function cloneSkill(skill: StoredSkill): StoredSkill {
  return { ...skill, files: { ...skill.files } };
}

function createFakeProfileDb(
  options: {
    profileOwnerId?: string;
    skills?: StoredSkill[];
    profiles?: StoredProfile[];
  } = {}
) {
  const profiles: StoredProfile[] = (
    options.profiles ?? [
      {
        id: PROFILE_ID,
        name: 'Test Profile',
        owned_by_user_id: options.profileOwnerId ?? OWNER_ID,
        owned_by_organization_id: null,
      },
    ]
  ).map(profile => ({ ...profile }));
  let skills = (options.skills ?? []).map(cloneSkill);
  let nextId = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const state = {
    statements: 0,
    transactions: 0,
    locks: 0,
    ambiguousCommitOnce: false,
    failNextBatchUpdate: false,
    failUpdateForSkillOnce: null as string | null,
    get skills(): readonly StoredSkill[] {
      return skills.map(cloneSkill);
    },
    get skillCount() {
      return skills.length;
    },
  };

  function makeSelect(selection?: Record<string, unknown>) {
    let table: unknown;
    let condition: unknown;
    const builder = {
      from(nextTable: unknown) {
        table = nextTable;
        return builder;
      },
      where(nextCondition: unknown) {
        condition = nextCondition;
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        state.locks += 1;
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
        return Promise.resolve()
          .then(() => {
            state.statements += 1;
            const parsed = parseCondition(condition);
            const rows: Array<Record<string, unknown>> =
              table === agent_environment_profiles
                ? profiles.map(profile => ({ ...profile }))
                : table === agent_environment_profile_skills
                  ? skills.map(skill => ({ ...cloneSkill(skill) }))
                  : (() => {
                      throw new Error('Unexpected table in select');
                    })();
            const matched = rows.filter(row => rowMatches(row, parsed));
            if (selectionIsCount(selection)) {
              const key = Object.keys(selection ?? { n: true })[0] ?? 'n';
              return [{ [key]: matched.length }];
            }
            return matched.map(row => projectRow(row, selection));
          })
          .then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function makeInsert(table: unknown) {
    let rows: Array<Record<string, unknown>> = [];
    let onConflictDoNothing = false;
    const builder = {
      values(nextRows: Array<Record<string, unknown>> | Record<string, unknown>) {
        rows = Array.isArray(nextRows) ? nextRows : [nextRows];
        return builder;
      },
      onConflictDoNothing() {
        onConflictDoNothing = true;
        return builder;
      },
      returning(selection?: Record<string, unknown>) {
        return Promise.resolve().then(() => {
          state.statements += 1;
          if (table !== agent_environment_profile_skills) {
            throw new Error('Unexpected table in insert');
          }
          const inserted: StoredSkill[] = [];
          for (const row of rows) {
            const profileId = String(row.profile_id);
            const name = String(row.name);
            if (skills.some(skill => skill.profile_id === profileId && skill.name === name)) {
              if (onConflictDoNothing) continue;
              throw new Error('Simulated unique violation');
            }
            nextId += 1;
            const created: StoredSkill = {
              id: `skill-${nextId}`,
              profile_id: profileId,
              name,
              description: typeof row.description === 'string' ? row.description : null,
              source_type:
                row.source_type === 'marketplace' || row.source_type === 'skills-sh'
                  ? row.source_type
                  : 'custom',
              source_url: typeof row.source_url === 'string' ? row.source_url : null,
              raw_markdown: String(row.raw_markdown),
              files:
                typeof row.files === 'object' && row.files !== null
                  ? { ...(row.files as Record<string, string>) }
                  : {},
              enabled: typeof row.enabled === 'boolean' ? row.enabled : true,
            };
            skills.push(created);
            inserted.push(created);
          }
          return inserted.map(skill =>
            projectRow(skill as unknown as Record<string, unknown>, selection)
          );
        });
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
        return builder.returning().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function makeUpdate(table: unknown) {
    let values: Record<string, unknown> = {};
    let condition: unknown;
    const builder = {
      set(nextValues: Record<string, unknown>) {
        values = nextValues;
        return builder;
      },
      where(nextCondition: unknown) {
        condition = nextCondition;
        return builder;
      },
      returning(selection?: Record<string, unknown>) {
        return Promise.resolve().then(() => {
          state.statements += 1;
          if (table !== agent_environment_profile_skills) {
            throw new Error('Unexpected table in update');
          }
          const rawValue = values.raw_markdown;
          let caseValues: Map<string, string> | null = null;
          if (rawValue && typeof rawValue === 'object' && 'queryChunks' in rawValue) {
            if (state.failNextBatchUpdate) {
              state.failNextBatchUpdate = false;
              throw new Error('Simulated batch update failure');
            }
            const params = flattenQueryTokens(rawValue)
              .filter(token => token.kind === 'param')
              .map(token => token.value);
            caseValues = new Map<string, string>();
            for (let index = 0; index + 1 < params.length; index += 2) {
              caseValues.set(String(params[index]), String(params[index + 1]));
            }
          }
          const parsed = parseCondition(condition);
          const matched = skills.filter(skill =>
            rowMatches(skill as unknown as Record<string, unknown>, parsed)
          );
          if (
            state.failUpdateForSkillOnce &&
            matched.some(skill => skill.id === state.failUpdateForSkillOnce)
          ) {
            state.failUpdateForSkillOnce = null;
            throw new Error('Simulated per-skill update failure');
          }
          for (const skill of matched) {
            if (caseValues) {
              const next = caseValues.get(skill.id);
              if (next !== undefined) skill.raw_markdown = next;
            } else {
              for (const [key, value] of Object.entries(values)) {
                if (key === 'files') {
                  skill.files = { ...(value as Record<string, string>) };
                } else if (key === 'raw_markdown') {
                  skill.raw_markdown = String(value);
                } else if (key === 'description') {
                  skill.description = value as string | null;
                } else if (key === 'enabled') {
                  skill.enabled = Boolean(value);
                } else if (key === 'name') {
                  skill.name = String(value);
                }
              }
            }
          }
          return matched.map(skill =>
            projectRow(skill as unknown as Record<string, unknown>, selection)
          );
        });
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
        return builder.returning().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function makeDelete(table: unknown) {
    let condition: unknown;
    const builder = {
      where(nextCondition: unknown) {
        condition = nextCondition;
        return builder;
      },
      returning(selection?: Record<string, unknown>) {
        return Promise.resolve().then(() => {
          state.statements += 1;
          if (table !== agent_environment_profile_skills) {
            throw new Error('Unexpected table in delete');
          }
          const parsed = parseCondition(condition);
          const matched = skills.filter(skill =>
            rowMatches(skill as unknown as Record<string, unknown>, parsed)
          );
          const matchedIds = new Set(matched.map(skill => skill.id));
          skills = skills.filter(skill => !matchedIds.has(skill.id));
          return matched.map(skill =>
            projectRow(skill as unknown as Record<string, unknown>, selection)
          );
        });
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
        return builder.returning().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const channel = {
    select: (selection?: Record<string, unknown>) => makeSelect(selection),
    insert: (table: unknown) => makeInsert(table),
    update: (table: unknown) => makeUpdate(table),
    delete: (table: unknown) => makeDelete(table),
    execute: () => Promise.resolve(),
  };

  const db = {
    ...channel,
    transaction: <T>(work: (tx: typeof channel) => Promise<T>): Promise<T> => {
      state.transactions += 1;
      const run = tail.then(async () => {
        const snapshot = skills.map(cloneSkill);
        let result: T;
        try {
          result = await work(channel);
        } catch (error) {
          skills = snapshot;
          throw error;
        }
        if (state.ambiguousCommitOnce) {
          state.ambiguousCommitOnce = false;
          throw new Error('Simulated ambiguous commit outcome');
        }
        return result;
      });
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };

  return { db: db as unknown as WorkerDb, state };
}

function skill(overrides: Partial<StoredSkill> & { id: string; name: string }): StoredSkill {
  return {
    profile_id: PROFILE_ID,
    description: null,
    source_type: 'custom',
    source_url: null,
    raw_markdown: `# ${overrides.name}`,
    files: {},
    enabled: true,
    ...overrides,
  };
}

function createStore(db: WorkerDb, ownerId = OWNER_ID) {
  return createCloudProfileStore({ db, ownerId, encryption: '' });
}

const EMPTY_PLAN: KFactorySkillSyncPlan = { deletes: [], updates: [], creates: [] };

describe('KFactory cloud profile store skill synchronization', () => {
  it('applies mixed create, update and delete work in one transaction with bounded statements', async () => {
    const { db, state } = createFakeProfileDb({
      skills: [
        skill({
          id: 'skill-keep',
          name: 'keep-me',
          raw_markdown: 'Keep',
          description: 'Keep description',
          files: { 'notes.md': 'keep file' },
          enabled: false,
        }),
        skill({
          id: 'skill-update',
          name: 'update-me',
          raw_markdown: 'Old markdown',
          description: 'Original description',
          files: { 'guide.md': 'guide' },
          enabled: false,
        }),
        skill({ id: 'skill-delete', name: 'delete-me', raw_markdown: 'Remove' }),
      ],
    });
    const store = createStore(db);

    const result = await store.syncSkills(PROFILE_ID, {
      deletes: [{ name: 'delete-me', skillId: 'skill-delete' }],
      updates: [{ name: 'update-me', skillId: 'skill-update', rawMarkdown: 'New markdown' }],
      creates: [{ name: 'create-me', rawMarkdown: 'Created markdown' }],
    });

    expect(result.deletes).toEqual([
      { name: 'delete-me', skillId: 'skill-delete', status: 'deleted' },
    ]);
    expect(result.updates).toEqual([
      {
        name: 'update-me',
        skillId: 'skill-update',
        rawMarkdown: 'New markdown',
        status: 'updated',
      },
    ]);
    expect(result.creates).toEqual([
      expect.objectContaining({ name: 'create-me', status: 'created' }),
    ]);
    const created = result.creates[0];
    if (!created || created.status !== 'created') throw new Error('Expected created skill');

    expect(state.transactions).toBe(1);
    expect(state.locks).toBe(1);
    expect(state.statements).toBe(5);

    const stored = state.skills;
    expect(stored.map(row => row.name).sort()).toEqual(['create-me', 'keep-me', 'update-me']);
    const untouched = stored.find(row => row.name === 'keep-me');
    expect(untouched).toEqual({
      ...skill({
        id: 'skill-keep',
        name: 'keep-me',
        raw_markdown: 'Keep',
        description: 'Keep description',
        files: { 'notes.md': 'keep file' },
        enabled: false,
      }),
    });
    const updated = stored.find(row => row.name === 'update-me');
    expect(updated).toEqual({
      ...skill({
        id: 'skill-update',
        name: 'update-me',
        raw_markdown: 'New markdown',
        description: 'Original description',
        files: { 'guide.md': 'guide' },
        enabled: false,
      }),
    });
    expect(stored.find(row => row.name === 'delete-me')).toBeUndefined();
    const inserted = stored.find(row => row.name === 'create-me');
    expect(inserted).toEqual({
      ...skill({
        id: created.id,
        name: 'create-me',
        raw_markdown: 'Created markdown',
      }),
    });
  });

  it('keeps statement and transaction counts flat as the number of changed skills grows', async () => {
    const buildWorkload = (count: number) => {
      const skills: StoredSkill[] = [];
      for (let index = 0; index < count; index += 1) {
        skills.push(skill({ id: `skill-${index}`, name: `skill-${index}`, raw_markdown: 'old' }));
      }
      const plan: KFactorySkillSyncPlan = {
        deletes: skills.slice(0, count - 2).map(row => ({ name: row.name, skillId: row.id })),
        updates: skills
          .slice(Math.max(0, count - 2), Math.max(0, count - 1))
          .map(row => ({ name: row.name, skillId: row.id, rawMarkdown: 'updated' })),
        creates: [
          { name: 'new-a', rawMarkdown: 'new a' },
          { name: 'new-b', rawMarkdown: 'new b' },
        ],
      };
      return { skills, plan };
    };

    const small = buildWorkload(4);
    const smallDb = createFakeProfileDb({ skills: small.skills });
    const smallStore = createStore(smallDb.db);
    const smallResult = await smallStore.syncSkills(PROFILE_ID, small.plan);
    expect(smallResult.creates.every(item => item.status === 'created')).toBe(true);
    expect(smallDb.state.skills).toHaveLength(4);

    const large = buildWorkload(20);
    const largeDb = createFakeProfileDb({ skills: large.skills });
    const largeStore = createStore(largeDb.db);
    const largeResult = await largeStore.syncSkills(PROFILE_ID, large.plan);
    expect(largeResult.creates.every(item => item.status === 'created')).toBe(true);
    expect(largeDb.state.skills).toHaveLength(4);

    const normalizeContents = (rows: readonly StoredSkill[]) =>
      rows
        .map(row => [row.name.startsWith('new-') ? row.name : 'existing', row.raw_markdown])
        .sort();
    const expectedContents = [
      ['existing', 'old'],
      ['existing', 'updated'],
      ['new-a', 'new a'],
      ['new-b', 'new b'],
    ];
    expect(smallDb.state.statements).toBe(largeDb.state.statements);
    expect(smallDb.state.transactions).toBe(1);
    expect(largeDb.state.transactions).toBe(1);
    expect(largeDb.state.statements).toBeLessThanOrEqual(5);
    expect(largeDb.state.locks).toBe(1);
    expect(normalizeContents(smallDb.state.skills)).toEqual(expectedContents);
    expect(normalizeContents(largeDb.state.skills)).toEqual(expectedContents);
  });

  it('skips the write transaction when the plan has no skill mutations', async () => {
    const { db, state } = createFakeProfileDb({
      skills: [skill({ id: 'skill-a', name: 'skill-a' })],
    });
    const store = createStore(db);

    await expect(store.syncSkills(PROFILE_ID, EMPTY_PLAN)).resolves.toEqual(EMPTY_PLAN);
    expect(state.transactions).toBe(0);
    expect(state.statements).toBe(0);
    expect(state.locks).toBe(0);
    expect(state.skills).toHaveLength(1);
  });

  it('recounts under the lock, applies deletions before creates and enforces the remaining cap', async () => {
    const skills: StoredSkill[] = [];
    for (let index = 0; index < MAX_PROFILE_SKILLS; index += 1) {
      skills.push(skill({ id: `skill-${index}`, name: `skill-${index}` }));
    }
    const { db, state } = createFakeProfileDb({ skills });
    const store = createStore(db);

    const result = await store.syncSkills(PROFILE_ID, {
      deletes: [{ name: 'skill-0', skillId: 'skill-0' }],
      updates: [],
      creates: [
        { name: 'replacement', rawMarkdown: 'replacement' },
        { name: 'over-cap', rawMarkdown: 'over cap' },
      ],
    });

    expect(result.deletes).toEqual([{ name: 'skill-0', skillId: 'skill-0', status: 'deleted' }]);
    expect(result.creates.map(item => [item.name, item.status])).toEqual([
      ['replacement', 'created'],
      ['over-cap', 'limit_reached'],
    ]);
    expect(state.skillCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.skills.some(row => row.name === 'skill-0')).toBe(false);
    expect(state.skills.some(row => row.name === 'replacement')).toBe(true);
    expect(state.skills.some(row => row.name === 'over-cap')).toBe(false);
    expect(state.transactions).toBe(1);
    expect(state.statements).toBe(4);
  });

  it('does not let conflicting creates consume remaining cap headroom', async () => {
    const skills: StoredSkill[] = [];
    for (let index = 0; index < MAX_PROFILE_SKILLS - 1; index += 1) {
      skills.push(skill({ id: `skill-${index}`, name: `skill-${index}` }));
    }
    const { db, state } = createFakeProfileDb({ skills });
    const store = createStore(db);

    const result = await store.syncSkills(PROFILE_ID, {
      deletes: [],
      updates: [],
      creates: [
        { name: 'skill-0', rawMarkdown: 'Conflicting' },
        { name: 'fresh', rawMarkdown: 'Fresh' },
      ],
    });

    expect(result.creates.map(item => [item.name, item.status])).toEqual([
      ['skill-0', 'conflict'],
      ['fresh', 'created'],
    ]);
    expect(state.skillCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.skills.find(row => row.name === 'skill-0')?.raw_markdown).toBe('# skill-0');
    expect(state.skills.some(row => row.name === 'fresh')).toBe(true);
  });

  it('keeps concurrent creates within the cap by serializing on the profile row', async () => {
    const initial: StoredSkill[] = [];
    for (let index = 0; index < MAX_PROFILE_SKILLS - 1; index += 1) {
      initial.push(skill({ id: `skill-${index}`, name: `skill-${index}` }));
    }
    const { db, state } = createFakeProfileDb({ skills: initial });
    const store = createStore(db);

    const results = await Promise.all([
      store.syncSkills(PROFILE_ID, {
        deletes: [],
        updates: [],
        creates: [{ name: 'first', rawMarkdown: 'first' }],
      }),
      store.syncSkills(PROFILE_ID, {
        deletes: [],
        updates: [],
        creates: [{ name: 'second', rawMarkdown: 'second' }],
      }),
    ]);

    expect(results.map(result => result.creates[0]?.status)).toEqual(['created', 'limit_reached']);
    expect(state.skillCount).toBe(MAX_PROFILE_SKILLS);
    expect(state.transactions).toBe(2);
    expect(state.locks).toBe(2);
    expect(state.skills.some(row => row.name === 'first')).toBe(true);
    expect(state.skills.some(row => row.name === 'second')).toBe(false);
  });

  it('rejects writes to a profile owned by another user without changing skills', async () => {
    const { db, state } = createFakeProfileDb({
      profileOwnerId: OTHER_USER_ID,
      skills: [skill({ id: 'skill-a', name: 'skill-a', raw_markdown: 'original' })],
    });
    const store = createStore(db, OWNER_ID);

    await expect(
      store.syncSkills(PROFILE_ID, {
        deletes: [{ name: 'skill-a', skillId: 'skill-a' }],
        updates: [],
        creates: [{ name: 'new-skill', rawMarkdown: 'new' }],
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    expect(state.skills).toHaveLength(1);
    expect(state.skills[0]).toMatchObject({ name: 'skill-a', raw_markdown: 'original' });
    expect(state.transactions).toBe(1);
    expect(state.locks).toBe(1);
  });

  it('reports set-based collisions and missing rows per item without aborting the rest', async () => {
    const { db, state } = createFakeProfileDb({
      skills: [
        skill({ id: 'skill-existing', name: 'existing', raw_markdown: 'Existing' }),
        skill({ id: 'skill-update', name: 'update-me', raw_markdown: 'Old' }),
      ],
    });
    const store = createStore(db);

    const result = await store.syncSkills(PROFILE_ID, {
      deletes: [{ name: 'missing-delete', skillId: 'skill-missing' }],
      updates: [
        { name: 'missing-update', skillId: 'skill-gone', rawMarkdown: 'Never' },
        { name: 'update-me', skillId: 'skill-update', rawMarkdown: 'New' },
      ],
      creates: [
        { name: 'existing', rawMarkdown: 'Conflicting' },
        { name: 'fresh', rawMarkdown: 'Fresh' },
      ],
    });

    expect(result.deletes).toEqual([
      { name: 'missing-delete', skillId: 'skill-missing', status: 'not_found' },
    ]);
    expect(result.updates).toEqual([
      {
        name: 'missing-update',
        skillId: 'skill-gone',
        rawMarkdown: 'Never',
        status: 'not_found',
      },
      {
        name: 'update-me',
        skillId: 'skill-update',
        rawMarkdown: 'New',
        status: 'updated',
      },
    ]);
    expect(result.creates.map(item => [item.name, item.status])).toEqual([
      ['existing', 'conflict'],
      ['fresh', 'created'],
    ]);
    expect(state.transactions).toBe(1);
    expect(state.statements).toBe(5);
    expect(state.skills.map(row => [row.name, row.raw_markdown]).sort()).toEqual([
      ['existing', 'Existing'],
      ['fresh', 'Fresh'],
      ['update-me', 'New'],
    ]);
  });

  it('falls back per item only after a confirmed rollback and preserves partial progress on retry', async () => {
    const { db, state } = createFakeProfileDb({
      skills: [
        skill({ id: 'skill-delete', name: 'delete-me' }),
        skill({ id: 'skill-update', name: 'update-me', raw_markdown: 'Old' }),
      ],
    });
    const store = createStore(db);
    const plan: KFactorySkillSyncPlan = {
      deletes: [{ name: 'delete-me', skillId: 'skill-delete' }],
      updates: [{ name: 'update-me', skillId: 'skill-update', rawMarkdown: 'New' }],
      creates: [{ name: 'create-me', rawMarkdown: 'Created' }],
    };

    state.failNextBatchUpdate = true;
    state.failUpdateForSkillOnce = 'skill-update';
    const first = await store.syncSkills(PROFILE_ID, plan);
    expect(first.deletes[0]?.status).toBe('deleted');
    expect(first.updates[0]?.status).toBe('failed');
    expect(first.creates[0]?.status).toBe('created');
    expect(state.transactions).toBe(2);
    expect(state.skills.map(row => [row.name, row.raw_markdown]).sort()).toEqual([
      ['create-me', 'Created'],
      ['update-me', 'Old'],
    ]);

    const retry = await store.syncSkills(PROFILE_ID, {
      deletes: [],
      updates: [{ name: 'update-me', skillId: 'skill-update', rawMarkdown: 'New' }],
      creates: [],
    });
    expect(retry.updates[0]?.status).toBe('updated');
    expect(state.skills.find(row => row.id === 'skill-update')?.raw_markdown).toBe('New');
    expect(state.skills.find(row => row.id === 'skill-update')?.description).toBeNull();
  });

  it('does not repeat a batch when the commit outcome is ambiguous', async () => {
    const { db, state } = createFakeProfileDb({
      skills: [skill({ id: 'skill-delete', name: 'delete-me' })],
    });
    const store = createStore(db);
    state.ambiguousCommitOnce = true;

    const result = await store.syncSkills(PROFILE_ID, {
      deletes: [{ name: 'delete-me', skillId: 'skill-delete' }],
      updates: [],
      creates: [{ name: 'create-me', rawMarkdown: 'Created' }],
    });

    expect(result.deletes).toEqual([
      { name: 'delete-me', skillId: 'skill-delete', status: 'failed' },
    ]);
    expect(result.creates).toEqual([
      { name: 'create-me', rawMarkdown: 'Created', status: 'failed' },
    ]);
    expect(state.transactions).toBe(1);
    expect(state.statements).toBe(4);
    expect(state.skills.map(row => row.name).sort()).toEqual(['create-me']);
  });
});
