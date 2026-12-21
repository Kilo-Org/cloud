import {
  advanceOrganizationAuthorityVersion,
  canonicalOrganizationUuid,
  enqueueUserAuthorities,
  readAuthoritySourceVersion,
  withWebAuthorityWriter,
} from './web-authority-outbox';
import { pushCommittedWebAuthority } from './web-authority-drain';
import { waitUntil } from '@vercel/functions';
import { and, eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organization_service_accounts,
  organizations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { ensurableInternalBotAccount } from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';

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

describe('enqueueUserAuthorities authority version lookup', () => {
  const events = [
    {
      subject: 'user-1',
      kind: 'unblock' as const,
      body: { actor: 'system:test', reason: 'access_unblock' as const },
    },
    {
      subject: 'user-2',
      kind: 'unblock' as const,
      body: { actor: 'system:test', reason: 'access_unblock' as const },
    },
  ];

  function capturingTx() {
    const execute = jest.fn(async (_query: unknown) => ({ rowCount: 0, rows: [] }));
    const tx = {
      execute,
      select: jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => [] }) }) })),
    };
    return { tx: tx as unknown as DrizzleTransaction, execute };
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
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('keeps one ordered upsert and resolves conflict values from an aggregate lookup', async () => {
    const { tx, execute } = capturingTx();

    await enqueueUserAuthorities(tx, events);

    expect(execute).toHaveBeenCalledTimes(1);
    const query = sqlStrings(execute.mock.calls[0][0]).join('');

    // Existing and new subjects still go through one ordered INSERT ... ON CONFLICT so row
    // locks and ON CONFLICT visibility semantics stay identical to the previous query.
    expect(query).toContain('ORDER BY seed.subject');
    expect(query).toContain('ON CONFLICT (stream, subject) DO UPDATE');
    expect(query).toContain('WHERE NOT v.deleted AND NOT v.hold_required');
    expect(query).not.toContain('FOR NO KEY UPDATE OF v');
    expect(query).not.toContain('SELECT subject, source_version, deleted FROM updated');

    // Conflict updates read a single-row map built once from seed instead of rescanning the
    // materialized seed CTE with correlated subqueries.
    expect(query).toContain('jsonb_object_agg');
    expect(query).toContain("entries -> excluded.subject ->> 'span'");
    expect(query).toContain("entries -> excluded.subject ->> 'mailbox_unconfirmed'");
    expect(query).not.toContain('SELECT span FROM seed WHERE seed.subject = excluded.subject');
    expect(query).not.toContain('FROM seed s WHERE s.subject = excluded.subject');
  });
});

describe('enqueueUserAuthorities against PostgreSQL', () => {
  const futureUpdatedAt = '2030-01-01T00:00:00.000Z';
  const futureMs = Date.parse(futureUpdatedAt);
  const rollback = new Error('rollback test transaction');

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
      VERCEL: undefined,
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
      UTS_WEB_AUTHORITY_HOLD: undefined,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function insertUser(tx: DrizzleTransaction, id: string) {
    await tx.insert(kilocode_users).values(
      defineTestUserInsert({
        id,
        updated_at: futureUpdatedAt,
      })
    );
  }

  async function inRolledBackTransaction<T>(
    work: (tx: DrizzleTransaction) => Promise<T>
  ): Promise<T> {
    let result: T | undefined;
    let completed = false;
    await expect(
      db.transaction(async tx => {
        result = await work(tx);
        completed = true;
        throw rollback;
      })
    ).rejects.toThrow('rollback test transaction');
    if (!completed) throw new Error('Test transaction did not complete');
    return result as T;
  }

  it('updates existing rows and inserts missing rows with the original version semantics', async () => {
    const a = `authority-a-${crypto.randomUUID()}`;
    const b = `authority-b-${crypto.randomUUID()}`;
    const c = `authority-c-${crypto.randomUUID()}`;
    const d = `authority-d-${crypto.randomUUID()}`;
    const e = `authority-e-${crypto.randomUUID()}`;

    await inRolledBackTransaction(async tx => {
      for (const id of [a, b, c, d, e]) await insertUser(tx, id);
      await tx.insert(uts_web_authority_versions).values([
        {
          stream: 'user',
          subject: a,
          source_version: futureMs + 1000,
          mailbox_unconfirmed: true,
          deleted: false,
          hold_required: false,
        },
        {
          stream: 'user',
          subject: b,
          source_version: 1,
          mailbox_unconfirmed: false,
          deleted: false,
          hold_required: false,
        },
        {
          stream: 'user',
          subject: c,
          source_version: 500,
          mailbox_unconfirmed: false,
          deleted: true,
          hold_required: false,
        },
        {
          stream: 'user',
          subject: e,
          source_version: futureMs + 2000,
          mailbox_unconfirmed: true,
          deleted: false,
          hold_required: false,
        },
      ]);

      await enqueueUserAuthorities(tx, [
        {
          subject: a,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
        {
          subject: a,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
        {
          subject: b,
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'access_block' },
        },
        {
          subject: c,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
        {
          subject: d,
          kind: 'email',
          body: {
            actor: 'system:test',
            primary_email: 'd@example.com',
            move: { kind: 'unconfirmed' },
          },
        },
        {
          subject: e,
          kind: 'email',
          body: { actor: 'system:test', primary_email: 'e@example.com' },
        },
      ]);

      const versions = await tx
        .select()
        .from(uts_web_authority_versions)
        .where(
          and(
            eq(uts_web_authority_versions.stream, 'user'),
            inArray(uts_web_authority_versions.subject, [a, b, c, d, e])
          )
        );
      const bySubject = new Map(versions.map(row => [row.subject, row]));

      // Two unblock events reserve span 3 and keep the mailbox bit when seed has no value.
      expect(bySubject.get(a)).toMatchObject({
        source_version: futureMs + 1003,
        deleted: false,
        mailbox_unconfirmed: true,
        last_invalidating_version: null,
      });
      // An invalidating revoke advances from the timestamp floor and records that version.
      expect(bySubject.get(b)).toMatchObject({
        source_version: futureMs + 1,
        deleted: false,
        mailbox_unconfirmed: false,
        last_invalidating_version: futureMs + 1,
      });
      // Deleted rows are untouched.
      expect(bySubject.get(c)).toMatchObject({
        source_version: 500,
        deleted: true,
      });
      // A missing subject is inserted with the email unconfirmed flag and invalidating version.
      expect(bySubject.get(d)).toMatchObject({
        source_version: futureMs + 1,
        deleted: false,
        mailbox_unconfirmed: true,
        last_invalidating_version: futureMs + 1,
      });
      // An email event without move carries seed.mailbox_unconfirmed = false, not NULL.
      expect(bySubject.get(e)).toMatchObject({
        source_version: futureMs + 2001,
        deleted: false,
        mailbox_unconfirmed: false,
        last_invalidating_version: null,
      });

      const outbox = await tx
        .select({
          subject: uts_web_authority_outbox.subject,
          source_version: uts_web_authority_outbox.source_version,
        })
        .from(uts_web_authority_outbox)
        .where(
          and(
            eq(uts_web_authority_outbox.stream, 'user'),
            inArray(uts_web_authority_outbox.subject, [a, b, c, d, e])
          )
        );
      const outboxVersions = (subject: string) =>
        outbox
          .filter(row => row.subject === subject)
          .map(row => row.source_version)
          .sort((x, y) => x - y);
      expect(outboxVersions(a)).toEqual([futureMs + 1001, futureMs + 1002]);
      expect(outboxVersions(b)).toEqual([futureMs + 1]);
      expect(outboxVersions(c)).toEqual([]);
      expect(outboxVersions(d)).toEqual([futureMs + 1]);
      expect(outboxVersions(e)).toEqual([futureMs + 2001]);
    });
  });

  it('skips deleted rows and rejects a hold-required subject without changing it', async () => {
    const deletedSubject = `authority-deleted-${crypto.randomUUID()}`;
    const heldSubject = `authority-held-${crypto.randomUUID()}`;

    await inRolledBackTransaction(async tx => {
      await insertUser(tx, deletedSubject);
      await tx.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: deletedSubject,
        source_version: 700,
        deleted: true,
        hold_required: false,
      });

      await enqueueUserAuthorities(tx, [
        {
          subject: deletedSubject,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
      ]);

      const [deletedRow] = await tx
        .select()
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, deletedSubject));
      expect(deletedRow).toMatchObject({ source_version: 700, deleted: true });
      const deletedOutbox = await tx
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, deletedSubject));
      expect(deletedOutbox).toHaveLength(0);
    });

    await expect(
      db.transaction(async tx => {
        await insertUser(tx, heldSubject);
        await tx.insert(uts_web_authority_versions).values({
          stream: 'user',
          subject: heldSubject,
          source_version: 900,
          deleted: false,
          hold_required: true,
        });
        await enqueueUserAuthorities(tx, [
          {
            subject: heldSubject,
            kind: 'unblock',
            body: { actor: 'system:test', reason: 'access_unblock' },
          },
        ]);
      })
    ).rejects.toThrow('Enrolled authority mutation has no prepared hold');
  });

  it('admits bot-sa service account revokes, gates unblocks on active organization state, and keeps internal bots revoke-only', async () => {
    const botSa = `bot-sa-${crypto.randomUUID()}`;
    const suspendedBotSa = `bot-sa-${crypto.randomUUID()}`;
    const deletedBotSa = `bot-sa-${crypto.randomUUID()}`;
    const internalBot = ensurableInternalBotAccount('bouncer-watch').userId;

    await inRolledBackTransaction(async tx => {
      const organizationId = crypto.randomUUID();
      await tx.insert(organizations).values({
        id: organizationId,
        name: 'Service account lifecycle test',
      });
      await tx
        .insert(kilocode_users)
        .values([
          defineTestUserInsert({ id: botSa, is_bot: true, updated_at: futureUpdatedAt }),
          defineTestUserInsert({ id: suspendedBotSa, is_bot: true, updated_at: futureUpdatedAt }),
          defineTestUserInsert({ id: deletedBotSa, is_bot: true, updated_at: futureUpdatedAt }),
          defineTestUserInsert({ id: internalBot, is_bot: true, updated_at: futureUpdatedAt }),
        ]);
      await tx.insert(organization_service_accounts).values([
        {
          organization_id: organizationId,
          kilo_user_id: botSa,
          name: 'Active service account',
          status: 'active',
        },
        {
          organization_id: organizationId,
          kilo_user_id: suspendedBotSa,
          name: 'Suspended service account',
          status: 'suspended',
        },
        {
          organization_id: organizationId,
          kilo_user_id: deletedBotSa,
          name: 'Deleted service account',
          status: 'active',
          deleted_at: futureUpdatedAt,
        },
      ]);

      await enqueueUserAuthorities(tx, [
        {
          subject: botSa,
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'access_block' },
        },
        {
          subject: botSa,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
      ]);
      for (const subject of [suspendedBotSa, deletedBotSa]) {
        await enqueueUserAuthorities(tx, [
          {
            subject,
            kind: 'revoke',
            body: { actor: 'system:test', reason: 'access_block' },
          },
        ]);
        await enqueueUserAuthorities(tx, [
          {
            subject,
            kind: 'unblock',
            body: { actor: 'system:test', reason: 'access_unblock' },
          },
        ]);
      }
      await enqueueUserAuthorities(tx, [
        {
          subject: internalBot,
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'access_block' },
        },
      ]);
      await enqueueUserAuthorities(tx, [
        {
          subject: internalBot,
          kind: 'unblock',
          body: { actor: 'system:test', reason: 'access_unblock' },
        },
      ]);

      const rows = await tx
        .select({ subject: uts_web_authority_outbox.subject, kind: uts_web_authority_outbox.kind })
        .from(uts_web_authority_outbox)
        .where(
          and(
            eq(uts_web_authority_outbox.stream, 'user'),
            inArray(uts_web_authority_outbox.subject, [
              botSa,
              suspendedBotSa,
              deletedBotSa,
              internalBot,
            ])
          )
        );
      const kindsOf = (subject: string) =>
        rows
          .filter(row => row.subject === subject)
          .map(row => row.kind)
          .sort();
      expect(kindsOf(botSa)).toEqual(['revoke', 'unblock']);
      expect(kindsOf(suspendedBotSa)).toEqual(['revoke']);
      expect(kindsOf(deletedBotSa)).toEqual(['revoke']);
      expect(kindsOf(internalBot)).toEqual(['revoke']);
    });
  });
});
