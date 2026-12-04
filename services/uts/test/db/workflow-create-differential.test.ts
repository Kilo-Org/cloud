import { randomBytes, randomUUID } from 'node:crypto';
import { BOUNCER_WATCH_BOT, UTS_INTERNAL_BOT_ACCOUNT_PATH } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  ensureCiBotAccount,
  ensureInternalBotAccount,
  handleInternalBotAccount,
} from '../../src/bot-token/ci-account';
import { IdentityStore } from '../../src/db/client';
import { workSources } from '../../src/workflow-grants/work-source-store';
import { identityStoreWorkflowGrants } from '../../src/workflow-grants/store';
import { insertAccount, insertBrowserSession, TestDatabase } from './harness';

let db: TestDatabase;
beforeAll(async () => {
  db = await TestDatabase.create();
});
afterAll(() => db.drop());
const ctx = { waitUntil: () => undefined };
const environment = 'development' as const;
const scope = 'cloud-agent-next:sessions.read';
const purpose = 'code-review';

async function blocked(owner: pg.Client, observer: pg.Client, count: number) {
  const {
    rows: [backend],
  } = await owner.query<{ pid: number }>('select pg_backend_pid() as pid');
  await vi.waitFor(async () => {
    const {
      rows: [waiters],
    } = await observer.query<{ count: number }>(
      `select count(*)::integer as count from pg_stat_activity
       where datname = current_database() and $1 = any(pg_blocking_pids(pid))`,
      [backend.pid]
    );
    expect(waiters.count).toBe(count);
  });
}

it('serializes old and new CI provisions and rechecks the subject after a concurrent retirement', async () => {
  const owner = await db.connectAsOwner();
  const oldA = await db.connect('uts_app_a');
  const oldB = await db.connect('uts_app_b');
  const observer = await db.connect();
  const old = (session: pg.Client) => async (org: string) =>
    (
      await session.query<{ ensured: boolean }>('select uts.ensure_ci_bot_account($1) as ensured', [
        org,
      ])
    ).rows[0].ensured;
  const current = (org: string) => ensureCiBotAccount(db.url('uts_app_b'), ctx, org);
  for (const [first, second] of [
    [old(oldA), old(oldB)],
    [current, current],
    [old(oldA), current],
    [current, old(oldB)],
  ]) {
    for (const retire of [false, true]) {
      const org = randomUUID();
      const subject = `bot-ci-${org}`;
      await owner.query('begin');
      try {
        await owner.query('select uts.lock_subject($1)', [subject]);
        const winner = first(org);
        await blocked(owner, observer, 1);
        const outcomes = Promise.all([winner, second(org)]);
        await blocked(owner, observer, 2);
        if (retire) {
          await owner.query(
            `insert into uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
            values ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
            [subject]
          );
        }
        await owner.query('commit');
        expect(await outcomes).toEqual([!retire, !retire]);
      } finally {
        await owner.query('rollback');
      }
      expect(
        (
          await owner.query(
            `select membership.status, membership.role, membership.event_version
        from uts.accounts as account join uts.org_memberships as membership on membership.account_id = account.id
        where account.id = $1`,
            [subject]
          )
        ).rows
      ).toEqual(retire ? [] : [{ status: 'active', role: 'member', event_version: 0n }]);
    }
  }
});

it('serializes old and new internal provisioning and writes one audit event per attempt', async () => {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const observer = await db.connect();
  const subject = 'bot-internal-benchmark';
  await owner.query('begin');
  try {
    await owner.query('select uts.lock_subject($1)', [subject]);
    const legacy = app.query<{
      outcome: string;
      account_created: boolean;
      membership_created: boolean;
    }>('select * from uts.ensure_internal_bot_account($1, $2)', [environment, 'benchmark']);
    const current = ensureInternalBotAccount(db.url('uts_app_b'), ctx, environment, 'benchmark');
    await blocked(owner, observer, 2);
    await owner.query('commit');
    const [
      {
        rows: [old],
      },
      result,
    ] = await Promise.all([legacy, current]);
    expect(old.outcome).toBe('ensured');
    expect(result?.outcome).toBe('ensured');
    expect(old.account_created).toBe(old.membership_created);
    expect(result?.accountCreated).toBe(!old.account_created);
    expect(result?.membershipCreated).toBe(!old.membership_created);
  } finally {
    await owner.query('rollback');
  }
  expect(
    (
      await owner.query(
        `select event #> '{data,attributes,accountCreated}' as created
    from uts.audit_events where account_id = $1 order by created`,
        [subject]
      )
    ).rows
  ).toEqual([{ created: false }, { created: true }]);
});

it('agrees on root creation, mixes assertion replay across writers, and never mints bound grants', async () => {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const grants = identityStoreWorkflowGrants(new IdentityStore(await db.connect('uts_app_b')));
  const sources = workSources(db.url('uts_app_b'), ctx);
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  const handleHash = randomBytes(32);
  await owner.query(
    `update uts.browser_sessions set handle_hash = $2, handle_issued_at = now(),
    handle_auth_time = now(), handle_amr = '{oauth}' where id = $1`,
    [session, handleHash]
  );
  const target = 'review-installation:fixture';
  const input = {
    environment,
    purpose,
    handleHash,
    requestingWorkload: 'kilo-code-review-worker',
    scopes: [scope],
    orgId: null,
    source: 'root' as const,
    principal: 'session' as const,
    subjectAudience: 'code-review',
    target,
    assertion: {
      jkt: randomBytes(32),
      jti: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    },
  };
  const legacy = async (assertion: (typeof input)['assertion']) => {
    const {
      rows: [row],
    } = await app.query<{ outcome: string; grant_id: string | null }>(
      `select * from
      uts.create_work_source($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        environment,
        handleHash,
        assertion.jkt,
        assertion.jti,
        assertion.expiresAt,
        purpose,
        input.requestingWorkload,
        input.scopes,
        null,
        input.source,
        input.subjectAudience,
        target,
        input.principal,
      ]
    );
    return { outcome: row.outcome, grantId: row.grant_id };
  };
  const observer = await db.connect();
  for (const oldFirst of [true, false]) {
    const assertion = { ...input.assertion, jti: randomUUID() };
    const enrollOld = () => legacy(assertion);
    const enrollNew = () => sources.create({ ...input, assertion });
    await owner.query('begin');
    try {
      await owner.query('select uts.lock_subject($1)', [account]);
      const first = oldFirst ? enrollOld() : enrollNew();
      await blocked(owner, observer, 1);
      const second = oldFirst ? enrollNew() : enrollOld();
      await blocked(owner, observer, 2);
      await owner.query('commit');
      const [winner, replayed] = await Promise.all([first, second]);
      expect(winner.outcome).toBe('created');
      expect(replayed.outcome).toBe('assertion_replay');
      if (!('grantId' in winner) || winner.grantId === null) throw new Error('Missing root grant');
      const id = winner.grantId;
      expect(
        await grants.mint({
          environment,
          workload: input.requestingWorkload,
          grantId: id,
          purposes: [purpose],
          scope,
          lifetimeSeconds: 60,
        })
      ).toEqual({ outcome: 'grant_inactive' });
      expect(
        (
          await app.query('select outcome from uts.mint_workflow_token($1,$2,$3,$4,$5,60)', [
            environment,
            input.requestingWorkload,
            id,
            scope,
            [purpose],
          ])
        ).rows
      ).toEqual([{ outcome: 'grant_inactive' }]);
      expect(
        (
          await owner.query(
            `select kind, audience, target, principal from uts.work_sources where grant_id=$1`,
            [id]
          )
        ).rows
      ).toEqual([
        { kind: 'root', audience: input.subjectAudience, target, principal: input.principal },
      ]);
    } finally {
      await owner.query('rollback');
    }
  }
  expect(
    (
      await owner.query('select event_type from uts.audit_events where account_id=$1 order by id', [
        account,
      ])
    ).rows
  ).toEqual(
    Array.from({ length: 2 }, () => ({ event_type: 'ai.kilo.uts.workflow_grant.created' }))
  );
});

it('matches unbound issuance, denial precedence and audit payload across readers', async () => {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const workflow = identityStoreWorkflowGrants(new IdentityStore(await db.connect('uts_app_b')));
  const account = await insertAccount(owner);
  const session = await insertBrowserSession(owner, account);
  const handleHash = randomBytes(32);
  await owner.query(
    `update uts.browser_sessions set handle_hash = $2, handle_issued_at = now(),
    handle_auth_time = now(), handle_amr = '{oauth}' where id = $1`,
    [session, handleHash]
  );
  const assertion = {
    jkt: randomBytes(32),
    jti: randomUUID(),
    expiresAt: new Date(Date.now() + 60_000),
  };
  const workflowInput = {
    environment,
    handleHash,
    assertion,
    purpose,
    requestingWorkload: 'web',
    scopes: [scope],
    orgId: null,
  };
  const {
    rows: [old],
  } = await app.query<{ outcome: string; grant_id: string }>(
    'select * from uts.create_workflow_grant($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [
      environment,
      handleHash,
      assertion.jkt,
      assertion.jti,
      assertion.expiresAt,
      purpose,
      'web',
      [scope],
      null,
    ]
  );
  expect(old.outcome).toBe('created');
  const fresh = await workflow.create({
    ...workflowInput,
    assertion: { ...assertion, jti: randomUUID() },
  });
  expect(fresh.outcome).toBe('created');
  if (fresh.outcome !== 'created') throw new Error('Missing unbound grant');
  const scenarios = [
    ['issued', 'web', scope, [purpose]],
    ['wrong_workload', 'other', scope, ['other']],
    ['scope_not_granted', 'web', 'cloud-agent-next:sessions.write', ['other']],
    ['purpose_not_allowed', 'web', scope, ['other']],
  ] as const;
  for (const [expected, workload, requestedScope, purposes] of scenarios) {
    const {
      rows: [legacy],
    } = await app.query<{ outcome: string; token_id: string | null }>(
      'select * from uts.mint_workflow_token($1,$2,$3,$4,$5,60)',
      [environment, workload, old.grant_id, requestedScope, purposes]
    );
    const result = await workflow.mint({
      environment,
      workload,
      grantId: fresh.grantId,
      scope: requestedScope,
      purposes,
      lifetimeSeconds: 60,
    });
    expect([legacy.outcome, result.outcome]).toEqual([expected, expected]);
    expect(legacy.token_id !== null).toBe(expected === 'issued');
    if (result.outcome === 'issued') expect(result.subjectId).toBe(account);
  }
  const audit = async (grantId: string) =>
    (
      await owner.query(
        `select event_type,
    event->'data' #- '{attributes,grantId}' #- '{attributes,tokenRefs}' as data
    from uts.audit_events where event #>> '{data,attributes,grantId}' = $1 order by id`,
        [grantId]
      )
    ).rows;
  const legacyAudit = await audit(old.grant_id);
  expect(legacyAudit).toHaveLength(5);
  expect(await audit(fresh.grantId)).toEqual(legacyAudit);
});

it('restricts reserved bot provisioning to its fixed identity and matching membership', async () => {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const org = randomUUID();
  const bot = `bot-ci-${org}`;
  const ensure = (id: string, email: string) =>
    app.query('insert into uts.accounts (id, primary_email) values ($1,$2)', [id, email]);
  // The same app role registers ordinary accounts through the sign-in flow.
  await expect(ensure('ordinary-account', 'ordinary@example.test')).resolves.toMatchObject({
    rowCount: 1,
  });
  await expect(ensure('bot-ci-unknown', 'ci-bot-unknown@kilocode.internal')).rejects.toMatchObject({
    code: '42501',
  });
  await expect(ensure('bot-internal-unknown', 'unknown@kilocode.internal')).rejects.toMatchObject({
    code: '42501',
  });
  await expect(ensure(bot, 'wrong@example.test')).rejects.toMatchObject({ code: '42501' });
  expect(await ensureCiBotAccount(db.url('uts_app_b'), ctx, org)).toBe(true);
  await expect(
    app.query(
      `insert into uts.org_memberships (org_id,account_id,role,event_version)
    values ($1,$2,'member',0)`,
      [randomUUID(), bot]
    )
  ).rejects.toMatchObject({ code: '42501' });
  await expect(
    app.query(
      `insert into uts.org_memberships (org_id,account_id,role,event_version)
    values ($1,$2,'owner',0)`,
      [org, bot]
    )
  ).rejects.toMatchObject({ code: '42501' });
  const account = await insertAccount(owner);
  await app.query('begin');
  try {
    await app.query('set constraints uts.workflow_grant_source_binding immediate');
    await expect(
      app.query(
        `insert into uts.workflow_grants
      (id,account_id,purpose,requesting_workload,client_id,allowed_scopes,source_bound)
      values ($1,$2,$3,'web','kilo-web',$4,true)`,
        [randomUUID(), account, purpose, [scope]]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'workflow_source_binding' });
  } finally {
    await app.query('rollback');
  }
});

it('admits only Web with the fixed bot selector and audits refusing a deleted internal bot', async () => {
  const owner = await db.connectAsOwner();
  const app = await db.connect('uts_app_a');
  const { userId, workload } = BOUNCER_WATCH_BOT;
  const post = (bot: string, caller: string, mode = 'on') =>
    handleInternalBotAccount(
      new Request(`https://fixture.invalid${UTS_INTERNAL_BOT_ACCOUNT_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ bot }),
      }),
      mode,
      async () => ({ status: 'verified', workload: caller }),
      selector => ensureInternalBotAccount(db.url('uts_app_b'), ctx, environment, selector)
    );
  expect((await post(workload, 'web', 'off')).status).toBe(404);
  expect((await post(workload, workload)).status).toBe(403);
  expect((await post(userId, 'web')).status).toBe(400);
  expect(
    (await owner.query('select event_type from uts.audit_events where account_id = $1', [userId]))
      .rows
  ).toEqual([]);
  await owner.query(
    `insert into uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
    values ($1, 'revoke', 'account_deleted', 1, gen_random_uuid())`,
    [userId]
  );
  const legacy = await app.query('select * from uts.ensure_internal_bot_account($1, $2)', [
    environment,
    workload,
  ]);
  expect(legacy.rows).toEqual([
    { outcome: 'conflict', account_created: false, membership_created: false },
  ]);
  const response = await post(workload, 'web');
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'account_unusable' });
  expect((await owner.query('select id from uts.accounts where id = $1', [userId])).rows).toEqual(
    []
  );
  const { rows } = await owner.query<{ event_type: string; data: unknown }>(
    "select event_type, event->'data' as data from uts.audit_events where account_id = $1 order by id",
    [userId]
  );
  expect(rows).toHaveLength(2);
  expect(rows[0].event_type).toBe('ai.kilo.uts.internal_bot_account.denied');
  expect(rows[1]).toEqual(rows[0]);
});
