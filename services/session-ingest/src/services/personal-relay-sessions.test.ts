import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  PersonalRelayLineageCache,
  PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES,
  PERSONAL_LINEAGE_CACHE_TTL_MS,
  PERSONAL_RELAY_LINEAGE_MAX_DEPTH,
  readPersonalRelayLineageWithWitnesses,
  validatePersonalLineageWitness,
  type PersonalLineageWitnessRow,
  type PersonalRelayLineage,
} from './personal-relay-sessions';

const user = 'user-1';
const otherUser = 'user-2';

function lineage(id: string, root = id, depth = 1): PersonalRelayLineage {
  const ids = Array.from({ length: depth }, (_, index) =>
    index === 0 ? id : index === depth - 1 ? root : `${id}-${index}`
  );
  return {
    id,
    parent: depth > 1 ? (ids[1] ?? null) : null,
    root,
    witness: ids.map((nodeId, index) => ({
      id: nodeId,
      parent: index + 1 < ids.length ? (ids[index + 1] ?? null) : null,
    })),
  };
}

function witnessRows(
  nodes: ReadonlyArray<{ id: string; parent: string | null }>,
  overrides: Partial<PersonalLineageWitnessRow> = {}
): Map<string, PersonalLineageWitnessRow> {
  return new Map(
    nodes.map(node => [
      node.id,
      {
        session_id: node.id,
        parent_session_id: node.parent,
        kilo_user_id: user,
        organization_id: null,
        ...overrides,
      },
    ])
  );
}

describe('personal relay lineage cache', () => {
  it('serves sequential lookups from cache without another recursive read', async () => {
    const rows = [{ id: 'ses_1', parent: null, root: 'ses_1', path: ['ses_1'] }];
    const execute = vi.fn(async () => ({ rows }));
    const db = { execute };
    const cache = new PersonalRelayLineageCache();

    const lookup = async (sessionId: string) => {
      const generation = cache.generationFor(user);
      const cached = cache.get(user, sessionId);
      if (cached) return cached;
      const result = await readPersonalRelayLineageWithWitnesses(db as never, user, [sessionId]);
      const fresh = result.get(sessionId);
      if (!fresh) return undefined;
      cache.setIfCurrent(user, sessionId, fresh, generation);
      return fresh;
    };

    for (let index = 0; index < 5; index += 1) {
      const result = await lookup('ses_1');
      expect(result?.witness).toEqual([{ id: 'ses_1', parent: null }]);
    }
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('expires entries at an absolute TTL without extending on reads', () => {
    let now = 1_000;
    const cache = new PersonalRelayLineageCache({ now: () => now });
    const generation = cache.generationFor(user);
    expect(cache.setIfCurrent(user, 'ses_1', lineage('ses_1'), generation)).toBe(true);
    now += PERSONAL_LINEAGE_CACHE_TTL_MS - 1;
    expect(cache.get(user, 'ses_1')).toBeDefined();
    now += 1;
    expect(cache.get(user, 'ses_1')).toBeUndefined();
  });

  it('bounds entry count and total witness nodes, and bypasses oversized witnesses', () => {
    const cache = new PersonalRelayLineageCache({
      maxEntries: 2,
      maxTotalWitnessNodes: 4,
      maxEntryWitnessNodes: 3,
      now: () => 0,
    });
    const generation = cache.generationFor(user);
    expect(cache.setIfCurrent(user, 'a', lineage('a', 'a', 2), generation)).toBe(true);
    expect(cache.setIfCurrent(user, 'b', lineage('b', 'b', 2), generation)).toBe(true);
    expect(cache.setIfCurrent(user, 'c', lineage('c', 'c', 2), generation)).toBe(true);
    expect(cache.get(user, 'a')).toBeUndefined();
    expect(cache.get(user, 'b')).toBeDefined();
    expect(cache.get(user, 'c')).toBeDefined();

    const oversized = new PersonalRelayLineageCache({
      maxEntryWitnessNodes: 3,
      maxTotalWitnessNodes: 8,
    });
    const firstGeneration = oversized.generationFor(user);
    expect(oversized.setIfCurrent(user, 'wide', lineage('wide', 'wide', 4), firstGeneration)).toBe(
      false
    );
    expect(oversized.get(user, 'wide')).toBeUndefined();
  });

  it('keeps different users isolated and clears every entry for an invalidated user', () => {
    const cache = new PersonalRelayLineageCache();
    const generation = cache.generationFor(user);
    cache.setIfCurrent(user, 'shared-id', lineage('shared-id', 'shared-id', 2), generation);
    cache.setIfCurrent(otherUser, 'shared-id', lineage('shared-id', 'shared-id', 2), generation);
    cache.invalidate(user);
    expect(cache.get(user, 'shared-id')).toBeUndefined();
    expect(cache.get(otherUser, 'shared-id')).toBeDefined();
  });

  it('does not cache missing results or errors', async () => {
    let reads = 0;
    const execute = vi.fn(async () => {
      reads += 1;
      if (reads === 1) throw new Error('lookup failed');
      if (reads === 2) return { rows: [] };
      return { rows: [{ id: 'ses_1', parent: null, root: 'ses_1', path: ['ses_1'] }] };
    });
    const cache = new PersonalRelayLineageCache();
    const lookup = async (sessionId: string) => {
      const generation = cache.generationFor(user);
      const cached = cache.get(user, sessionId);
      if (cached) return cached;
      const result = await readPersonalRelayLineageWithWitnesses({ execute } as never, user, [
        sessionId,
      ]);
      const fresh = result.get(sessionId);
      if (!fresh) return undefined;
      cache.setIfCurrent(user, sessionId, fresh, generation);
      return fresh;
    };

    await expect(lookup('ses_1')).rejects.toThrow('lookup failed');
    expect(cache.get(user, 'ses_1')).toBeUndefined();
    await expect(lookup('ses_1')).resolves.toBeUndefined();
    expect(cache.get(user, 'ses_1')).toBeUndefined();
    await expect(lookup('ses_1')).resolves.toBeDefined();
    await expect(lookup('ses_1')).resolves.toBeDefined();
    expect(reads).toBe(3);
  });

  it('prevents a lookup started before invalidation from repopulating the cache', async () => {
    const cache = new PersonalRelayLineageCache();
    const generation = cache.generationFor(user);
    await Promise.resolve();
    cache.invalidate(user);
    expect(cache.setIfCurrent(user, 'ses_1', lineage('ses_1'), generation)).toBe(false);
    expect(cache.get(user, 'ses_1')).toBeUndefined();
  });

  it('evicting a descendant invalidates cached ancestor lineage for later lookups', () => {
    const cache = new PersonalRelayLineageCache();
    const generation = cache.generationFor(user);
    const descendant = lineage('leaf', 'root', 3);
    cache.setIfCurrent(user, 'leaf', descendant, generation);
    cache.evict(user, 'leaf');
    expect(cache.get(user, 'leaf')).toBeUndefined();
    cache.setIfCurrent(user, 'leaf', descendant, generation);
    expect(cache.get(user, 'leaf')).toBeUndefined();
  });
});

describe('personal relay lineage witness validation', () => {
  const witness = lineage('leaf', 'root', 3).witness;

  it('accepts a complete ordered personal ancestry ending at a null root', () => {
    expect(validatePersonalLineageWitness(user, 'leaf', witness, witnessRows(witness))).toBe(true);
  });

  it('rejects a reclassified, reassigned, re-parented, or truncated ancestry', () => {
    expect(
      validatePersonalLineageWitness(
        user,
        'leaf',
        witness,
        witnessRows(witness, { organization_id: 'org_1' })
      )
    ).toBe(false);
    expect(
      validatePersonalLineageWitness(
        user,
        'leaf',
        witness,
        witnessRows(witness, { kilo_user_id: otherUser })
      )
    ).toBe(false);
    const moved = witnessRows(witness);
    moved.set('leaf', {
      session_id: 'leaf',
      parent_session_id: 'other-root',
      kilo_user_id: user,
      organization_id: null,
    });
    expect(validatePersonalLineageWitness(user, 'leaf', witness, moved)).toBe(false);
    const truncated = witnessRows(witness.slice(0, 2));
    expect(validatePersonalLineageWitness(user, 'leaf', witness, truncated)).toBe(false);
    const missingRoot = witnessRows(witness);
    const root = witness.at(-1)?.id;
    if (root) missingRoot.delete(root);
    expect(validatePersonalLineageWitness(user, 'leaf', witness, missingRoot)).toBe(false);
  });

  it('rejects a witness whose parent links do not form the claimed ordered chain', () => {
    const broken = [
      { id: 'leaf', parent: 'root' },
      { id: 'middle', parent: 'root' },
      { id: 'root', parent: null },
    ];
    expect(validatePersonalLineageWitness(user, 'leaf', broken, witnessRows(broken))).toBe(false);
    expect(
      validatePersonalLineageWitness(
        user,
        'leaf',
        [{ id: 'leaf', parent: 'missing-root' }],
        witnessRows([{ id: 'leaf', parent: 'missing-root' }])
      )
    ).toBe(false);
  });

  it('bounds recursive ancestry walks in SQL and aggregates the path only at the end', async () => {
    const execute = vi.fn(async (_query: unknown) => ({ rows: [] }));
    await readPersonalRelayLineageWithWitnesses({ execute } as never, user, ['leaf']);
    const query = execute.mock.calls[0]?.[0] as SQL;
    const compiled = new PgDialect().sqlToQuery(query);

    expect(PERSONAL_RELAY_LINEAGE_MAX_DEPTH).toBeGreaterThan(
      PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES
    );
    expect(compiled.sql).not.toContain('array_append');
    expect(compiled.sql).toContain('lineage.depth <');
    expect(compiled.sql).toContain('array_agg(ancestor ORDER BY depth)');
    expect(compiled.params).toContain(PERSONAL_RELAY_LINEAGE_MAX_DEPTH);
  });

  it('omits rows without a non-empty lineage path', async () => {
    const execute = vi.fn(async () => ({
      rows: [
        { id: 'missing', parent: null, root: 'missing' },
        { id: 'empty', parent: null, root: 'empty', path: [] },
      ],
    }));

    const result = await readPersonalRelayLineageWithWitnesses({ execute } as never, user, [
      'missing',
      'empty',
    ]);

    expect(result.size).toBe(0);
  });

  it('resolves lineage witnesses deeper than the cache limit but leaves them uncached', async () => {
    const deep = lineage('leaf', 'root', PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES + 1);
    const execute = vi.fn(async () => ({
      rows: [
        {
          id: deep.id,
          parent: deep.parent,
          root: deep.root,
          path: deep.witness.map(node => node.id),
        },
      ],
    }));

    const result = await readPersonalRelayLineageWithWitnesses({ execute } as never, user, [
      'leaf',
    ]);

    expect(result.get('leaf')?.witness).toHaveLength(
      PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES + 1
    );
    const cache = new PersonalRelayLineageCache();
    expect(cache.setIfCurrent(user, 'leaf', deep, cache.generationFor(user))).toBe(false);
    expect(cache.get(user, 'leaf')).toBeUndefined();
  });
});
