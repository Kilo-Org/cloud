import { randomBytes, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { TestDatabase, insertAccount, insertBrowserSession, sqlStateOf } from './harness';
import {
  UTS_ENDPOINTS,
  UTS_EXCHANGE_POLICY,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
} from '@kilocode/uts-contracts';
import { StatementFeedEntriesSchema } from '../../src/revocation/entries';
import { handleWorkSourceRevoke } from '../../src/workflow-grants/work-source';
import { revokeGitForgeGrant, workSources } from '../../src/workflow-grants/work-source-store';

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

async function membership(account: string, org: string, role: string) {
  await owner.query(
    'INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, $3, 1)',
    [org, account, role]
  );
}

async function enroll(hash: Buffer, source = review, jti = randomUUID(), jkt = randomBytes(32)) {
  return workSources(db.url('uts_app_a'), { waitUntil: () => undefined }).create({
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

async function enrolled(hash: Buffer, source = review) {
  const row = await enroll(hash, source);
  expect(row.outcome).toBe('created');
  if (row.outcome !== 'created') throw new Error('Missing enrolled grant ID');
  return row.grantId;
}

async function exchange(
  grant: string,
  source = review,
  subject: string | null = null,
  validated = false
) {
  const { rows } = await app.query(
    'SELECT * FROM uts.exchange_work_source($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
    [
      environment,
      grant,
      source.actor,
      source.kind,
      source.audience,
      source.purpose,
      source.scope,
      source.target,
      source.principal,
      subject,
      validated,
    ]
  );
  return rows[0];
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
  const { rows } = await app.query<{ grant_id: string }>(
    `SELECT * FROM uts.create_workflow_grant($1, $2, $3, $4, now() + interval '2 minutes',
      'git-forge', 'web', ARRAY[$5]::text[], NULL)`,
    [environment, hash, randomBytes(32), randomUUID(), scope]
  );
  const grant = rows[0]?.grant_id;
  if (!grant) throw new Error('test grant not created');
  const separateGrant = await enrolled(hash);
  const revoke = (id: string) =>
    app.query('SELECT * FROM uts.revoke_git_forge_grant($1, $2, $3)', [environment, id, scope]);
  expect((await revoke(separateGrant)).rows).toEqual([{ outcome: 'not_found', feed_entries: [] }]);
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
          extensionReleaseClient: false,
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async () => ({ status: 'verified', workload }),
        store: workSources(db.url('uts_app_a'), context),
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
  const mint = await app.query(
    `SELECT outcome FROM uts.mint_workflow_token($1, 'web', $2, $3, ARRAY['git-forge']::text[], 300)`,
    [environment, grant, scope]
  );
  expect(mint.rows).toEqual([{ outcome: 'grant_inactive' }]);
});

it('refuses the retired GitLab credential target and scope', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const gitlabScope = 'git-token-service:gitlab.credentials.read';
  const { rows } = await app.query<{ grant_id: string }>(
    `SELECT * FROM uts.create_workflow_grant($1, $2, $3, $4, now() + interval '2 minutes',
      'git-forge', 'web', ARRAY[$5]::text[], NULL)`,
    [environment, hash, randomBytes(32), randomUUID(), gitlabScope]
  );
  const grant = rows[0]?.grant_id;
  if (!grant) throw new Error('test grant not created');
  expect(
    (
      await app.query('SELECT * FROM uts.revoke_git_forge_grant($1, $2, $3)', [
        environment,
        grant,
        gitlabScope,
      ])
    ).rows
  ).toEqual([{ outcome: 'not_found', feed_entries: [] }]);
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
        extensionReleaseClient: false,
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      callers: async () => ({ status: 'verified', workload: 'web' }),
      store: workSources(db.url('uts_app_a'), { waitUntil: () => undefined }),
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

it('retires only the personal GitHub workflow grant and keeps its revocation on retry', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const scope = 'git-token-service:github-user-authorizations.read';
  const { rows } = await app.query<{ grant_id: string }>(
    `SELECT * FROM uts.create_workflow_grant($1, $2, $3, $4, now() + interval '2 minutes',
      'git-forge', 'web', ARRAY[$5]::text[], NULL)`,
    [environment, hash, randomBytes(32), randomUUID(), scope]
  );
  const grant = rows[0]?.grant_id;
  if (!grant) throw new Error('test grant not created');
  const separateGrant = await enrolled(hash);
  const revoke = (id: string) =>
    app.query('SELECT * FROM uts.revoke_git_forge_grant($1, $2, $3)', [environment, id, scope]);
  expect((await revoke(separateGrant)).rows).toEqual([{ outcome: 'not_found', feed_entries: [] }]);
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
          extensionReleaseClient: false,
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async () => ({ status: 'verified', workload }),
        store: workSources(db.url('uts_app_a'), context),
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
  const mint = await app.query(
    `SELECT outcome FROM uts.mint_workflow_token($1, 'web', $2, $3, ARRAY['git-forge']::text[], 300)`,
    [environment, grant, scope]
  );
  expect(mint.rows).toEqual([{ outcome: 'grant_inactive' }]);
});

it('refuses the retired GitLab credential target and scope', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const gitlabScope = 'git-token-service:gitlab.credentials.read';
  const { rows } = await app.query<{ grant_id: string }>(
    `SELECT * FROM uts.create_workflow_grant($1, $2, $3, $4, now() + interval '2 minutes',
      'git-forge', 'web', ARRAY[$5]::text[], NULL)`,
    [environment, hash, randomBytes(32), randomUUID(), gitlabScope]
  );
  const grant = rows[0]?.grant_id;
  if (!grant) throw new Error('test grant not created');
  expect(
    (
      await app.query('SELECT * FROM uts.revoke_git_forge_grant($1, $2, $3)', [
        environment,
        grant,
        gitlabScope,
      ])
    ).rows
  ).toEqual([{ outcome: 'not_found', feed_entries: [] }]);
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
        extensionReleaseClient: false,
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      callers: async () => ({ status: 'verified', workload: 'web' }),
      store: workSources(db.url('uts_app_a'), { waitUntil: () => undefined }),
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
  for (const mismatch of [
    { actor: 'web' },
    { kind: 'run' },
    { audience: 'kilo-api' },
    { purpose: 'webhook-trigger' },
    { scope: 'cloud-agent-next:review-session.resume' },
    { target: 'installation/other' },
    { principal: 'security_actor' },
  ] satisfies Partial<typeof review>[]) {
    expect(await exchange(grant, { ...review, ...mismatch })).toMatchObject({
      outcome: 'invalid_grant',
      token_id: null,
    });
  }
  const { rows } = await app.query(
    'SELECT * FROM uts.mint_workflow_token($1, $2, $3, $4, $5, 60)',
    [environment, review.actor, grant, review.scope, [review.purpose]]
  );
  expect(rows).toMatchObject([{ outcome: 'grant_inactive', token_id: null }]);
  for (const statement of [
    "UPDATE uts.work_sources SET target = 'other' WHERE grant_id = $1",
    'DELETE FROM uts.work_sources WHERE grant_id = $1',
  ]) {
    expect(await sqlStateOf(() => app.query(statement, [grant]))).toBe('42501');
  }
  expect(await exchange(grant)).toMatchObject({ outcome: 'invalid_grant', token_id: null });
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
  await owner.query(
    "UPDATE uts.org_memberships SET status = 'removed', removed_at = now() WHERE org_id = $1 AND account_id = $2",
    [org, bot]
  );
  expect(await exchange(grant, source)).toMatchObject({ outcome: 'invalid_grant', token_id: null });
  const revoked = await owner.query<{ kind: string }>(
    'SELECT kind FROM uts.revocations WHERE subject_id = $1',
    [grant]
  );
  expect(revoked.rows).toEqual([{ kind: 'workflow_grant' }]);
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
  const { rows } = await app.query<{ grant_id: string }>(
    `SELECT uts.derive_work_source($1, $2, $3, $4, $5, $6, $7) AS grant_id`,
    [environment, root, source.actor, source.purpose, source.scope, source.kind, source.target]
  );
  const grant = rows[0]?.grant_id;
  if (!grant) throw new Error('Missing derived grant');
  expect(await exchange(grant, source)).toMatchObject({
    outcome: 'validate_link',
    parent_grant_id: root,
  });
  expect(await exchange(grant, source, null, true)).toMatchObject({
    outcome: 'resolve_principal',
    token_id: null,
    subject_id: null,
    org_id: org,
  });
  const resolved = await insertAccount(owner);
  await membership(resolved, randomUUID(), 'owner');
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
    token_id: null,
  });
  await membership(resolved, org, 'admin');
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
    token_id: null,
  });
  await owner.query(
    "UPDATE uts.org_memberships SET role = 'member' WHERE org_id = $1 AND account_id = $2",
    [org, resolved]
  );
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'issued',
    subject_id: resolved,
    org_id: org,
  });
  await owner.query(
    "UPDATE uts.org_memberships SET status = 'removed', removed_at = now() WHERE org_id = $1 AND account_id = $2",
    [org, resolved]
  );
  expect(await exchange(grant, source, resolved, true)).toMatchObject({
    outcome: 'invalid_grant',
    token_id: null,
  });
});

it('allows only the enrolled producer and target to revoke, replaying the same feed entry', async () => {
  const { hash } = await browserAuthority(await insertAccount(owner));
  const grant = await enrolled(hash);
  const store = workSources(db.url('uts_app_a'), { waitUntil: () => undefined });
  const revoke = (actor: string, target: string) =>
    store.revoke({ environment, actor, grantId: grant, target });
  async function legacyRevoke(actor: string, target: string) {
    const { rows } = await app.query<{ outcome: string; feed_entries: unknown }>(
      'SELECT * FROM uts.revoke_work_source($1, $2, $3, $4)',
      [environment, actor, grant, target]
    );
    return {
      outcome: rows[0].outcome,
      feed_entries: StatementFeedEntriesSchema.parse(rows[0].feed_entries),
    };
  }
  expect(await revoke('web', review.target)).toEqual(await legacyRevoke('web', review.target));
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
  expect(first).toEqual(await legacyRevoke(review.actor, review.target));
  const { rows } = await owner.query(
    `SELECT feed_expires_at - revoked_at = interval '20 minutes' AS lifetime
    FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = $1`,
    [grant]
  );
  expect(rows).toEqual([{ lifetime: true }]);
  expect(await revoke(review.actor, review.target)).toEqual(first);
  expect(await exchange(grant)).toMatchObject({ outcome: 'invalid_grant', token_id: null });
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
  const store = workSources(db.url('uts_app_a'), { waitUntil: () => undefined });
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
  for (const legacyFirst of [true, false]) {
    const competing = { ...run, target: `review-attempt:${randomUUID()}` };
    const legacy = async () => {
      const {
        rows: [row],
      } = await app.query<{ grant_id: string | null }>(
        'SELECT uts.derive_work_source($1, $2, $3, $4, $5, $6, $7) AS grant_id',
        [
          environment,
          root,
          review.actor,
          rule.purpose,
          rule.targetScope,
          rule.source,
          competing.target,
        ]
      );
      return row.grant_id;
    };
    const modern = () => derive(root, competing);
    const calls = legacyFirst ? [legacy(), modern()] : [modern(), legacy()];
    const [first, retry] = await Promise.all(calls);
    expect(first).not.toBeNull();
    expect(first).toBe(retry);
    const { rows } = await owner.query(
      `SELECT source.parent_grant_id, grant_row.allowed_scopes, count(audit.id)::int AS audit_count
       FROM uts.work_sources AS source JOIN uts.workflow_grants AS grant_row ON grant_row.id = source.grant_id
       JOIN uts.audit_events AS audit ON audit.event #>> '{data,attributes,grantId}' = grant_row.id::text
       WHERE source.target = $1 GROUP BY source.parent_grant_id, grant_row.allowed_scopes`,
      [competing.target]
    );
    expect(rows).toEqual([
      { parent_grant_id: root, allowed_scopes: [rule.targetScope], audit_count: 1 },
    ]);
  }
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

  const revokedChild = await app.query('SELECT * FROM uts.revoke_work_source($1, $2, $3, $4)', [
    environment,
    review.actor,
    child,
    run.target,
  ]);
  expect(revokedChild.rows[0]).toMatchObject({
    feed_entries: [{ kind: 'workflow_grant', id: child }],
  });
  expect(await derive(root)).toBeNull();
  const newerRun = { ...run, target: `review-attempt:${randomUUID()}` };
  const otherChild = await derive(root, newerRun);
  if (!otherChild) throw new Error('Expected an independent derived grant');
  const entries: string[] = [];
  const revoke = (
    payload: { grant_id: string; target: string },
    credential = UTS_WORK_GRANT_REVOKE_SCOPE,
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
          extensionReleaseClient: false,
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async (header, scope) =>
          header === scope && scope === UTS_WORK_GRANT_REVOKE_SCOPE
            ? { status: 'verified', workload: 'web' }
            : { status: 'insufficient_scope' },
        store: workSources(db.url('uts_app_a'), { waitUntil: () => undefined }),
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
  const revoke = (client: pg.Client, target: string) =>
    client.query('SELECT * FROM uts.revoke_work_source($1, $2, $3, $4)', [
      environment,
      'web',
      ownerGrant,
      target,
    ]);
  expect((await revoke(app, wrong.target)).rows).toMatchObject([{ outcome: 'not_found' }]);
  const concurrent = await db.connect('uts_app_a');
  for (const result of await Promise.all([
    revoke(app, installation.target),
    revoke(concurrent, installation.target),
  ])) {
    expect(result.rows).toMatchObject([
      { outcome: 'revoked', feed_entries: [{ kind: 'workflow_grant', id: ownerGrant }] },
    ]);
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
          extensionReleaseClient: false,
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        callers: async () => ({ status: 'verified', workload: 'web' }),
        store: workSources(db.url('uts_app_a'), { waitUntil: () => undefined }),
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
