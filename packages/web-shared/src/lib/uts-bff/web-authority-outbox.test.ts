import {
  advanceOrganizationAuthorityVersion,
  canonicalOrganizationUuid,
  enqueueUserAuthorities,
  readAuthoritySourceVersion,
  withWebAuthorityWriter,
} from './web-authority-outbox';
import { pushCommittedWebAuthority } from './web-authority-drain';
import { waitUntil } from '@vercel/functions';
import type { db, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

jest.mock('@vercel/functions', () => ({
  ...jest.requireActual<object>('@vercel/functions'),
  waitUntil: jest.fn(),
}));

jest.mock('./web-authority-drain', () => ({
  pushCommittedWebAuthority: jest.fn(),
}));

const canonical = 'abcdef01-2345-4678-9abc-def012345678';
const hyphenless = canonical.replace(/-/g, '');

const spellings = [
  canonical,
  canonical.toUpperCase(),
  `  ${canonical.toUpperCase()}  `,
  hyphenless,
  hyphenless.toUpperCase(),
  `{${canonical}}`,
  `{${hyphenless.toUpperCase()}}`,
  `  {${canonical.toUpperCase()}}  `,
];

/** Collects the string parameters a drizzle `where` clause carries, at any depth. */
function sqlStrings(value: unknown, seen = new Set<object>()): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object' || seen.has(value)) return [];
  seen.add(value);
  return Object.values(value).flatMap(entry => sqlStrings(entry, seen));
}

function fakeTx() {
  let whereArg: unknown;
  const tx = {
    execute: jest.fn(async (_query?: unknown) => ({ rows: [{ source_version: 7 }] })),
    select: jest.fn(() => ({
      from: () => ({
        where: (arg: unknown) => {
          whereArg = arg;
          return Promise.resolve([{ source_version: 42 }]);
        },
      }),
    })),
  };
  return { tx: tx as unknown as DrizzleTransaction, execute: tx.execute, where: () => whereArg };
}

describe('canonicalOrganizationUuid', () => {
  it.each(spellings)('normalizes %s to the canonical lowercase hyphenated form', spelling => {
    expect(canonicalOrganizationUuid(spelling)).toBe(canonical);
  });

  it.each(['', '   ', 'not-a-uuid', `${canonical}00`, canonical.slice(0, -1), `{${canonical}`])(
    'throws on %j',
    spelling => {
      expect(() => canonicalOrganizationUuid(spelling)).toThrow(
        'advanceOrganizationAuthorityVersion requires a canonical organization UUID'
      );
    }
  );
});

describe('advanceOrganizationAuthorityVersion', () => {
  it.each(spellings)('advances the canonical row for %s', async spelling => {
    const { tx, execute } = fakeTx();

    await expect(advanceOrganizationAuthorityVersion(tx, spelling)).resolves.toBe(7);

    expect(sqlStrings(execute.mock.calls[0][0])).toContain(canonical);
    if (spelling !== canonical) {
      expect(sqlStrings(execute.mock.calls[0][0])).not.toContain(spelling);
    }
  });

  it('throws on a non-UUID without touching the transaction', async () => {
    const { tx, execute } = fakeTx();

    await expect(advanceOrganizationAuthorityVersion(tx, 'not-a-uuid')).rejects.toThrow(
      'canonical organization UUID'
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('withWebAuthorityWriter', () => {
  const subject = 'user-1';
  const event = {
    subject,
    kind: 'unblock' as const,
    body: { actor: 'system:test', reason: 'access_unblock' as const },
  };

  function enqueueingTransactor() {
    const execute = jest.fn(async () => ({
      rowCount: 1,
      rows: [
        {
          operation_id: 'op-1',
          kind: 'unblock',
          subject,
          source_version: 1,
          deleted: false,
          copy_subject: false,
          direct_lifecycle_op: true,
        },
      ],
    }));
    const tx = {
      execute,
      select: jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) })),
    };
    const database = {
      transaction: async <T>(work: (tx: DrizzleTransaction) => Promise<T>): Promise<T> =>
        work(tx as unknown as DrizzleTransaction),
    };
    return { database: database as unknown as typeof db, execute };
  }

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
      VERCEL: undefined,
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
      UTS_WEB_AUTHORITY_HOLD: undefined,
    });
    jest.resetAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns the committed result without waiting for background delivery', async () => {
    jest.mocked(pushCommittedWebAuthority).mockReturnValue(new Promise<void>(() => {}));
    const { database, execute } = enqueueingTransactor();

    await expect(
      withWebAuthorityWriter(
        async tx => {
          await enqueueUserAuthorities(tx, [event]);
          return 'committed';
        },
        { database }
      )
    ).resolves.toBe('committed');

    expect(execute).toHaveBeenCalledTimes(1);
    expect(pushCommittedWebAuthority).toHaveBeenCalledWith(['op-1']);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(jest.mocked(waitUntil).mock.calls[0][0]).toBeInstanceOf(Promise);
  });

  it('logs a warning instead of surfacing background delivery rejections', async () => {
    const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.mocked(pushCommittedWebAuthority).mockRejectedValue(new Error('UTS unavailable'));
    const { database } = enqueueingTransactor();

    await expect(
      withWebAuthorityWriter(
        async tx => {
          await enqueueUserAuthorities(tx, [event]);
          return 'committed';
        },
        { database }
      )
    ).resolves.toBe('committed');

    await expect(jest.mocked(waitUntil).mock.calls[0][0]).resolves.toBeUndefined();
    expect(warning).toHaveBeenCalledWith(
      '[uts-web-authority] background committed effects delivery failed',
      expect.any(Error)
    );
  });

  it('does not schedule delivery when the transaction wrote no operations', async () => {
    const { database } = enqueueingTransactor();

    await expect(withWebAuthorityWriter(async () => 'no-effects', { database })).resolves.toBe(
      'no-effects'
    );

    expect(pushCommittedWebAuthority).not.toHaveBeenCalled();
    expect(waitUntil).not.toHaveBeenCalled();
  });

  function copyTransactor({ copySubject = true }: { copySubject?: boolean } = {}) {
    const tx = {
      execute: jest.fn(async () => ({
        rowCount: 1,
        rows: [
          {
            operation_id: 'op-1',
            kind: 'unblock',
            subject,
            source_version: 1,
            deleted: false,
            copy_subject: copySubject,
            direct_lifecycle_op: false,
          },
        ],
      })),
      select: jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) })),
      insert: jest.fn(() => ({
        values: () => ({ onConflictDoUpdate: async () => undefined }),
      })),
    };
    const database = {
      transaction: async <T>(work: (tx: DrizzleTransaction) => Promise<T>): Promise<T> =>
        work(tx as unknown as DrizzleTransaction),
    };
    return { database: database as unknown as typeof db };
  }

  function installSecretRead(
    read: (name: string, inTransaction: () => boolean) => Promise<string>
  ) {
    const prior = globalThis.__kilocodeServerSecretRead;
    let inside = false;
    const reads: boolean[] = [];
    installServerSecretRead(
      Object.assign(
        async (name: string) => {
          reads.push(inside);
          return read(name, () => inside);
        },
        { fromSts: () => true }
      )
    );
    return {
      reads,
      enterTransaction: () => {
        inside = true;
      },
      leaveTransaction: () => {
        inside = false;
      },
      restore: () => {
        globalThis.__kilocodeServerSecretRead = prior;
      },
    };
  }

  it('reads the account-import secret once before opening copy-marker transactions', async () => {
    jest.mocked(pushCommittedWebAuthority).mockResolvedValue(undefined);
    const secretValue = Buffer.alloc(32, 7).toString('base64');
    const secret = installSecretRead(async () => secretValue);
    const { database } = copyTransactor();
    try {
      await withWebAuthorityWriter(
        async tx => {
          await enqueueUserAuthorities(tx, [event]);
          await enqueueUserAuthorities(tx, [event]);
          return 'committed';
        },
        {
          database: {
            transaction: async <T>(work: (tx: DrizzleTransaction) => Promise<T>) => {
              secret.enterTransaction();
              try {
                return await database.transaction(work);
              } finally {
                secret.leaveTransaction();
              }
            },
          } as unknown as typeof db,
        }
      );
    } finally {
      secret.restore();
    }

    expect(secret.reads).toEqual([false]);
  });

  it('defers a pre-transaction secret failure until a copy marker needs the key', async () => {
    const failure = new Error('secret unavailable');
    const secret = installSecretRead(async () => {
      throw failure;
    });
    try {
      const withoutCopy = copyTransactor({ copySubject: false });
      await expect(
        withWebAuthorityWriter(
          async tx => {
            await enqueueUserAuthorities(tx, [event]);
            return 'committed';
          },
          { database: withoutCopy.database }
        )
      ).resolves.toBe('committed');
      expect(secret.reads).toEqual([false]);

      secret.reads.length = 0;
      const withCopy = copyTransactor({ copySubject: true });
      await expect(
        withWebAuthorityWriter(
          async tx => {
            await enqueueUserAuthorities(tx, [event]);
            return 'committed';
          },
          { database: withCopy.database }
        )
      ).rejects.toBe(failure);
      expect(secret.reads).toEqual([false]);
    } finally {
      secret.restore();
    }
  });
});

describe('readAuthoritySourceVersion', () => {
  it.each(spellings)(
    'reads the stored version for the organization spelling %s',
    async spelling => {
      const { tx, where } = fakeTx();

      await expect(readAuthoritySourceVersion(tx, 'organization', spelling)).resolves.toBe(42);

      expect(sqlStrings(where())).toContain(canonical);
      if (spelling !== canonical) {
        expect(sqlStrings(where())).not.toContain(spelling);
      }
    }
  );

  it('leaves user-stream subjects untouched', async () => {
    const { tx, where } = fakeTx();

    await expect(readAuthoritySourceVersion(tx, 'user', 'bot-internal-x')).resolves.toBe(42);

    expect(sqlStrings(where())).toContain('bot-internal-x');
  });

  it('throws on a non-UUID organization subject', async () => {
    const { tx } = fakeTx();

    await expect(readAuthoritySourceVersion(tx, 'organization', 'not-a-uuid')).rejects.toThrow(
      'canonical organization UUID'
    );
  });
});
