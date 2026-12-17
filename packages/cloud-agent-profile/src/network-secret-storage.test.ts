import { describe, expect, it } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
} from '@kilocode/db/schema';
import { networkSecretAllocationStore, networkSecretWrites } from './network-secret-storage';

const installation = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const ref = (suffix: string, version = 1) => ({
  installation,
  parameter: `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0${suffix}`,
  version,
});
const envelope = {
  network: { encryptedData: 'a', encryptedDEK: 'b', algorithm: 'rsa-aes-256-gcm', version: 1 },
} as const;

describe('networkSecretAllocationStore', () => {
  it.each([
    ['cloudflare-single', 'envelope'],
    ['cloudflare-containers-standard-3', 'envelope'],
    ['aws-ec2-8g', 'aws'],
    [null, 'envelope'],
  ] as const)('stores network secrets of %s in %s', (allocation, store) => {
    expect(networkSecretAllocationStore(1, allocation)).toBe(store);
  });

  it.each(['cloudflare-shared', 'vercel-small'])(
    'rejects an allocation with no network secret store: %s',
    allocation => {
      expect(() => networkSecretAllocationStore(1, allocation)).toThrow(
        'Network secrets require a Cloudflare or AWS EC2 sandbox'
      );
      expect(networkSecretAllocationStore(0, allocation)).toBe('envelope');
    }
  );

  it('rejects a move between Kilo and AWS compute that keeps a secret in the old store', () => {
    expect(() => networkSecretAllocationStore(1, 'aws-ec2-8g', [envelope])).toThrow(
      'These network secrets are stored by Kilo.'
    );
    expect(() =>
      networkSecretAllocationStore(1, 'cloudflare-containers-standard-3', [{ aws: ref('e1a') }])
    ).toThrow('These network secrets are stored in your AWS account.');
    expect(networkSecretAllocationStore(1, 'aws-ec2-8g', [{ aws: ref('e1a') }])).toBe('aws');
  });
});

describe('networkSecretWrites', () => {
  function fixture(
    referenced: string[] = [],
    pinned?: (parameters: readonly string[]) => Promise<readonly string[]>,
    runSnapshots: string[] = []
  ) {
    const removed: string[][] = [];
    let next = 0;
    const writes = networkSecretWrites(
      {
        put: async (_value, previous) =>
          previous
            ? { ...previous, version: previous.version + 1 }
            : ref(`e${(++next).toString(16).padStart(2, '0')}`),
        remove: async parameters => {
          removed.push([...parameters]);
        },
      },
      pinned
    );
    const dialect = new PgDialect();
    const queries: { table: unknown; sql: string; params: unknown[] }[] = [];
    const pathPattern = /\/kilo\/[0-9a-f-]{36}\/secrets\/[0-9a-f-]{36}/g;
    const rowFor = (selection: Record<string, unknown>, text: string) => {
      const paths = text.match(pathPattern) ?? [];
      return Object.fromEntries(
        Object.keys(selection).map(key => [
          key,
          key === 'parameter'
            ? (paths[0] ?? null)
            : key === 'parameters'
              ? paths
              : key === 'text'
                ? text
                : undefined,
        ])
      );
    };
    const db = {
      select: (selection: Record<string, unknown>) => ({
        from: (table: unknown) => ({
          where: async (condition: SQL) => {
            const compiled = dialect.sqlToQuery(condition);
            queries.push({ table, sql: compiled.sql, params: compiled.params });
            const rows =
              table === cloud_agent_environment_vars
                ? referenced
                : table === cloud_agent_environment_setup_runs
                  ? runSnapshots
                  : [];
            return rows.map(text => rowFor(selection, text));
          },
        }),
      }),
    } as never;
    return { writes, removed, db, queries };
  }

  it('removes only the parameters it created when the transaction fails', async () => {
    const { writes, removed, db } = fixture();
    const kept = ref('e1a', 3);
    await expect(
      writes.settle(db, async () => {
        await writes.put('invented-1', kept);
        await writes.put('invented-2', undefined);
        throw new Error('transaction failed');
      })
    ).rejects.toThrow('transaction failed');
    expect(removed).toEqual([[ref('e01').parameter]]);
  });

  it('removes a retired parameter after commit unless a stored value still names it', async () => {
    const draftCopy = ref('e2b');
    const { writes, removed, db } = fixture([JSON.stringify({ aws: draftCopy })]);
    writes.retire(ref('e1a'));
    writes.retire(draftCopy);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[ref('e1a').parameter]]);
  });

  it('keeps a parameter a live workspace still pins', async () => {
    const pinned = ref('e1a');
    const gone = ref('e2b');
    const { writes, removed, db } = fixture([], async parameters =>
      parameters.filter(parameter => parameter === pinned.parameter)
    );
    writes.retire(pinned);
    writes.retire(gone);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[gone.parameter]]);
  });

  it('keeps every candidate when the pin lookup fails', async () => {
    const { writes, removed, db } = fixture([], async () => {
      throw new Error('Durable Object unavailable');
    });
    writes.retire(ref('e1a'));
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([]);
  });

  it('retains a parameter named only by a setup run revert snapshot using indexed lookups', async () => {
    const snapshotSecret = ref('e3c');
    const gone = ref('e4d');
    const runSnapshot = JSON.stringify({
      previous_configuration: {
        vars: [
          { key: 'PLAIN', value: 'not-a-secret', isSecret: false },
          { key: 'SECRET', value: JSON.stringify({ aws: snapshotSecret }), isSecret: true },
        ],
      },
    });
    const { writes, removed, db, queries } = fixture([], undefined, [runSnapshot]);
    writes.retire(snapshotSecret);
    writes.retire(gone);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[gone.parameter]]);
    expect(queries).toHaveLength(2);

    const varsQuery = queries.find(query => query.table === cloud_agent_environment_vars);
    const runsQuery = queries.find(query => query.table === cloud_agent_environment_setup_runs);
    expect(varsQuery?.sql).toContain('"is_secret" = true');
    expect(varsQuery?.sql).toContain(
      'substring("cloud_agent_environment_vars"."value" from \'/kilo/[0-9a-f-]{36}/secrets/[0-9a-f-]{36}\')'
    );
    expect(varsQuery?.params).not.toContain(true);

    expect(runsQuery?.sql).toContain(
      'jsonb_typeof("cloud_agent_environment_setup_runs"."data" -> \'previous_configuration\') = \'object\''
    );
    expect(runsQuery?.sql).toContain('?|');
    expect(runsQuery?.sql).toContain('regexp_replace(');
    expect(runsQuery?.sql).toContain('::jsonb');
    expect(runsQuery?.params).not.toContain('object');

    for (const query of queries) {
      expect(query.sql).not.toMatch(/strpos/i);
      expect(query.sql).not.toMatch(/\bdata"?\s*::text/);
    }
  });
});
