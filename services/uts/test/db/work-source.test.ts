import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  TestDatabase,
  insertAccount,
  insertBrowserSession,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture, type OrgRole } from './sso-stub';
import {
  UTS_ENDPOINTS,
  UTS_EXCHANGE_POLICY,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type WorkGrantExchangeRule,
} from '@kilocode/uts-contracts';
import { IdentityStore } from '../../src/db/client';
import { handleWorkSourceRevoke } from '../../src/workflow-grants/work-source';
import { identityStoreSubjects } from '../../src/subjects/store';
import { revokeGitForgeGrant, workSources } from '../../src/workflow-grants/work-source-store';
import { identityStoreWorkflowGrants } from '../../src/workflow-grants/store';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

const environment = 'development';
const review: {
  actor: string;
  kind: 'installation' | 'run' | 'sandbox' | 'root';
  audience: string;
  purpose: string;
  scope: string;
  target: string;
  principal: 'session' | 'security_actor' | 'webhook_bot';
  org: string | null;
} = {
  actor: 'kilo-code-review-worker',
  kind: 'installation',
  audience: 'code-review',
  purpose: 'code-review',
  scope: 'cloud-agent-next:review-session.start',
  target: 'installation/example',
  principal: 'session',
  org: null,
};

async function browserAuthority(account: string) {
  const session = await insertBrowserSession(owner, account);
  const hash = randomBytes(32);
  await owner.query(
    `UPDATE uts.browser_sessions
     SET handle_hash = $2, handle_issued_at = now() - interval '1 minute',
       handle_auth_time = now() - interval '1 hour', handle_amr = '{oauth}'
     WHERE id = $1`,
    [session, hash]
  );
  return { hash, session };
}

async function membership(account: string, org: string, role: OrgRole) {
  authorityFixture.member(account, org, role);
}

async function enroll(hash: Buffer, source = review, jti = randomUUID(), jkt = randomBytes(32)) {
  return workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  ).create({
    environment,
    handleHash: hash,
    assertion: { jti, jkt, expiresAt: new Date(Date.now() + 300_000) },
    purpose: source.purpose,
    requestingWorkload: source.actor,
    scopes: [source.scope],
    orgId: source.org,
    source: source.kind,
    subjectAudience: source.audience,
    target: source.target,
    principal: source.principal,
  });
}

/** Web's removal of `subject` from `org`, through the subject store. */
function removedFrom(org: string, subject: string) {
  return identityStoreSubjects(new IdentityStore(app)).syncMembershipRemoval({
    environment,
    workload: 'web',
    request: {
      operation_id: randomUUID(),
      subject,
      actor: 'user:owner-1',
      source_version: 7,
      org_id: org,
      change: 'removed',
      notify: [],
    },
  });
}

async function enrolled(hash: Buffer, source = review) {
  const row = await enroll(hash, source);
  expect(row.outcome).toBe('created');
  if (row.outcome !== 'created') throw new Error('Missing enrolled grant ID');
  return row.grantId;
}

/** The exchange rule the registry publishes for `actor`, `kind` and `targetScope`. */
function ruleOf(actor: string, kind: 'installation' | 'run' | 'sandbox', targetScope: string) {
  const rule = UTS_EXCHANGE_POLICY[actor]?.find(
    entry =>
      entry.source !== 'access_token' && entry.source === kind && entry.targetScope === targetScope
  );
  if (rule === undefined || rule.source === 'access_token')
    throw new Error(`Missing exchange rule for ${actor} ${kind} ${targetScope}`);
  return rule as WorkGrantExchangeRule;
}

async function exchange(
  grant: string,
  source = review,
  subject: string | null = null,
  validated = false,
  rule = ruleOf(source.actor, source.kind === 'root' ? 'installation' : source.kind, source.scope)
) {
  return workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  ).exchange({
    environment,
    grantId: grant,
    actor: source.actor,
    rule,
    target: source.target,
    resolvedSubject: subject,
    linkValidated: validated,
  });
}

it('enrolls only with live browser authority and single-use client assertion', async () => {
  const account = await insertAccount(owner);
  const { hash, session } = await browserAuthority(account);
  const jti = randomUUID();
  const jkt = randomBytes(32);
  expect(await enroll(randomBytes(32))).toEqual({ outcome: 'invalid_session' });
  expect(await enroll(hash, review, jti, jkt)).toMatchObject({ outcome: 'created' });
  expect(await enroll(hash, review, jti, jkt)).toEqual({
    outcome: 'assertion_replay',
  });
  await owner.query('DELETE FROM uts.browser_sessions WHERE id = $1', [session]);
  expect(await enroll(hash)).toEqual({ outcome: 'invalid_session' });
});

it('retires only the personal GitHub workflow grant and keeps its revocation on retry', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const scope = 'git-token-service:github-user-authorizations.read';
  const created = await identityStoreWorkflowGrants(
    new IdentityStore(app),
    authorityFixture.ports
  ).create({
    environment,
    handleHash: hash,
    assertion: {
      jti: randomUUID(),
      jkt: randomBytes(32),
      expiresAt: new Date(Date.now() + 120_000),
    },
    purpose: 'git-forge',
    requestingWorkload: 'web',
    scopes: [scope],
    orgId: null,
  });
  if (created.outcome !== 'created') throw new Error('test grant not created');
  const grant = created.grantId;
  const separateGrant = await enrolled(hash);
  const revoke = (id: string) =>
    revokeGitForgeGrant(
      db.url('uts_app_a'),
      { waitUntil: () => undefined },
      environment,
      id,
      scope
    );
  expect(await revoke(separateGrant)).toEqual({ outcome: 'not_found', feed_entries: [] });
  const context = { waitUntil: () => undefined };
  const target = `github-user-authorization:${randomUUID()}`;
  const published: string[] = [];
  const retire = (enabled: boolean, pending: boolean, workload = 'web') =>
    handleWorkSourceRevoke(
      new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ grant_id: grant, target }),
      }),
      {
        config: {
          environment,
          endpoints: UTS_ENDPOINTS.development,
          jurisdiction: 'none',
          relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async () => ({ status: 'verified', workload }),
        store: workSources(db.url('uts_app_a'), context, authorityFixture.ports),
        validateWebRevocation: async input =>
          pending && input.grant_id === grant && input.target === target ? 'valid' : 'not_found',
        publish: async entries => {
          published.push(...entries.map(entry => entry.id));
          return 'published';
        },
        ...(enabled && {
          revokeGitForgeGrant: (id, grantScope) =>
            revokeGitForgeGrant(db.url('uts_app_a'), context, environment, id, grantScope),
        }),
      }
    );
  expect((await retire(false, true)).status).toBe(404);
  expect((await retire(true, true, 'security-auto-analysis')).status).toBe(404);
  expect((await retire(true, false)).status).toBe(404);
  expect(published).toEqual([]);
  expect((await retire(true, true)).status).toBe(204);
  expect((await retire(true, true)).status).toBe(204);
  expect(published).toEqual([grant, grant]);
  expect(
    await identityStoreWorkflowGrants(new IdentityStore(app), authorityFixture.ports).mint({
      environment,
      grantId: grant,
      scope,
      workload: 'web',
      purposes: ['git-forge'],
      lifetimeSeconds: 300,
    })
  ).toEqual({ outcome: 'grant_inactive' });
});

it('refuses the retired GitLab credential target and scope', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const gitlabScope = 'git-token-service:gitlab.credentials.read';
  const created = await identityStoreWorkflowGrants(
    new IdentityStore(app),
    authorityFixture.ports
  ).create({
    environment,
    handleHash: hash,
    assertion: {
      jti: randomUUID(),
      jkt: randomBytes(32),
      expiresAt: new Date(Date.now() + 120_000),
    },
    purpose: 'git-forge',
    requestingWorkload: 'web',
    scopes: [gitlabScope],
    orgId: null,
  });
  if (created.outcome !== 'created') throw new Error('test grant not created');
  const grant = created.grantId;
  expect(
    await revokeGitForgeGrant(
      db.url('uts_app_a'),
      { waitUntil: () => undefined },
      environment,
      grant,
      gitlabScope
    )
  ).toEqual({ outcome: 'not_found', feed_entries: [] });
  const target = `gitlab-credential:${randomUUID()}`;
  const response = await handleWorkSourceRevoke(
    new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ grant_id: grant, target }),
    }),
    {
      config: {
        environment,
        endpoints: UTS_ENDPOINTS.development,
        jurisdiction: 'none',
        relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      callers: async () => ({ status: 'verified', workload: 'web' }),
      store: workSources(
        db.url('uts_app_a'),
        { waitUntil: () => undefined },
        authorityFixture.ports
      ),
      validateWebRevocation: async () => 'valid',
      publish: async () => 'published',
      revokeGitForgeGrant: (id, scope) =>
        revokeGitForgeGrant(
          db.url('uts_app_a'),
          { waitUntil: () => undefined },
          environment,
          id,
          scope
        ),
    }
  );
  expect(response.status).toBe(404);
});

it('refuses exchange of parentless review sources and disallows direct table writes', async () => {
  const account = await insertAccount(owner);
  const { hash } = await browserAuthority(account);
  const grant = await enrolled(hash);
  const reviewRule = ruleOf(review.actor, 'installation', review.scope);
  const refusals: [Partial<typeof review>, WorkGrantExchangeRule][] = [
    [{ actor: 'web' }, reviewRule],
    [
      { kind: 'run' },
      ruleOf('security-auto-analysis', 'run', 'cloud-agent-next:security-analysis.control'),
    ],
    [
      { purpose: 'webhook-trigger' },
      ruleOf(
        'cloudflare-webhook-agent-ingest',
        'installation',
        'cloud-agent-next:webhook.org-bot.execute'
      ),
    ],
    [
      { scope: 'cloud-agent-next:review-session.resume' },
      ruleOf(review.actor, 'installation', 'cloud-agent-next:review-session.resume'),
    ],
    [{ target: 'installation/other' }, reviewRule],
  ];
  for (const [mismatch, rule] of refusals) {
    expect(await exchange(grant, { ...review, ...mismatch }, null, false, rule)).toMatchObject({
      outcome: 'invalid_grant',
    });
  }
  expect(
    await identityStoreWorkflowGrants(new IdentityStore(app), authorityFixture.ports).mint({
      environment,
      grantId: grant,
      scope: review.scope,
      workload: review.actor,
      purposes: [review.purpose],
      lifetimeSeconds: 60,
    })
  ).toEqual({ outcome: 'grant_inactive' });
  for (const statement of [
    "UPDATE uts.work_sources SET target = 'other' WHERE grant_id = $1",
    'DELETE FROM uts.work_sources WHERE grant_id = $1',
  ]) {
    expect(await sqlStateOf(() => app.query(statement, [grant]))).toBe('42501');
  }
  expect(await exchange(grant)).toMatchObject({ outcome: 'invalid_grant' });
});

it('derives the Webhook bot at the issuer from the enrolled organization', async () => {
  const authorizer = await insertAccount(owner);
  const { hash } = await browserAuthority(authorizer);
  const org = randomUUID();
  const otherOrg = randomUUID();
  const bot = `bot-webhook-${org}`;
  const source: typeof review = {
    ...review,
    actor: 'cloudflare-webhook-agent-ingest',
    audience: 'webhook-agent-ingest',
    purpose: 'webhook-trigger',
    scope: 'cloud-agent-next:webhook.org-bot.execute',
    target: `org/${org}/trigger`,
    principal: 'webhook_bot',
    org,
  };
  await membership(authorizer, org, 'owner');
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    bot,
    `${bot}@example.test`,
  ]);
  await membership(bot, otherOrg, 'member');
  expect(await enroll(hash, source)).toMatchObject({ outcome: 'org_denied' });
  await membership(bot, org, 'member');
  expect(await enroll(hash, { ...source, target: `org/${otherOrg}/trigger` })).toMatchObject({
    outcome: 'org_denied',
  });
  const grant = await enrolled(hash, source);
  expect(await exchange(grant, source, authorizer)).toMatchObject({
    outcome: 'issued',
    subject_id: bot,
    org_id: org,
  });
  authorityFixture.removeMember(bot, org);
  // The removed membership is refused live; no mirror trigger writes a local revocation.
  expect(await exchange(grant, source)).toMatchObject({ outcome: 'invalid_grant' });
  // Web's removal event ends the bot's grant, which names the human authorizer as its account.
  expect(await removedFrom(org, bot)).toMatchObject({
    outcome: 'applied',
    feedEntries: [expect.objectContaining({ kind: 'workflow_grant', id: grant })],
  });
});

it('requires Web resolution of a Security organization principal and rechecks membership', async () => {
  const authorizer = await insertAccount(owner);
  const { hash } = await browserAuthority(authorizer);
  const org = randomUUID();
  const source: typeof review = {
    ...review,
    actor: 'security-auto-analysis',
    kind: 'run',
    audience: 'security-auto-analysis',
    purpose: 'security-auto-analysis',
    scope: 'cloud-agent-next:security-analysis.control',
    target: 'run/example',
    principal: 'security_actor',
    org,
  };
  await membership(authorizer, org, 'owner');
  const root = await enrolled(hash, {
    ...source,
    kind: 'root',
    target: `security-config:${randomUUID()}`,
  });
  const grant = await workSources(
    db.url('uts_app_a'),
    {
      waitUntil: () => undefined,
    },
    authorityFixture.ports
  ).derive({
    environment,
    grantId: root,
    actor: source.actor,
    rule: ruleOf(source.actor, 'run', source.scope),
    target: source.target,
  });
  if (!grant) throw new Error('Missing derived grant');
  expect(await exchange(grant, source)).toMatchObject({
    outcome: 'validate_link',
    parent_grant_id: root,
  });
  expect(await exchange(grant, source, null, true)).toMatchObject({
    outcome: 'resolve_principal',
    org_id: org,
  });
  const resolved = await insertAccount(owner);
  await membership(resolved, randomUUID(), 'owner');
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
  });
  await membership(resolved, org, 'admin');
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
  });
  authorityFixture.member(resolved, org, 'member');
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'issued',
    subject_id: resolved,
    org_id: org,
  });
  authorityFixture.removeMember(resolved, org);
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
  });

  // The removed member's live token names only the grant, so its removal ends that grant. A member
  // no token was minted for leaves it alone.
  expect(await removedFrom(org, await insertAccount(owner))).toEqual({
    outcome: 'already_applied',
    feedEntries: [],
  });
  expect(await removedFrom(org, resolved)).toMatchObject({
    outcome: 'applied',
    feedEntries: [expect.objectContaining({ kind: 'workflow_grant', id: grant })],
  });
  const { rows } = await owner.query<{ id: string; status: string }>(
    'SELECT id::text, status::text FROM uts.workflow_grants WHERE id = ANY($1::uuid[])',
    [[root, grant]]
  );
  expect(Object.fromEntries(rows.map(row => [row.id, row.status]))).toEqual({
    [root]: 'active',
    [grant]: 'revoked',
  });
});

it('allows only the enrolled producer and target to revoke, replaying the same feed entry', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const grant = await enrolled(hash);
  const store = workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  );
  const revoke = (actor: string, target: string) =>
    store.revoke({ environment, actor, grantId: grant, target });
  expect(await revoke('web', review.target)).toEqual({ outcome: 'not_found', feed_entries: [] });
  expect(await revoke('web', review.target)).toEqual({ outcome: 'not_found', feed_entries: [] });
  expect(await revoke(review.actor, 'installation/other')).toEqual({
    outcome: 'not_found',
    feed_entries: [],
  });
  const first = await revoke(review.actor, review.target);
  expect(first).toMatchObject({
    outcome: 'revoked',
    feed_entries: [{ kind: 'workflow_grant', id: grant, revokedBefore: null }],
  });
  const { rows } = await owner.query(
    `SELECT feed_expires_at - revoked_at = interval '20 minutes' AS lifetime
    FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = $1`,
    [grant]
  );
  expect(rows).toEqual([{ lifetime: true }]);
  expect(await revoke(review.actor, review.target)).toEqual(first);
  expect(await exchange(grant)).toMatchObject({ outcome: 'invalid_grant' });
});

it('takes the subject lock before deriving from a root grant', async () => {
  const account = await insertAccount(owner);
  const { hash } = await browserAuthority(account);
  const root = await enrolled(hash, {
    ...review,
    kind: 'root',
    target: `review-installation:${randomUUID()}`,
  });
  const holder = await db.connectAsOwner();
  await holder.query('BEGIN');
  const { rows } = await holder.query<{ pid: number }>(
    `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0)),
       pg_backend_pid() AS pid`,
    [account]
  );
  const deriving = workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  ).derive({
    environment,
    grantId: root,
    actor: review.actor,
    rule: ruleOf(review.actor, 'installation', review.scope),
    target: `review-attempt:${randomUUID()}`,
  });
  const drained = Promise.allSettled([deriving]);

  try {
    await waitForLockWaiters(owner, rows[0].pid, 1);
    await holder.query(`SELECT id FROM uts.accounts WHERE id = $1 FOR UPDATE`, [account]);
    await holder.query(
      `UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = $1`,
      [root]
    );
  } finally {
    await holder.query('COMMIT');
    await drained;
  }
  expect(await deriving).toBeNull();
});

it('derives an exact idempotent child from an active root, never from another child', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const installation: typeof review = {
    ...review,
    kind: 'root',
    target: `review-installation:${randomUUID()}`,
  };
  const run = { ...review, target: `review-attempt:${randomUUID()}` };
  const root = await enrolled(hash, installation);
  expect(
    await sqlStateOf(() =>
      app.query(
        `UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = $1`,
        [root]
      )
    )
  ).toBe('23514');
  expect(
    (await owner.query('SELECT kind FROM uts.revocations WHERE subject_id = $1', [root])).rows
  ).toEqual([]);
  const store = workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  );
  const candidate = UTS_EXCHANGE_POLICY[review.actor]?.find(
    rule => rule.source !== 'access_token' && rule.targetScope === review.scope
  );
  if (candidate === undefined || candidate.source === 'access_token')
    throw new Error('Missing review exchange rule');
  const rule = candidate;
  async function derive(
    grant: string,
    source = run,
    env: 'development' | 'production' = environment
  ) {
    return store.derive({
      environment: env,
      grantId: grant,
      actor: source.actor,
      rule: { ...rule, targetScope: source.scope },
      target: source.target,
    });
  }

  expect(await derive(root, { ...run, actor: 'web' })).toBeNull();
  expect(
    await derive(root, { ...run, scope: 'cloud-agent-next:review-session.resume' })
  ).toBeNull();
  expect(await derive(root, run, 'production')).toBeNull();
  expect(await exchange(root, installation)).toMatchObject({ outcome: 'invalid_grant' });
  const child = await derive(root);
  if (!child) throw new Error('Expected a derived grant');
  expect(await derive(root)).toBe(child);
  const competing = { ...run, target: `review-attempt:${randomUUID()}` };
  const [first, retry] = await Promise.all([derive(root, competing), derive(root, competing)]);
  expect(first).not.toBeNull();
  expect(first).toBe(retry);
  const competingRows = await owner.query(
    `SELECT source.parent_grant_id, grant_row.allowed_scopes, count(audit.id)::int AS audit_count
     FROM uts.work_sources AS source JOIN uts.workflow_grants AS grant_row ON grant_row.id = source.grant_id
     JOIN uts.audit_events AS audit ON audit.event #>> '{data,attributes,grantId}' = grant_row.id::text
     WHERE source.target = $1 GROUP BY source.parent_grant_id, grant_row.allowed_scopes`,
    [competing.target]
  );
  expect(competingRows.rows).toEqual([
    { parent_grant_id: root, allowed_scopes: [rule.targetScope], audit_count: 1 },
  ]);
  expect(await derive(child)).toBeNull();
  expect(await exchange(child, run)).toMatchObject({
    outcome: 'validate_link',
    parent_grant_id: root,
  });
  const lookup: Omit<Parameters<typeof store.exchange>[0], 'linkValidated'> = {
    environment,
    grantId: child,
    actor: review.actor,
    rule,
    target: run.target,
    resolvedSubject: null,
  };
  expect(await store.findRoot({ ...lookup, grantId: root })).toEqual({
    target: installation.target,
    org_id: null,
  });
  expect(await store.exchange({ ...lookup, linkValidated: false })).toMatchObject({
    outcome: 'validate_link',
    parent_grant_id: root,
  });
  expect(await store.exchange({ ...lookup, linkValidated: true })).toMatchObject({
    outcome: 'issued',
    parent_grant_id: root,
  });
  expect(await exchange(child, run, null, true)).toMatchObject({
    outcome: 'issued',
    parent_grant_id: root,
  });
  expect(
    await exchange(child, { ...run, target: `review-attempt:${randomUUID()}` }, null, true)
  ).toMatchObject({ outcome: 'invalid_grant' });

  expect(
    await workSources(
      db.url('uts_app_a'),
      { waitUntil: () => undefined },
      authorityFixture.ports
    ).revoke({
      environment,
      actor: review.actor,
      grantId: child,
      target: run.target,
    })
  ).toMatchObject({ feed_entries: [{ kind: 'workflow_grant', id: child }] });
  expect(await derive(root)).toBeNull();
  const newerRun = { ...run, target: `review-attempt:${randomUUID()}` };
  const otherChild = await derive(root, newerRun);
  if (!otherChild) throw new Error('Expected an independent derived grant');
  const entries: string[] = [];
  const revoke = (
    payload: { grant_id: string; target: string },
    credential: string = UTS_WORK_GRANT_REVOKE_SCOPE,
    mode: 'valid' | 'not_found' | 'unavailable' = 'valid'
  ) =>
    handleWorkSourceRevoke(
      new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        headers: { authorization: credential },
        body: JSON.stringify(payload),
      }),
      {
        config: {
          environment,
          endpoints: UTS_ENDPOINTS.development,
          jurisdiction: 'none',
          relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async (header, scope) =>
          header === scope && scope === UTS_WORK_GRANT_REVOKE_SCOPE
            ? { status: 'verified', workload: 'web' }
            : { status: 'insufficient_scope' },
        store: workSources(
          db.url('uts_app_a'),
          { waitUntil: () => undefined },
          authorityFixture.ports
        ),
        validateWebRevocation: async input =>
          input.grant_id === root && input.target === installation.target ? mode : 'not_found',
        publish: async results => {
          entries.push(...results.map(entry => entry.id));
          return 'published';
        },
      }
    );
  const payload = { grant_id: root, target: installation.target };
  expect((await revoke({ grant_id: otherChild, target: newerRun.target })).status).toBe(404);
  expect((await revoke({ ...payload, target: `review-installation:${randomUUID()}` })).status).toBe(
    404
  );
  expect((await revoke(payload, 'uts:work-grant.derive')).status).toBe(403);
  expect((await revoke(payload, UTS_WORK_GRANT_REVOKE_SCOPE, 'not_found')).status).toBe(404);
  expect((await revoke(payload, UTS_WORK_GRANT_REVOKE_SCOPE, 'unavailable')).status).toBe(503);
  expect(entries).toEqual([]);
  expect(await derive(root, newerRun)).toBe(otherChild);
  expect((await revoke(payload)).status).toBe(204);
  expect((await revoke(payload)).status).toBe(204);
  expect(entries).toEqual([root, root]);
  expect(await derive(root, newerRun)).toBeNull();
  expect(await exchange(otherChild, newerRun, null, true)).toMatchObject({
    outcome: 'invalid_grant',
  });
  expect(
    await store.exchange({
      ...lookup,
      grantId: otherChild,
      target: newerRun.target,
      linkValidated: true,
    })
  ).toEqual({ outcome: 'invalid_grant' });
});

it('binds bot exchange and revocation to each consenting member and the exact installation', async () => {
  const ownerId = await insertAccount(owner);
  const memberId = await insertAccount(owner);
  const organizationId = randomUUID();
  await membership(ownerId, organizationId, 'owner');
  await membership(memberId, organizationId, 'member');
  const installation: typeof review = {
    actor: 'web',
    kind: 'installation',
    audience: 'kilo-api',
    purpose: 'slack-bot',
    scope: 'kilo-gateway:slack.inference',
    target: `installation:${randomUUID()}`,
    principal: 'session',
    org: organizationId,
  };
  const ownerGrant = await enrolled((await browserAuthority(ownerId)).hash, installation);
  const memberGrant = await enrolled((await browserAuthority(memberId)).hash, installation);
  expect(await exchange(ownerGrant, installation)).toMatchObject({
    outcome: 'issued',
    subject_id: ownerId,
    org_id: organizationId,
  });
  expect(await exchange(memberGrant, installation)).toMatchObject({
    outcome: 'issued',
    subject_id: memberId,
    org_id: organizationId,
  });
  const wrong = { ...installation, target: `installation:${randomUUID()}` };
  expect(await exchange(ownerGrant, wrong)).toMatchObject({ outcome: 'invalid_grant' });
  const context = { waitUntil: () => undefined };
  const revoke = (target: string, login = 'uts_app_a' as const) =>
    workSources(db.url(login), context, authorityFixture.ports).revoke({
      environment,
      actor: 'web',
      grantId: ownerGrant,
      target,
    });
  expect(await revoke(wrong.target)).toMatchObject({ outcome: 'not_found' });
  for (const result of await Promise.all([
    revoke(installation.target),
    revoke(installation.target),
  ])) {
    expect(result).toMatchObject({
      outcome: 'revoked',
      feed_entries: [{ kind: 'workflow_grant', id: ownerGrant }],
    });
  }
  expect(await exchange(ownerGrant, installation)).toMatchObject({ outcome: 'invalid_grant' });
  expect(await exchange(memberGrant, installation)).toMatchObject({
    outcome: 'issued',
    subject_id: memberId,
  });
});

it('publishes a Web bot retirement only when its pending installation link is verified', async () => {
  const account = await insertAccount(owner);
  const installation = {
    ...review,
    actor: 'web',
    audience: 'kilo-api',
    purpose: 'slack-bot',
    scope: 'kilo-gateway:slack.inference',
    target: `installation:${randomUUID()}`,
  };
  const id = await enrolled((await browserAuthority(account)).hash, installation);
  const published: string[] = [];
  const revoke = (pending: boolean) =>
    handleWorkSourceRevoke(
      new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ grant_id: id, target: installation.target }),
      }),
      {
        config: {
          environment,
          endpoints: UTS_ENDPOINTS.development,
          jurisdiction: 'none',
          relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async () => ({ status: 'verified', workload: 'web' }),
        store: workSources(
          db.url('uts_app_a'),
          { waitUntil: () => undefined },
          authorityFixture.ports
        ),
        validateWebRevocation: async input =>
          pending && input.grant_id === id && input.target === installation.target
            ? 'valid'
            : 'not_found',
        publish: async entries => {
          published.push(...entries.map(entry => entry.id));
          return 'published';
        },
      }
    );

  expect((await revoke(false)).status).toBe(404);
  expect(published).toEqual([]);
  expect(await exchange(id, installation)).toMatchObject({ outcome: 'issued' });
  expect((await revoke(true)).status).toBe(204);
  expect((await revoke(true)).status).toBe(204);
  expect(published).toEqual([id, id]);
  expect(await exchange(id, installation)).toMatchObject({ outcome: 'invalid_grant' });
});

it('refuses work-source findRoot, derive, and exchange after the original WorkOS SSO connection is disabled (personal and optional-SSO org)', async () => {
  const store = workSources(
    db.url('uts_app_a'),
    { waitUntil: () => undefined },
    authorityFixture.ports
  );
  for (const orgMode of ['personal', 'optional'] as const) {
    const account = await insertAccount(owner);
    const ssoOrg = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrganizationId = `org_${randomUUID()}`;
    authorityFixture.policy(ssoOrg, 'optional');
    const { selectedSsoActivation } = authorityFixture.connection(ssoOrg, {
      workosConnectionId: connection,
      workosOrganizationId,
    });
    authorityFixture.domain(ssoOrg, `${ssoOrg.slice(0, 8)}.example.test`);
    if (orgMode === 'optional') await membership(account, ssoOrg, 'owner');
    const { hash, session } = await browserAuthority(account);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
           selected_sso_activation = $4
       WHERE id = $1`,
      [session, connection, workosOrganizationId, selectedSsoActivation]
    );
    const rootSource: typeof review = {
      ...review,
      kind: 'root',
      org: orgMode === 'optional' ? ssoOrg : null,
      target: `review-root:${orgMode}:${randomUUID()}`,
    };
    const childSource: typeof review = {
      ...review,
      kind: 'installation',
      org: orgMode === 'optional' ? ssoOrg : null,
      target: `review-child:${orgMode}:${randomUUID()}`,
    };
    const rule = ruleOf(review.actor, 'installation', review.scope);
    const root = await enrolled(hash, rootSource);
    const child = await store.derive({
      environment,
      grantId: root,
      actor: review.actor,
      rule,
      target: childSource.target,
    });
    expect(child).not.toBeNull();
    expect(await store.findRoot({ environment, grantId: root, actor: review.actor, rule })).toEqual(
      {
        target: rootSource.target,
        org_id: rootSource.org,
      }
    );
    expect(await exchange(child!, childSource, null, true)).toMatchObject({ outcome: 'issued' });

    authorityFixture.connectionStatus(connection, 'inactive');

    expect(
      await store.findRoot({ environment, grantId: root, actor: review.actor, rule })
    ).toBeNull();
    expect(
      await store.derive({
        environment,
        grantId: root,
        actor: review.actor,
        rule,
        target: `review-child-after:${randomUUID()}`,
      })
    ).toBeNull();
    expect(await exchange(child!, childSource, null, true)).toMatchObject({
      outcome: 'invalid_grant',
    });
  }
});
