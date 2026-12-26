import {
  databaseLabelFromRef,
  KNOWN_DATABASE_TARGETS,
  PRIMARY_SUPABASE_REF,
  readReplicaInventory,
  readReplicaInventoryFromSecrets,
  readReplicaSlots,
} from '@kilocode/web-shared/lib/read-replicas';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const ALL_URLS = {
  POSTGRES_REPLICA_US_URL: 'postgres://us',
  POSTGRES_REPLICA_EU_URL: 'postgres://eu-1',
  POSTGRES_REPLICA_EU_URL_2: 'postgres://eu-2',
};

function envOf(values: Record<string, string>) {
  return (key: string) => values[key] ?? '';
}

describe('readReplicaInventory', () => {
  it('enables every replica that has a URL when nothing is disabled', () => {
    expect(readReplicaInventory(envOf(ALL_URLS))).toEqual({
      enabled: [
        { name: 'us-west', side: 'us', url: 'postgres://us' },
        { name: 'eu-central-1', side: 'eu', url: 'postgres://eu-1' },
        { name: 'eu-central-2', side: 'eu', url: 'postgres://eu-2' },
      ],
      disabled: [],
      unknownDisabled: [],
    });
  });

  it('skips disabled replicas but keeps their URLs configured', () => {
    const inventory = readReplicaInventory(
      envOf({ ...ALL_URLS, POSTGRES_REPLICAS_DISABLED: ' eu-central-2 , us-west,' })
    );

    expect(inventory.enabled.map(replica => replica.name)).toEqual(['eu-central-1']);
    expect(inventory.disabled).toEqual(['eu-central-2', 'us-west']);
    expect(inventory.unknownDisabled).toEqual([]);
  });

  it('omits a replica without a URL without counting it as disabled', () => {
    const inventory = readReplicaInventory(envOf({ POSTGRES_REPLICA_EU_URL: 'postgres://eu-1' }));

    expect(inventory.enabled.map(replica => replica.name)).toEqual(['eu-central-1']);
    expect(inventory.disabled).toEqual([]);
  });

  it('reports unknown names instead of throwing', () => {
    const inventory = readReplicaInventory(
      envOf({ ...ALL_URLS, POSTGRES_REPLICAS_DISABLED: 'eu-central-3' })
    );

    expect(inventory.enabled).toHaveLength(3);
    expect(inventory.unknownDisabled).toEqual(['eu-central-3']);
  });
});

describe('readReplicaSlots', () => {
  it('lists every non-disabled replica without needing its URL', () => {
    const slots = readReplicaSlots(envOf({ POSTGRES_REPLICAS_DISABLED: 'eu-central-2' }));

    expect(slots.enabled.map(slot => slot.urlVariable)).toEqual([
      'POSTGRES_REPLICA_US_URL',
      'POSTGRES_REPLICA_EU_URL',
    ]);
    expect(slots.enabled).toEqual([
      { name: 'us-west', side: 'us', urlVariable: 'POSTGRES_REPLICA_US_URL' },
      { name: 'eu-central-1', side: 'eu', urlVariable: 'POSTGRES_REPLICA_EU_URL' },
    ]);
    expect(slots.disabled).toEqual(['eu-central-2']);
  });
});

describe('KNOWN_DATABASE_TARGETS', () => {
  it('lists the primary and every known replica with canonical labels', () => {
    expect(KNOWN_DATABASE_TARGETS).toEqual([
      { database: 'primary', ref: PRIMARY_SUPABASE_REF },
      { database: 'us-west', ref: 'nfgbhsncmleckmvzblyn-rr-us-west-1-drobh' },
      { database: 'eu-central-1', ref: 'nfgbhsncmleckmvzblyn-rr-eu-central-1-cdhuu' },
      { database: 'eu-central-2', ref: 'nfgbhsncmleckmvzblyn-rr-eu-central-1-zoxpu' },
    ]);
  });
});

describe('databaseLabelFromRef', () => {
  it('maps the primary and known replicas to canonical labels', () => {
    expect(databaseLabelFromRef(PRIMARY_SUPABASE_REF)).toBe('primary');
    for (const target of KNOWN_DATABASE_TARGETS) {
      expect(databaseLabelFromRef(target.ref)).toBe(target.database);
    }
  });

  it('falls back for unknown replica and primary-looking refs', () => {
    expect(databaseLabelFromRef('unknown-rr-eu-central-9-abcde')).toBe(
      'replica-eu-central-9-abcde'
    );
    expect(databaseLabelFromRef('some-other-primary-ref')).toBe('primary');
  });
});

describe('readReplicaInventoryFromSecrets', () => {
  const originalDisabled = process.env.POSTGRES_REPLICAS_DISABLED;
  const originalVercel = process.env.VERCEL;
  const originalRead = globalThis.__kilocodeServerSecretRead;

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalDisabled === undefined) {
      delete process.env.POSTGRES_REPLICAS_DISABLED;
    } else {
      process.env.POSTGRES_REPLICAS_DISABLED = originalDisabled;
    }
    if (originalVercel === undefined) {
      delete process.env.VERCEL;
    } else {
      process.env.VERCEL = originalVercel;
    }
    globalThis.__kilocodeServerSecretRead = originalRead;
  });

  it('reads enrolled replicas without touching env and omits an unset unenrolled replica', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      POSTGRES_REPLICAS_DISABLED: '',
      get POSTGRES_REPLICA_US_URL(): never {
        throw new Error('legacy US replica credential was read');
      },
      get POSTGRES_REPLICA_EU_URL(): never {
        throw new Error('legacy EU replica credential was read');
      },
      POSTGRES_REPLICA_EU_URL_2: undefined,
    });
    const fromSts = (name: string) => name !== 'POSTGRES_REPLICA_EU_URL_2';
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => (fromSts(name) ? `postgres://sts/${name}` : env),
        {
          fromSts,
        }
      )
    );

    const inventory = await readReplicaInventoryFromSecrets();

    expect(inventory.enabled.map(replica => replica.url)).toEqual([
      'postgres://sts/POSTGRES_REPLICA_US_URL',
      'postgres://sts/POSTGRES_REPLICA_EU_URL',
    ]);
  });

  it('never reads a disabled replica', async () => {
    process.env.POSTGRES_REPLICAS_DISABLED = 'us-west,eu-central-1,eu-central-2';
    const read = jest.fn(async () => 'postgres://sts/db');

    installServerSecretRead(read);
    const inventory = await readReplicaInventoryFromSecrets();

    expect(read).not.toHaveBeenCalled();
    expect(inventory.enabled).toEqual([]);
    expect(inventory.disabled).toHaveLength(3);
  });

  it.each(['missing', 'denied'])('rejects an STS %s failure instead of using env', async reason => {
    delete process.env.POSTGRES_REPLICAS_DISABLED;
    const failure = Object.assign(new Error(reason), { name: 'SecretUnavailableError', reason });
    installServerSecretRead(
      Object.assign(
        async () => {
          throw failure;
        },
        { fromSts: () => true }
      )
    );

    await expect(readReplicaInventoryFromSecrets()).rejects.toBe(failure);
  });

  it('fails closed when a deployed runtime has no secret read installed', async () => {
    delete process.env.POSTGRES_REPLICAS_DISABLED;
    process.env.VERCEL = '1';
    globalThis.__kilocodeServerSecretRead = undefined;

    await expect(readReplicaInventoryFromSecrets()).rejects.toThrow(
      'The server secret read is not installed, so the replica URL source cannot be selected'
    );
  });
});
