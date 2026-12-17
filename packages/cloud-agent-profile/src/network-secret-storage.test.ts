import { describe, expect, it } from 'vitest';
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
    referenced: {
      vars?: readonly string[];
      normalized?: readonly (readonly string[])[];
      legacy?: readonly { value: string }[];
    } = {},
    pinned?: (parameters: readonly string[]) => Promise<readonly string[]>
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
    const db = {
      select: (selection: Record<string, unknown>) => ({
        from: () => ({
          where: async () => {
            if ('parameter' in selection) {
              return (referenced.vars ?? []).map(parameter => ({ parameter }));
            }
            if ('parameters' in selection) {
              return (referenced.normalized ?? []).map(parameters => ({ parameters }));
            }
            if ('vars' in selection) {
              return (referenced.legacy ?? []).map(value => ({ vars: [value] }));
            }
            throw new Error('Unexpected select shape');
          },
        }),
      }),
    } as never;
    return { writes, removed, db };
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
    const { writes, removed, db } = fixture({ vars: [draftCopy.parameter] });
    writes.retire(ref('e1a'));
    writes.retire(draftCopy);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[ref('e1a').parameter]]);
  });

  it('keeps parameters named by normalized or legacy setup run snapshots', async () => {
    const normalized = ref('e1a');
    const legacy = ref('e2b');
    const gone = ref('e3c');
    const { writes, removed, db } = fixture({
      normalized: [[normalized.parameter]],
      legacy: [{ value: JSON.stringify({ aws: legacy }) }],
    });
    writes.retire(normalized);
    writes.retire(legacy);
    writes.retire(gone);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[gone.parameter]]);
  });

  it('matches parameter references exactly rather than by substring', async () => {
    const retired = ref('e1a');
    const other = { ...ref('e1b'), parameter: `${retired.parameter}-other` };
    const { writes, removed, db } = fixture({
      vars: [other.parameter],
      normalized: [[`${retired.parameter}-normalized`]],
      legacy: [{ value: JSON.stringify({ aws: other }) }],
    });
    writes.retire(retired);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[retired.parameter]]);
  });

  it('keeps a parameter a live workspace still pins', async () => {
    const pinned = ref('e1a');
    const gone = ref('e2b');
    const { writes, removed, db } = fixture({}, async parameters =>
      parameters.filter(parameter => parameter === pinned.parameter)
    );
    writes.retire(pinned);
    writes.retire(gone);
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([[gone.parameter]]);
  });

  it('keeps every candidate when the pin lookup fails', async () => {
    const { writes, removed, db } = fixture({}, async () => {
      throw new Error('Durable Object unavailable');
    });
    writes.retire(ref('e1a'));
    await expect(writes.settle(db, async () => 'committed')).resolves.toBe('committed');
    expect(removed).toEqual([]);
  });
});
