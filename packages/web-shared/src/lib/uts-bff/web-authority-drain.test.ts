import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { UTS_AUTHORITY_SCOPE } from '@kilocode/uts-contracts';
import { uts_web_authority_outbox, uts_web_authority_versions } from '@kilocode/db/schema';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  createWebAuthoritySender,
  drainWebAuthority,
  pushCommittedWebAuthority,
  WEB_AUTHORITY_BATCH_SIZE,
} from './web-authority-drain';
import { credentialResetAuthorityEvent, workosRelinkAuthorityEvent } from './web-authority-outbox';

const issuer = 'http://127.0.0.1:8800';

describe('the authority drain claim', () => {
  function compile(statement: SQL) {
    const query = new PgDialect().sqlToQuery(statement);
    return {
      sql: query.sql
        .replace(/--[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\s+/g, ' ')
        .trim(),
      params: query.params,
    };
  }

  async function captureStatements(run: () => Promise<void>, dueRows: unknown[] = []) {
    let dueWindow = 0;
    const execute = jest.fn(async (statement: unknown) => {
      const { sql: text } = compile(statement as SQL);
      if (text.includes('SELECT due_row.stream, due_row.subject') && dueWindow++ === 0) {
        return { rows: dueRows };
      }
      return { rows: [] as unknown[] };
    });
    const transaction = jest.spyOn(db, 'transaction');
    (
      transaction as unknown as { mockImplementation: (implementation: unknown) => void }
    ).mockImplementation(async (callback: (tx: { execute: typeof execute }) => Promise<unknown>) =>
      callback({ execute })
    );
    try {
      await run();
    } finally {
      transaction.mockRestore();
    }
    return execute.mock.calls.map(([statement]) => compile(statement as SQL));
  }

  const dueWindowRows = () =>
    Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 8 }, () => ({
      stream: 'user',
      subject: 'subject-1',
      due_at: '2026-01-01 00:00:00+00',
      operation_id: randomUUID(),
    }));

  it('preselects a bounded due candidate set and paginates for the cron drain', async () => {
    const rows = dueWindowRows();
    const statements = await captureStatements(async () => {
      await drainWebAuthority({ send: async () => ({ state: 'done' }) });
    }, rows);
    const dueQuery = statements.find(statement =>
      statement.sql.startsWith('SELECT due_row.stream, due_row.subject')
    );
    expect(dueQuery).toBeDefined();
    expect(dueQuery!.sql).toContain('due_row.dead_reason IS NULL AND due_row.due_at <= now()');
    expect(dueQuery!.sql).not.toContain('NOT EXISTS');
    expect(dueQuery!.sql).toMatch(/ORDER BY due_row\.due_at, due_row\.operation_id LIMIT \$\d+/);
    expect(dueQuery!.params).toContain(WEB_AUTHORITY_BATCH_SIZE * 8);
    const nextDueQuery = statements.find(
      statement =>
        statement.sql.startsWith('SELECT due_row.stream, due_row.subject') &&
        statement.sql.includes('(due_row.due_at, due_row.operation_id) >')
    );
    expect(nextDueQuery).toBeDefined();
    const last = rows[rows.length - 1]!;
    expect(nextDueQuery!.params).toEqual(expect.arrayContaining([last.due_at, last.operation_id]));
    const priorityQuery = statements.find(statement =>
      statement.sql.startsWith('SELECT priority_row.stream, priority_row.subject')
    );
    expect(priorityQuery).toBeDefined();
    expect(priorityQuery!.sql).toContain("priority_row.kind = 'revoke'");
    expect(priorityQuery!.sql).not.toContain('security_effect');
    expect(priorityQuery!.sql).not.toContain('credential-removal');
    expect(priorityQuery!.sql).not.toContain('NOT EXISTS');
    expect(priorityQuery!.sql).toMatch(
      /ORDER BY priority_row\.due_at, priority_row\.operation_id LIMIT \$\d+/
    );
    const candidateQuery = statements.find(statement =>
      statement.sql.includes('ORDER BY candidate.urgent DESC')
    );
    expect(candidateQuery).toBeDefined();
    expect(candidateQuery!.sql).toMatch(
      /\(q\.stream, q\.subject\) IN \(\s*SELECT preselected\.stream, preselected\.subject FROM \(VALUES/
    );
  });

  it('plans the cron due preselection on the due index', async () => {
    const statements = await captureStatements(async () => {
      await drainWebAuthority({ send: async () => ({ state: 'done' }) });
    }, dueWindowRows());
    const dueQuery = statements.find(statement =>
      statement.sql.startsWith('SELECT due_row.stream, due_row.subject')
    );
    expect(dueQuery).toBeDefined();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      const plan = await client.query({
        text: `EXPLAIN (FORMAT JSON) ${dueQuery!.sql}`,
        values: dueQuery!.params,
      });
      expect(JSON.stringify(plan.rows)).toContain('uts_web_authority_outbox_due_idx');
      const priorityQuery = statements.find(statement =>
        statement.sql.startsWith('SELECT priority_row.stream, priority_row.subject')
      );
      expect(priorityQuery).toBeDefined();
      const priorityPlan = await client.query({
        text: `EXPLAIN (FORMAT JSON) ${priorityQuery!.sql}`,
        values: priorityQuery!.params,
      });
      expect(JSON.stringify(priorityPlan.rows)).toContain(
        'uts_web_authority_outbox_urgent_due_idx'
      );
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });

  it('scopes targeted pushes directly to the operation subjects', async () => {
    const operationId = randomUUID();
    const statements = await captureStatements(async () => {
      await pushCommittedWebAuthority([operationId], { sender: async () => ({ state: 'done' }) });
    });
    expect(statements.some(statement => statement.sql.includes('due_row'))).toBe(false);
    const candidateQuery = statements.find(statement =>
      statement.sql.includes('ORDER BY candidate.urgent DESC')
    );
    expect(candidateQuery).toBeDefined();
    expect(candidateQuery!.sql).not.toContain('--');
    expect(candidateQuery!.sql).toContain('candidate.operation_id IN');
    expect(candidateQuery!.sql).toContain(
      `(q.stream, q.subject) IN (SELECT stream, subject FROM "web_uts_authority"."uts_web_authority_outbox" WHERE operation_id IN`
    );
  });
});

describe('the authority drain claim against Postgres', () => {
  const subjects = new Set<string>();
  let savedSessions: string | undefined;

  beforeAll(() => {
    savedSessions = process.env.UTS_BROWSER_SESSIONS;
    process.env.UTS_BROWSER_SESSIONS = 'on';
  });

  afterAll(() => {
    if (savedSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
    else process.env.UTS_BROWSER_SESSIONS = savedSessions;
  });

  beforeEach(async () => {
    await db.delete(uts_web_authority_outbox).where(sql`true`);
  });

  afterEach(async () => {
    const seeded = [...subjects];
    subjects.clear();
    if (seeded.length === 0) return;
    await db
      .delete(uts_web_authority_outbox)
      .where(inArray(uts_web_authority_outbox.subject, seeded));
    await db
      .delete(uts_web_authority_versions)
      .where(inArray(uts_web_authority_versions.subject, seeded));
  });

  const past = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const future = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

  type SeedRow = {
    id?: string;
    version: number;
    dueAt: string;
    kind?: string;
    body?: Record<string, unknown>;
    leaseId?: string | null;
  };

  async function seedSubject(subject: string, authorityVersion: number, rows: SeedRow[]) {
    subjects.add(subject);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject,
      source_version: authorityVersion,
    });
    if (rows.length === 0) return;
    await db.insert(uts_web_authority_outbox).values(
      rows.map(row => ({
        operation_id: row.id ?? randomUUID(),
        stream: 'user',
        subject,
        source_version: row.version,
        kind: row.kind ?? 'email',
        body: row.body ?? {},
        due_at: row.dueAt,
        lease_id: row.leaseId ?? null,
      }))
    );
  }

  it('paginates past blocked subjects to claim ready work', async () => {
    const blocked = `blocked-${randomUUID()}`;
    const ready = `ready-${randomUUID()}`;
    const readyOperation = randomUUID();
    const blockedRows = WEB_AUTHORITY_BATCH_SIZE * 8 * 8 + 1;
    await seedSubject(blocked, blockedRows + 1, [
      { version: 1, dueAt: future(60) },
      ...Array.from({ length: blockedRows }, (_, index) => ({
        version: index + 2,
        dueAt: past(30),
      })),
    ]);
    await seedSubject(ready, 1, [{ id: readyOperation, version: 1, dueAt: past(5) }]);

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(delivered).toEqual([readyOperation]);
  });

  it('keeps later subjects claimable behind a full window of blocked subjects', async () => {
    const blockedSubjects = Array.from(
      { length: WEB_AUTHORITY_BATCH_SIZE * 8 * 8 + 1 },
      (_, index) => `blocked-many-${index}-${randomUUID()}`
    );
    for (const subject of blockedSubjects) subjects.add(subject);
    await db
      .insert(uts_web_authority_versions)
      .values(blockedSubjects.map(subject => ({ stream: 'user', subject, source_version: 2 })));
    await db.insert(uts_web_authority_outbox).values(
      blockedSubjects.flatMap(subject => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'email',
          body: {},
          due_at: future(60),
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: {},
          due_at: past(30),
        },
      ])
    );
    const ready = `ready-${randomUUID()}`;
    const readyOperation = randomUUID();
    await seedSubject(ready, 1, [{ id: readyOperation, version: 1, dueAt: past(5) }]);

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(delivered).toEqual([readyOperation]);
  });

  it('keeps claiming past a busy subject instead of collapsing the batch', async () => {
    const busy = `busy-${randomUUID()}`;
    const busyOperations = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 8 }, (_, index) => ({
      id: randomUUID(),
      version: index + 1,
      dueAt: past(30),
    }));
    await seedSubject(busy, 1000, busyOperations);
    const readyOperations: string[] = [];
    for (let index = 0; index < WEB_AUTHORITY_BATCH_SIZE - 1; index++) {
      const operation = randomUUID();
      readyOperations.push(operation);
      await seedSubject(`ready-${index}-${randomUUID()}`, 1, [
        { id: operation, version: 1, dueAt: past(5) },
      ]);
    }

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(delivered.sort()).toEqual([busyOperations[0]!.id, ...readyOperations].sort());
  });

  it('keeps per-subject security lane reservations exact for preselected subjects', async () => {
    const reserved = `reserved-${randomUUID()}`;
    const ready = `ready-${randomUUID()}`;
    const readyOperation = randomUUID();
    await seedSubject(reserved, 3, [
      {
        id: randomUUID(),
        version: 1,
        dueAt: future(10),
        kind: 'revoke',
        body: { actor: 'system:test', reason: 'account_reset' },
        leaseId: randomUUID(),
      },
      { id: randomUUID(), version: 2, dueAt: past(10) },
    ]);
    await seedSubject(ready, 1, [{ id: readyOperation, version: 1, dueAt: past(5) }]);

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(delivered).toEqual([readyOperation]);
  });

  it('skips version-locked subjects while claiming others', async () => {
    const locked = `locked-${randomUUID()}`;
    const ready = `ready-${randomUUID()}`;
    const lockedOperation = randomUUID();
    const readyOperation = randomUUID();
    await seedSubject(locked, 1, [{ id: lockedOperation, version: 1, dueAt: past(10) }]);
    await seedSubject(ready, 1, [{ id: readyOperation, version: 1, dueAt: past(5) }]);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'SELECT 1 FROM web_uts_authority.uts_web_authority_versions WHERE stream = $1 AND subject = $2 FOR UPDATE',
        ['user', locked]
      );
      const delivered: string[] = [];
      const result = await drainWebAuthority({
        send: async row => {
          delivered.push(row.operation_id);
          return { state: 'done' };
        },
      });
      expect(result).toMatchObject({ enabled: true, claimed: 1, done: 1 });
      expect(delivered).toEqual([readyOperation]);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }

    const deliveredAfter: string[] = [];
    const after = await drainWebAuthority({
      send: async row => {
        deliveredAfter.push(row.operation_id);
        return { state: 'done' };
      },
    });
    expect(after).toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(deliveredAfter).toEqual([lockedOperation]);
  });

  it('orders urgent candidates ahead of older normal work among preselected subjects', async () => {
    const normalOperations: string[] = [];
    for (let index = 0; index < WEB_AUTHORITY_BATCH_SIZE; index++) {
      const operation = randomUUID();
      normalOperations.push(operation);
      await seedSubject(`normal-${index}-${randomUUID()}`, 1, [
        { id: operation, version: 1, dueAt: past(30 + index) },
      ]);
    }
    const urgentOperations: string[] = [];
    for (let index = 0; index < 4; index++) {
      const operation = randomUUID();
      urgentOperations.push(operation);
      await seedSubject(`urgent-${index}-${randomUUID()}`, 1, [
        {
          id: operation,
          version: 1,
          dueAt: past(1 + index),
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'account_deleted' },
        },
      ]);
    }

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(urgentOperations.every(operation => delivered.includes(operation))).toBe(true);
    expect(delivered.filter(operation => normalOperations.includes(operation))).toHaveLength(
      WEB_AUTHORITY_BATCH_SIZE - urgentOperations.length
    );
  });

  it('keeps urgent revokes ahead of a full older due window', async () => {
    const normalSubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 8 }, (_, index) => {
      const subject = `normal-${index}-${randomUUID()}`;
      subjects.add(subject);
      return {
        operation: randomUUID(),
        subject,
        dueAt: past(100 + index),
      };
    });
    await db.insert(uts_web_authority_versions).values(
      normalSubjects.map(row => ({
        stream: 'user',
        subject: row.subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values(
      normalSubjects.map(row => ({
        operation_id: row.operation,
        stream: 'user',
        subject: row.subject,
        source_version: 1,
        kind: 'email',
        body: {},
        due_at: row.dueAt,
      }))
    );
    const urgentOperations: string[] = [];
    for (let index = 0; index < 4; index++) {
      const operation = randomUUID();
      urgentOperations.push(operation);
      await seedSubject(`urgent-${index}-${randomUUID()}`, 1, [
        {
          id: operation,
          version: 1,
          dueAt: past(1 + index),
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'account_deleted' },
        },
      ]);
    }

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(urgentOperations.every(operation => delivered.includes(operation))).toBe(true);
    expect(normalSubjects.filter(row => delivered.includes(row.operation))).toHaveLength(
      WEB_AUTHORITY_BATCH_SIZE - urgentOperations.length
    );
  });

  it('keeps urgent revokes ahead of older security effects', async () => {
    const securitySubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE * 8 }, (_, index) => {
      const subject = `security-${index}-${randomUUID()}`;
      subjects.add(subject);
      return { operation: randomUUID(), subject, dueAt: past(100 + index) };
    });
    await db.insert(uts_web_authority_versions).values(
      securitySubjects.map(row => ({
        stream: 'user',
        subject: row.subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values(
      securitySubjects.map(row => ({
        operation_id: row.operation,
        stream: 'user',
        subject: row.subject,
        source_version: 1,
        kind: 'credential-removal',
        body: {},
        due_at: row.dueAt,
      }))
    );
    const urgentOperations: string[] = [];
    for (let index = 0; index < 4; index++) {
      const operation = randomUUID();
      urgentOperations.push(operation);
      await seedSubject(`urgent-${index}-${randomUUID()}`, 1, [
        {
          id: operation,
          version: 1,
          dueAt: past(1 + index),
          kind: 'revoke',
          body: { actor: 'system:test', reason: 'account_deleted' },
        },
      ]);
    }

    const delivered: string[] = [];
    const result = await drainWebAuthority({
      send: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(result).toMatchObject({
      enabled: true,
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(urgentOperations.every(operation => delivered.includes(operation))).toBe(true);
    expect(securitySubjects.filter(row => delivered.includes(row.operation))).toHaveLength(
      WEB_AUTHORITY_BATCH_SIZE - urgentOperations.length
    );
  });

  it('delivers only the subjects named by a targeted push', async () => {
    const subjectA = `target-a-${randomUUID()}`;
    const subjectB = `target-b-${randomUUID()}`;
    const operationA = randomUUID();
    const operationB = randomUUID();
    await seedSubject(subjectA, 1, [{ id: operationA, version: 1, dueAt: past(10) }]);
    await seedSubject(subjectB, 1, [{ id: operationB, version: 1, dueAt: past(5) }]);

    const delivered: string[] = [];
    await pushCommittedWebAuthority([operationB], {
      sender: async row => {
        delivered.push(row.operation_id);
        return { state: 'done' };
      },
    });

    expect(delivered).toEqual([operationB]);
    const remaining = await db
      .select({ operation_id: uts_web_authority_outbox.operation_id })
      .from(uts_web_authority_outbox)
      .where(inArray(uts_web_authority_outbox.operation_id, [operationA, operationB]));
    expect(remaining.map(row => row.operation_id)).toEqual([operationA]);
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
