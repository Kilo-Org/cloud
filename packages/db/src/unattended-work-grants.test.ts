import { describe, expect, it } from '@jest/globals';

import { agent_configs, platform_integrations } from './schema';
import { fenceInstallationWorkGrants, workGrantRuntimeKeys } from './unattended-work-grants';

const orgId = '11111111-1111-4111-8111-111111111111';
const orgId2 = '22222222-2222-4222-8222-222222222222';
const userId = 'user-1';
const integrationId = '33333333-3333-4333-8333-333333333333';
const otherIntegrationId = '44444444-4444-4444-8444-444444444444';
const thirdIntegrationId = '99999999-9999-4999-8999-999999999999';
const grantId = '55555555-5555-4555-8555-555555555555';
const otherGrantId = '66666666-6666-4666-8666-666666666666';
const configId = '77777777-7777-4777-8777-777777777777';
const configId2 = '88888888-8888-4888-8888-888888888888';

const { active, integrations, authorizers, removed } = workGrantRuntimeKeys;

function flatten(input: unknown, path: WeakSet<object> = new WeakSet()): string {
  if (input === null || input === undefined) return '';
  if (Array.isArray(input)) return input.map(item => flatten(item, path)).join(' ');
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    // Drizzle columns carry both `name` and their owning `table` (which links
    // back to the column, so descending into it would cycle). Their SQL text
    // is the column name.
    if (typeof obj.name === 'string' && 'table' in obj) return obj.name;
    if (path.has(input)) return '';
    path.add(input);
    try {
      if (Array.isArray(obj.queryChunks)) return flatten(obj.queryChunks, path);
      if (Array.isArray(obj.value)) return obj.value.map(item => flatten(item, path)).join('');
      if ('value' in obj && obj.value !== undefined) return flatten(obj.value, path);
      if (typeof obj.name === 'string') return obj.name;
      const sqlWrapper = obj.getSQL as (() => unknown) | undefined;
      if (typeof sqlWrapper === 'function') return flatten(sqlWrapper.call(obj), path);
      return Object.values(obj)
        .map(value => flatten(value, path))
        .join(' ');
    } finally {
      path.delete(input);
    }
  }
  if (typeof input === 'string') return input;
  if (typeof input === 'number' || typeof input === 'boolean' || typeof input === 'bigint')
    return input.toString();
  return '';
}

function collectParams(
  input: unknown,
  out: unknown[] = [],
  path: WeakSet<object> = new WeakSet()
): unknown[] {
  if (input === null || input === undefined) return out;
  if (Array.isArray(input)) {
    for (const item of input) collectParams(item, out, path);
    return out;
  }
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    // Columns are not bound parameters.
    if (typeof obj.name === 'string' && 'table' in obj) return out;
    if (path.has(input)) return out;
    path.add(input);
    try {
      if (Array.isArray(obj.queryChunks)) {
        for (const chunk of obj.queryChunks) collectParams(chunk, out, path);
        return out;
      }
      if ('value' in obj && !Array.isArray(obj.value) && obj.value !== undefined) {
        out.push(obj.value);
        return out;
      }
    } finally {
      path.delete(input);
    }
  }
  if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') {
    out.push(input);
  }
  return out;
}

interface FakeRow {
  id: string;
  state: Record<string, unknown>;
}

function makeState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    [active]: { 'target:affected': grantId, 'target:other': otherGrantId },
    [integrations]: { 'target:affected': integrationId, 'target:other': otherIntegrationId },
    [authorizers]: { 'target:affected': 'authorizer-a', 'target:other': 'authorizer-b' },
    [removed]: {},
    ...overrides,
  };
}

function makeTx({
  owners,
  rows,
}: {
  owners: {
    id: string;
    owned_by_organization_id: string | null;
    owned_by_user_id: string | null;
  }[];
  rows: FakeRow[];
}) {
  const selects: { table: unknown; whereText: string }[] = [];
  const updates: { setText: string; params: unknown[]; whereText: string }[] = [];
  const inserts: Record<string, unknown>[] = [];

  const makeSelectBuilder = () => {
    let table: unknown;
    let whereText = '';
    const builder = {
      from(t: unknown) {
        table = t;
        return builder;
      },
      where(sqlInput: unknown) {
        whereText = flatten(sqlInput);
        selects.push({ table, whereText });
        return builder;
      },
      orderBy() {
        return builder;
      },
      for() {
        return builder;
      },
      then(resolve: (value: unknown) => void) {
        resolve(table === platform_integrations ? owners : rows);
      },
    };
    return builder;
  };

  const makeUpdateBuilder = () => {
    let setText = '';
    let params: unknown[] = [];
    let whereText = '';
    const builder = {
      set(values: Record<string, unknown>) {
        setText = flatten(values.runtime_state);
        params = collectParams(values.runtime_state);
        return builder;
      },
      where(sqlInput: unknown) {
        whereText = flatten(sqlInput);
        updates.push({ setText, params, whereText });
        return builder;
      },
      then(resolve: (value: unknown) => void) {
        resolve(undefined);
      },
    };
    return builder;
  };

  const makeInsertBuilder = () => {
    const builder = {
      values(vals: Record<string, unknown>[]) {
        inserts.push(...vals);
        return builder;
      },
      onConflictDoNothing() {
        return builder;
      },
      then(resolve: (value: unknown) => void) {
        resolve(undefined);
      },
    };
    return builder;
  };

  const tx = {
    select: () => makeSelectBuilder(),
    update: () => makeUpdateBuilder(),
    insert: () => makeInsertBuilder(),
  };
  return { tx: tx as never, selects, updates, inserts };
}

const agentSelectOf = (selects: { table: unknown; whereText: string }[]) =>
  selects.filter(s => s.table === agent_configs);

describe('fenceInstallationWorkGrants', () => {
  it('scopes the agent_configs query by organization owner and batches updates', async () => {
    const { tx, selects, updates, inserts } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null }],
      rows: [
        { id: configId, state: makeState() },
        { id: configId2, state: makeState() },
      ],
    });
    await fenceInstallationWorkGrants(tx, [integrationId, integrationId]);

    const agentSelects = agentSelectOf(selects);
    expect(selects[0]?.table).toBe(platform_integrations);
    expect(agentSelects).toHaveLength(1);
    expect(agentSelects[0]?.whereText).toContain('owned_by_organization_id');
    expect(agentSelects[0]?.whereText).toContain('IN (');
    expect(agentSelects[0]?.whereText).not.toContain('owned_by_user_id');
    expect(agentSelects[0]?.whereText).toContain('jsonb_typeof');
    expect(agentSelects[0]?.whereText).toContain(active);
    expect(agentSelects[0]?.whereText).toContain('jsonb_each_text');

    // One batched UPDATE for both rows instead of one per row.
    expect(updates).toHaveLength(1);
    expect(updates[0]?.setText).toContain('CASE');
    expect(updates[0]?.params).toContain(configId);
    expect(updates[0]?.params).toContain(configId2);
    const caseJson = updates[0]?.params.find(
      (p): p is string => typeof p === 'string' && p.includes(active)
    );
    const parsed = JSON.parse(caseJson ?? '{}') as Record<string, Record<string, string>>;
    // Affected target retired; unrelated target/authorizer preserved in the patch.
    expect(parsed[authorizers]).toBeDefined();
    expect(inserts).toEqual([
      { grant_id: grantId, target: 'target:affected', authorizer_id: 'authorizer-a' },
      { grant_id: grantId, target: 'target:affected', authorizer_id: 'authorizer-a' },
    ]);
  });

  it('scopes by user owner only for user-owned integrations', async () => {
    const { tx, selects } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: null, owned_by_user_id: userId }],
      rows: [{ id: configId, state: makeState() }],
    });
    await fenceInstallationWorkGrants(tx, [integrationId]);
    const agentSelects = agentSelectOf(selects);
    expect(agentSelects).toHaveLength(1);
    expect(agentSelects[0]?.whereText).toContain('owned_by_user_id');
    expect(agentSelects[0]?.whereText).not.toContain('owned_by_organization_id');
  });

  it('scopes by OR of org and user predicates for mixed owners', async () => {
    const { tx, selects } = makeTx({
      owners: [
        { id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null },
        { id: otherIntegrationId, owned_by_organization_id: orgId2, owned_by_user_id: null },
        { id: thirdIntegrationId, owned_by_organization_id: null, owned_by_user_id: userId },
      ],
      rows: [{ id: configId, state: makeState() }],
    });
    await fenceInstallationWorkGrants(tx, [integrationId, otherIntegrationId, thirdIntegrationId]);
    const whereText = agentSelectOf(selects)[0]?.whereText ?? '';
    expect(whereText).toContain('owned_by_organization_id');
    expect(whereText).toContain('owned_by_user_id');
    expect(whereText).toContain(' OR ');
  });

  it('appends removed repositories deduped and skips no-op writes', async () => {
    const { tx, updates, inserts } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null }],
      rows: [
        {
          id: configId,
          state: makeState({ [removed]: { 'target:affected': ['401'] } }),
        },
        { id: configId2, state: makeState() },
      ],
    });
    await fenceInstallationWorkGrants(tx, [integrationId], ['401']);
    expect(inserts).toHaveLength(0);
    // Only the changed row is written, in a single batched update.
    expect(updates).toHaveLength(1);
    expect(updates[0]?.params).toContain(configId2);
    expect(updates[0]?.params).not.toContain(configId);
    const caseJson = updates[0]?.params.find(
      (p): p is string => typeof p === 'string' && p.includes(active)
    );
    const parsed = JSON.parse(caseJson ?? '{}') as Record<string, Record<string, unknown>>;
    expect(parsed[removed]?.['target:affected']).toEqual(['401']);
    expect(parsed[removed]?.['target:other']).toBeUndefined();
  });

  it('does not write when removed repositories are already recorded', async () => {
    const { tx, updates } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null }],
      rows: [
        {
          id: configId,
          state: makeState({ [removed]: { 'target:affected': ['401', '402'] } }),
        },
      ],
    });
    await fenceInstallationWorkGrants(tx, [integrationId], ['402', '401']);
    expect(updates).toHaveLength(0);
  });

  it('issues no queries for empty integrationIds or empty removedRepositories', async () => {
    const empty = makeTx({ owners: [], rows: [] });
    await fenceInstallationWorkGrants(empty.tx, []);
    expect(empty.selects).toHaveLength(0);
    expect(empty.updates).toHaveLength(0);

    const noRemoved = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null }],
      rows: [],
    });
    await fenceInstallationWorkGrants(noRemoved.tx, [integrationId], []);
    expect(noRemoved.selects).toHaveLength(0);
    expect(noRemoved.updates).toHaveLength(0);
  });

  it('returns early without touching agent_configs when no integrations exist', async () => {
    const { tx, selects, updates, inserts } = makeTx({
      owners: [],
      rows: [{ id: configId, state: makeState() }],
    });
    await fenceInstallationWorkGrants(tx, [integrationId]);
    expect(selects).toHaveLength(1);
    expect(selects[0]?.table).toBe(platform_integrations);
    expect(agentSelectOf(selects)).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('returns early when resolved rows have no owner', async () => {
    const { tx, selects, updates, inserts } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: null, owned_by_user_id: null }],
      rows: [{ id: configId, state: makeState() }],
    });
    await fenceInstallationWorkGrants(tx, [integrationId]);
    expect(selects).toHaveLength(1);
    expect(agentSelectOf(selects)).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(inserts).toHaveLength(0);
  });

  it('preserves owner scoping when an affected integration is missing', async () => {
    const { tx, selects } = makeTx({
      owners: [{ id: integrationId, owned_by_organization_id: orgId, owned_by_user_id: null }],
      rows: [{ id: configId, state: makeState() }],
    });
    await fenceInstallationWorkGrants(tx, [integrationId, otherIntegrationId]);
    const agentSelects = agentSelectOf(selects);
    expect(agentSelects).toHaveLength(1);
    const whereText = agentSelects[0]?.whereText ?? '';
    expect(whereText).toContain('owned_by_organization_id');
    expect(whereText).toContain('IN (');
    expect(whereText).not.toContain('owned_by_user_id');
    // Both requested ids stay in the grant reference filter.
    expect(whereText).toContain(integrationId);
    expect(whereText).toContain(otherIntegrationId);
  });
});
