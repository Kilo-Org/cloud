import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  cloud_agent_environment_setup_runs,
  cloud_agent_environment_vars,
  cloud_agent_environments,
} from '@kilocode/db/schema';
import {
  networkSecretAllocationStore,
  networkSecretWrites,
  parseStoredNetworkValue,
  storedNetworkSecret,
} from './network-secret-storage';
import type { EnvironmentOwner } from './environment-contracts';

const installation = '0b7d1c9e-2f4a-4c8b-9e1d-3a5f7c9b1d2e';
const ref = (suffix: string, version = 1) => ({
  installation,
  parameter: `/kilo/${installation}/secrets/7c1e9a3b-5d2f-4e8a-9b1c-2d4f6a8c0${suffix}`,
  version,
});
const envelope = {
  network: { encryptedData: 'a', encryptedDEK: 'b', algorithm: 'rsa-aes-256-gcm', version: 1 },
} as const;

const kmsEnvelope = {
  scheme: 'gcp-kms-aes-256-gcm',
  version: 1,
  kmsKeyVersionName:
    'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1',
  wrappedDek: Buffer.alloc(48, 1).toString('base64'),
  iv: Buffer.alloc(12, 2).toString('base64'),
  tag: Buffer.alloc(16, 3).toString('base64'),
  ciphertext: Buffer.from('sealed').toString('base64'),
} as const;
const policy = { allowedHosts: ['api.example.com'], locations: ['header'] };

describe('storedNetworkSecret', () => {
  it('binds the row AAD to a KMS envelope', () => {
    const aad = vi.fn(() => 'agent-network-secret:v1:env-1:NPM_TOKEN');
    expect(
      storedNetworkSecret({ value: JSON.stringify({ network: kmsEnvelope }), ...policy }, aad)
    ).toEqual({
      ...policy,
      envelope: { ...kmsEnvelope, aad: 'agent-network-secret:v1:env-1:NPM_TOKEN' },
    });
  });

  it('keeps a legacy RSA envelope unchanged and never derives its AAD', () => {
    const aad = vi.fn(() => 'unused');
    expect(storedNetworkSecret({ value: JSON.stringify(envelope), ...policy }, aad)).toEqual({
      ...policy,
      envelope: envelope.network,
    });
    expect(aad).not.toHaveBeenCalled();
  });

  it('keeps an SSM reference a reference', () => {
    const aws = ref('e1a');
    const aad = vi.fn(() => 'unused');
    expect(storedNetworkSecret({ value: JSON.stringify({ aws }), ...policy }, aad)).toEqual({
      ...policy,
      aws,
    });
    expect(aad).not.toHaveBeenCalled();
  });

  it('rejects a tampered KMS row instead of reading it as another shape', () => {
    expect(() =>
      parseStoredNetworkValue(JSON.stringify({ network: { ...kmsEnvelope, iv: 'AAAA' } }))
    ).toThrow();
    expect(() =>
      storedNetworkSecret(
        { value: JSON.stringify({ network: { ...kmsEnvelope, tag: '' } }), ...policy },
        () => 'aad'
      )
    ).toThrow();
  });
});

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
  const userOwner: EnvironmentOwner = { type: 'user', id: 'user-1' };
  type CapturedQuery = { table: unknown; joins: { table: unknown; on: SQL }[]; where?: SQL };

  function fixture(
    referenced: string[] = [],
    pinned?: (parameters: readonly string[]) => Promise<readonly string[]>,
    owner: EnvironmentOwner = userOwner
  ) {
    const removed: string[][] = [];
    const queries: CapturedQuery[] = [];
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
      owner,
      pinned
    );
    const db = {
      select: (fields: Record<string, unknown>) => ({
        from: (table: unknown) => {
          const query: CapturedQuery = { table, joins: [] };
          queries.push(query);
          const returnsRunParameters = Object.prototype.hasOwnProperty.call(fields, 'parameters');
          const builder = {
            innerJoin: (joinTable: unknown, on: SQL) => {
              query.joins.push({ table: joinTable, on });
              return builder;
            },
            where: async (condition: SQL) => {
              query.where = condition;
              return referenced.map(parameter =>
                returnsRunParameters ? { parameters: [parameter] } : { parameter }
              );
            },
          };
          return builder;
        },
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
    const { writes, removed, db } = fixture([draftCopy.parameter]);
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

  it.each([
    [{ type: 'user', id: 'owner-user-id' }, 'owned_by_user_id'],
    [{ type: 'organization', id: 'owner-org-id' }, 'owned_by_organization_id'],
  ] as const)('scopes %o reference checks to the owner', async (owner, column) => {
    const { writes, db, queries } = fixture([], undefined, owner);
    writes.retire(ref('e1a'));
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');

    const dialect = new PgDialect();
    const varsQuery = queries.find(query => query.table === cloud_agent_environment_vars);
    const runsQuery = queries.find(query => query.table === cloud_agent_environment_setup_runs);
    expect(varsQuery).toBeDefined();
    expect(runsQuery).toBeDefined();

    expect(varsQuery!.joins).toHaveLength(1);
    expect(varsQuery!.joins[0]!.table).toBe(cloud_agent_environments);
    const joinSql = dialect.sqlToQuery(varsQuery!.joins[0]!.on).sql.toLowerCase();
    expect(joinSql).toContain('"cloud_agent_environment_vars"."environment_id"');
    expect(joinSql).toContain('"cloud_agent_environments"."id"');

    const varsWhere = dialect.sqlToQuery(varsQuery!.where as SQL);
    const varsSql = varsWhere.sql.toLowerCase();
    expect(varsSql).toContain(`"cloud_agent_environments"."${column}"`);
    expect(varsSql).toContain('"is_secret"');
    expect(varsSql).toContain('"delivery"');
    expect(varsSql).toContain('substring(');
    expect(varsSql).toContain('is not null');
    expect(varsSql).not.toContain('strpos');
    expect(varsWhere.params).toContain(owner.id);
    expect(varsWhere.params).toContain('network');
    expect(varsWhere.params).toContain(true);
    expect(varsWhere.params).toContain(ref('e1a').parameter);

    const runsWhere = dialect.sqlToQuery(runsQuery!.where as SQL);
    const runsSql = runsWhere.sql.toLowerCase();
    expect(runsSql).toContain(`"cloud_agent_environment_setup_runs"."${column}"`);
    expect(runsSql).toMatch(/"data"\s*->>\s*'previous_configuration'\s+is not null/);
    expect(runsSql).toMatch(/jsonb_typeof\([^)]*\)\s*=\s*'array'/);
    expect(runsSql).toContain('jsonb_path_query_array(');
    expect(runsSql).toContain('@.issecret == true');
    expect(runsSql).not.toContain('@.delivery');
    expect(runsSql).toContain('chr(1)');
    expect(runsSql).not.toContain('[^"]*');
    expect(runsSql).toContain('&&');
    expect(runsSql).toContain('::text[]');
    expect(runsSql).not.toContain('strpos');
    expect(runsSql).not.toMatch(/"data"\s*::\s*text/);
    expect(runsWhere.params).toContain(owner.id);
    expect(runsWhere.params).toContain(ref('e1a').parameter);
  });

  it('skips reference queries when no parameter is retired', async () => {
    const { writes, removed, db, queries } = fixture();
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(queries).toHaveLength(0);
    expect(removed).toEqual([]);
  });

  it('matches referenced parameters exactly instead of matching prefixes', async () => {
    const { writes, removed, db } = fixture([`${ref('e1a').parameter}0`]);
    writes.retire(ref('e1a'));
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[ref('e1a').parameter]]);
  });
});
