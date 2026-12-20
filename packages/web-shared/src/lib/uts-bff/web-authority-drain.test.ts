import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { UTS_AUTHORITY_SCOPE } from '@kilocode/uts-contracts';
import { uts_web_authority_outbox, uts_web_authority_versions } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as WebAuthorityDrain from './web-authority-drain';
import {
  createWebAuthoritySender,
  drainWebAuthority,
  WEB_AUTHORITY_BATCH_SIZE,
  WEB_AUTHORITY_CANDIDATE_WINDOW,
  WEB_AUTHORITY_MAX_CANDIDATE_SCANS,
} from './web-authority-drain';
import { credentialResetAuthorityEvent, workosRelinkAuthorityEvent } from './web-authority-outbox';

const issuer = 'http://127.0.0.1:8800';
const dueAt = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const authorityRow = ({
  operationId = randomUUID(),
  subject,
  sourceVersion,
  due,
  kind = 'email',
  body = { actor: 'system:proof', primary_email: 'fixture@example.invalid' },
  leaseId = null,
  attempts = 0,
}: {
  operationId?: string;
  subject: string;
  sourceVersion: number;
  due: string;
  kind?: string;
  body?: Record<string, unknown>;
  leaseId?: string | null;
  attempts?: number;
}) => ({
  operation_id: operationId,
  stream: 'user',
  subject,
  source_version: sourceVersion,
  kind,
  body,
  due_at: due,
  lease_id: leaseId,
  attempts,
});

async function loadAuthoritiesWithFakeDb(execute: jest.Mock) {
  const transaction = jest.fn(async (work: (tx: { execute: jest.Mock }) => Promise<unknown>) =>
    work({ execute })
  );
  let loaded!: typeof WebAuthorityDrain;
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@kilocode/web-shared/lib/drizzle', () => ({ db: { transaction } }));
    loaded = await import('./web-authority-drain');
  });
  return { module: loaded, transaction };
}

describe('authority claim candidate selection', () => {
  const environmentKeys = [
    'UTS_BROWSER_SESSIONS',
    'VERCEL',
    'VERCEL_ENV',
    'VERCEL_TARGET_ENV',
  ] as const;
  const environment = process.env as Record<string, string | undefined>;
  const originalEnvironment = Object.fromEntries(
    environmentKeys.map(key => [key, environment[key]])
  );
  const fixtureSubjects: string[] = [];

  beforeEach(() => {
    environment.UTS_BROWSER_SESSIONS = 'on';
    for (const key of ['VERCEL', 'VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const) {
      delete environment[key];
    }
  });

  afterEach(async () => {
    for (const key of environmentKeys) {
      const value = originalEnvironment[key];
      if (value === undefined) delete environment[key];
      else environment[key] = value;
    }
    const subjects = fixtureSubjects.splice(0);
    if (subjects.length === 0) return;
    await db
      .delete(uts_web_authority_outbox)
      .where(inArray(uts_web_authority_outbox.subject, subjects));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, subjects));
  });

  async function seedSubjects(subjects: readonly string[], sourceVersion = 1) {
    fixtureSubjects.push(...subjects);
    await db.insert(uts_web_authority_versions).values(
      subjects.map(subject => ({
        stream: 'user',
        subject,
        source_version: sourceVersion,
      }))
    );
  }

  it('bounds cron subjects to the due-index window while preserving candidate invariants', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const execute = jest.fn(async (query: unknown) => {
      queries.push(new PgDialect().sqlToQuery(query as SQL));
      return { rows: [] };
    });
    const { module } = await loadAuthoritiesWithFakeDb(execute);

    await expect(
      module.drainWebAuthority({ send: jest.fn(async () => ({ state: 'done' as const })) })
    ).resolves.toEqual({ enabled: true, claimed: 0, done: 0, dead: 0, retry: 0, expired: 0 });

    const cronLock = queries.find(query =>
      query.sql.includes('SELECT locked.operation_id, locked.stream, locked.subject')
    );
    expect(cronLock).toBeDefined();
    expect(cronLock?.sql).toContain('WITH due_window AS MATERIALIZED');
    expect(cronLock?.sql).toContain('WHERE dead_reason IS NULL AND due_at <= now()');
    expect(cronLock?.sql).toContain('ORDER BY due_at, operation_id');
    expect(cronLock?.sql).toContain('LIMIT');
    expect(cronLock?.params).toContain(WEB_AUTHORITY_CANDIDATE_WINDOW);
    expect(cronLock?.sql).toContain('selected_subjects AS MATERIALIZED');
    expect(cronLock?.sql).toContain('page_end.due_at::text AS page_due_at');
    expect(cronLock?.sql).not.toContain('UNION ALL');
    expect(cronLock?.sql).not.toContain('WHERE true AND');
    expect(cronLock?.sql).not.toContain('AS selected(stream, subject)');
    expect(cronLock?.sql).toContain('source_row.stream = selected.stream');
    expect(cronLock?.sql).toContain('DISTINCT ON (q.stream, q.subject)');
    expect(cronLock?.sql).toContain('NOT EXISTS');
    expect(cronLock?.sql).toContain('security_effect');
    expect(cronLock?.sql).toContain(
      'ORDER BY candidate.urgent DESC, candidate.due_at, candidate.operation_id'
    );
    expect(cronLock?.sql).toContain('FOR UPDATE OF v SKIP LOCKED');
  });

  it('keeps exact operation_id subject scoping when operationIds are provided', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const execute = jest.fn(async (query: unknown) => {
      queries.push(new PgDialect().sqlToQuery(query as SQL));
      return { rows: [] };
    });
    const { module } = await loadAuthoritiesWithFakeDb(execute);
    const operationId = randomUUID();
    await module.pushCommittedWebAuthority([operationId], {
      sender: jest.fn(async () => ({ state: 'done' as const })),
    });

    expect(queries).toHaveLength(2);
    const locked = queries.find(query => query.sql.includes('SELECT candidate.operation_id'));
    expect(locked).toBeDefined();
    expect(locked?.sql).toContain('(q.stream, q.subject) IN (SELECT stream, subject');
    expect(locked?.sql).toContain('candidate.operation_id IN (');
    expect(locked?.params.filter(param => param === operationId)).toHaveLength(2);
    expect(locked?.params).not.toContain(WEB_AUTHORITY_CANDIDATE_WINDOW);
    expect(queries.every(query => !query.sql.includes('ORDER BY due_at, operation_id'))).toBe(true);
  });

  it('fills a full batch past a burst of due rows for one subject', async () => {
    const hot = randomUUID();
    const ready = Array.from({ length: 20 }, () => randomUUID());
    const hotRows = WEB_AUTHORITY_CANDIDATE_WINDOW * 2 + 22;
    fixtureSubjects.push(hot, ...ready);
    await db
      .insert(uts_web_authority_versions)
      .values([
        { stream: 'user', subject: hot, source_version: hotRows },
        ...ready.map(subject => ({ stream: 'user', subject, source_version: 1 })),
      ]);
    const older = dueAt(-5 * 60_000);
    const newer = dueAt(-60_000);
    await db
      .insert(uts_web_authority_outbox)
      .values([
        ...Array.from({ length: hotRows }, (_, index) =>
          authorityRow({ subject: hot, sourceVersion: index + 1, due: older })
        ),
        ...ready.map(subject => authorityRow({ subject, sourceVersion: 1, due: newer })),
      ]);
    const sent: string[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toHaveLength(WEB_AUTHORITY_BATCH_SIZE);
    expect(new Set(sent).size).toBe(WEB_AUTHORITY_BATCH_SIZE);
    expect(sent).toContain(hot);
  });

  it('pages past a multi-page window of subjects blocked by retried predecessors', async () => {
    const blocked = Array.from({ length: WEB_AUTHORITY_CANDIDATE_WINDOW * 2 + 2 }, () =>
      randomUUID()
    );
    const ready = randomUUID();
    await seedSubjects([...blocked, ready], 2);
    const older = dueAt(-5 * 60_000);
    await db
      .insert(uts_web_authority_outbox)
      .values([
        ...blocked.flatMap(subject => [
          authorityRow({ subject, sourceVersion: 1, due: dueAt(60 * 60_000) }),
          authorityRow({ subject, sourceVersion: 2, due: older }),
        ]),
        authorityRow({ subject: ready, sourceVersion: 2, due: dueAt(-60_000) }),
      ]);
    const sent: string[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(sent).toEqual([ready]);
  });

  it('prioritizes newly due urgent revokes ahead of an older non-urgent backlog', async () => {
    const backlog = Array.from(
      { length: WEB_AUTHORITY_CANDIDATE_WINDOW - WEB_AUTHORITY_BATCH_SIZE },
      () => randomUUID()
    );
    const urgent = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE }, () => randomUUID());
    const urgentSubjects = new Set<string>(urgent);
    await seedSubjects([...backlog, ...urgent]);
    await db.insert(uts_web_authority_outbox).values([
      ...backlog.map(subject =>
        authorityRow({ subject, sourceVersion: 1, due: dueAt(-60 * 60_000) })
      ),
      ...urgent.map(subject =>
        authorityRow({
          subject,
          sourceVersion: 1,
          due: dueAt(0),
          kind: 'revoke',
          body: { actor: 'system:proof', reason: 'access_block' },
        })
      ),
    ]);
    const sent: { subject: string; kind: string }[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push({ subject: row.subject, kind: row.kind });
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toHaveLength(WEB_AUTHORITY_BATCH_SIZE);
    expect(sent.every(row => urgentSubjects.has(row.subject) && row.kind === 'revoke')).toBe(true);
  });

  it('leases an urgent revoke between older and newer non-urgent bursts within the candidate window', async () => {
    const older = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 3 }, () => randomUUID());
    const newer = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 3 }, () => randomUUID());
    const urgent = randomUUID();
    await seedSubjects([...older, urgent, ...newer]);
    await db.insert(uts_web_authority_outbox).values([
      ...older.map(subject =>
        authorityRow({ subject, sourceVersion: 1, due: dueAt(-3 * 60 * 60_000) })
      ),
      authorityRow({
        subject: urgent,
        sourceVersion: 1,
        due: dueAt(-2 * 60 * 60_000),
        kind: 'revoke',
        body: { actor: 'system:proof', reason: 'access_block' },
      }),
      ...newer.map(subject =>
        authorityRow({ subject, sourceVersion: 1, due: dueAt(-60 * 60_000) })
      ),
    ]);
    const sent: string[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toHaveLength(WEB_AUTHORITY_BATCH_SIZE);
    expect(sent).toContain(urgent);
  });

  it('keeps an older urgent revoke ahead of a window of newer urgent arrivals', async () => {
    const olderUrgent = randomUUID();
    const newerNonUrgent = Array.from(
      { length: WEB_AUTHORITY_CANDIDATE_WINDOW - WEB_AUTHORITY_BATCH_SIZE - 1 },
      () => randomUUID()
    );
    const newerUrgent = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE }, () => randomUUID());
    await seedSubjects([olderUrgent, ...newerNonUrgent, ...newerUrgent]);
    await db.insert(uts_web_authority_outbox).values([
      authorityRow({
        subject: olderUrgent,
        sourceVersion: 1,
        due: dueAt(-3 * 60 * 60_000),
        kind: 'revoke',
        body: { actor: 'system:proof', reason: 'access_block' },
      }),
      ...newerNonUrgent.map(subject =>
        authorityRow({ subject, sourceVersion: 1, due: dueAt(-60 * 60_000) })
      ),
      ...newerUrgent.map(subject =>
        authorityRow({
          subject,
          sourceVersion: 1,
          due: dueAt(-30 * 60_000),
          kind: 'revoke',
          body: { actor: 'system:proof', reason: 'access_block' },
        })
      ),
    ]);
    const sent: string[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toContain(olderUrgent);
  });

  it('keeps an in-flight security_effect lane reserved across the bounded preselection', async () => {
    const subject = randomUUID();
    await seedSubjects([subject], 2);
    await db.insert(uts_web_authority_outbox).values([
      authorityRow({
        subject,
        sourceVersion: 1,
        due: dueAt(60_000),
        kind: 'credential-reset',
        leaseId: randomUUID(),
        attempts: 1,
      }),
      authorityRow({ subject, sourceVersion: 2, due: dueAt(-60_000) }),
    ]);
    const send = jest.fn(async () => ({ state: 'done' as const }));

    await expect(drainWebAuthority({ send })).resolves.toEqual({
      enabled: true,
      claimed: 0,
      done: 0,
      dead: 0,
      retry: 0,
      expired: 0,
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('advances keyset pagination cleanly across identical sub-millisecond due_at timestamps', async () => {
    const blocked = Array.from({ length: WEB_AUTHORITY_CANDIDATE_WINDOW * 2 + 2 }, () =>
      randomUUID()
    );
    const readySameMicro = randomUUID();
    const readyLaterMicro = randomUUID();
    await seedSubjects([...blocked, readySameMicro, readyLaterMicro], 2);
    const sameMicroDue = '2025-01-01T00:00:00.123456Z';
    const laterMicroDue = '2025-01-01T00:00:00.123789Z';
    await db.insert(uts_web_authority_outbox).values([
      ...blocked.flatMap(subject => [
        authorityRow({ subject, sourceVersion: 1, due: dueAt(60 * 60_000) }),
        authorityRow({
          operationId: `0${randomUUID().slice(1)}`,
          subject,
          sourceVersion: 2,
          due: sameMicroDue,
        }),
      ]),
      authorityRow({
        operationId: `f${randomUUID().slice(1)}`,
        subject: readySameMicro,
        sourceVersion: 2,
        due: sameMicroDue,
      }),
      authorityRow({
        subject: readyLaterMicro,
        sourceVersion: 2,
        due: laterMicroDue,
      }),
    ]);
    const sent: string[] = [];

    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 2, done: 2 });
    expect(sent).toHaveLength(2);
    expect(new Set(sent)).toEqual(new Set([readySameMicro, readyLaterMicro]));
  });

  it('caps sequential cron pagination rounds when full windows yield no claimable subjects', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const cursorDueAt = '2025-01-01 00:00:00.123456+00';
    const execute = jest.fn(async (query: unknown) => {
      const compiled = new PgDialect().sqlToQuery(query as SQL);
      queries.push(compiled);
      if (compiled.sql.includes('WITH due_window AS MATERIALIZED')) {
        return {
          rows: [
            {
              operation_id: null,
              stream: null,
              subject: null,
              page_due_at: cursorDueAt,
              page_operation_id: randomUUID(),
              page_count: WEB_AUTHORITY_CANDIDATE_WINDOW,
            },
          ],
        };
      }
      return { rows: [] };
    });
    const { module } = await loadAuthoritiesWithFakeDb(execute);

    await expect(
      module.drainWebAuthority({ send: jest.fn(async () => ({ state: 'done' as const })) })
    ).resolves.toEqual({ enabled: true, claimed: 0, done: 0, dead: 0, retry: 0, expired: 0 });

    const scans = queries.filter(query => query.sql.includes('WITH due_window AS MATERIALIZED'));
    expect(scans).toHaveLength(WEB_AUTHORITY_MAX_CANDIDATE_SCANS);
    expect(scans[1]?.params).toContain(cursorDueAt);
  });
});

describe('the credential-reset sender', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function row() {
    const event = credentialResetAuthorityEvent('User@Example.test', 'system:account-recovery');
    return {
      kind: event.kind,
      body: event.body,
      operation_id: randomUUID(),
      subject: randomUUID(),
      source_version: 12,
      attempts: 1,
    };
  }

  it('posts the delivered mailbox to the authority path with the authority sync scope', async () => {
    const scopes: string[] = [];
    const send = createWebAuthoritySender({
      issuer,
      mint: async scope => {
        scopes.push(scope);
        return 'synthetic';
      },
    });
    const sent = row();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ outcome: 'applied', operation_id: sent.operation_id })
      );
    await expect(send(sent)).resolves.toEqual({ state: 'done' });
    expect(scopes).toEqual([UTS_AUTHORITY_SCOPE]);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toEqual(new URL(`${issuer}/internal/authority/credential-reset`));
    const body = init?.body;
    if (typeof body !== 'string') throw new Error('the sender posts a JSON text body');
    expect(JSON.parse(body)).toEqual({
      actor: 'system:account-recovery',
      primary_email: 'user@example.test',
      subject: sent.subject,
      operation_id: sent.operation_id,
      source_version: 12,
    });
  });

  it('settles a quarantine dead with its reason, and retries a UTS that lacks the route', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    fetch.mockImplementationOnce(async () =>
      Response.json(
        {
          outcome: 'refused',
          error: 'credential_recovery_required',
          operation_id: sent.operation_id,
        },
        { status: 409 }
      )
    );
    await expect(send(sent)).resolves.toEqual({
      state: 'dead',
      reason: 'credential_recovery_required',
    });
    fetch.mockImplementationOnce(async () =>
      Response.json({ error: 'not_found' }, { status: 404 })
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry' });
    fetch.mockImplementationOnce(async () =>
      Response.json(
        { error: 'temporarily_unavailable' },
        { status: 503, headers: { 'Retry-After': '2' } }
      )
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry', retryAfter: 2 });
  });

  it('never delivers a body with a key the contract does not name', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    await expect(
      send({ ...sent, body: { ...sent.body, keep: [{ provider: 'workos' }] } })
    ).resolves.toEqual({ state: 'dead', reason: 'invalid_event' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('the workos-relink sender', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function row() {
    const event = workosRelinkAuthorityEvent(
      {
        providerSubject: 'user_01relink',
        verifiedEmail: 'Member@Company.test',
        workosConnectionId: 'conn_01relink',
        deletePasskeys: true,
      },
      'system:workos-relink'
    );
    return {
      kind: event.kind,
      body: event.body,
      operation_id: randomUUID(),
      subject: randomUUID(),
      source_version: 14,
      attempts: 1,
    };
  }

  it('posts the relinked identity to the authority path', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Response.json({ outcome: 'applied', operation_id: sent.operation_id })
      );
    await expect(send(sent)).resolves.toEqual({ state: 'done' });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toEqual(new URL(`${issuer}/internal/authority/workos-relink`));
    const body = init?.body;
    if (typeof body !== 'string') throw new Error('the sender posts a JSON text body');
    expect(JSON.parse(body)).toEqual({
      actor: 'system:workos-relink',
      provider_subject: 'user_01relink',
      verified_email: 'member@company.test',
      workos_connection_id: 'conn_01relink',
      delete_passkeys: true,
      subject: sent.subject,
      operation_id: sent.operation_id,
      source_version: 14,
    });
  });

  it('settles a quarantine dead with its reason, and retries a UTS that lacks the route', async () => {
    const send = createWebAuthoritySender({ issuer, mint: async () => 'synthetic' });
    const sent = row();
    const fetch = jest.spyOn(globalThis, 'fetch');
    fetch.mockImplementationOnce(async () =>
      Response.json(
        {
          outcome: 'refused',
          error: 'credential_recovery_required',
          operation_id: sent.operation_id,
        },
        { status: 409 }
      )
    );
    await expect(send(sent)).resolves.toEqual({
      state: 'dead',
      reason: 'credential_recovery_required',
    });
    fetch.mockImplementationOnce(async () =>
      Response.json({ error: 'not_found' }, { status: 404 })
    );
    await expect(send(sent)).resolves.toEqual({ state: 'retry' });
  });
});
