import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expect, it } from 'vitest';
import { identityStoreAccount, type CreatePatInput } from '../../src/account/store';
import { identityStoreWebSessions, type MintInput, type MintResult } from '../../src/bff/store';
import { IdentityStore } from '../../src/db/client';
import { identityStoreGrants, type DelegatedExchangeInput } from '../../src/grants/store';
import { TestDatabase } from './harness';

const hash = (value: string) => createHash('sha256').update(value).digest();
const subject = 'token-differential';
const browserId = randomUUID();
const deviceId = randomUUID();
const grantId = randomUUID();
const orgId = randomUUID();
const inheritedOrgId = randomUUID();
const subjectTokenId = randomUUID();
const environment = 'development';
const delegatedFrom = 'kilo-api:cloud-agent.sessions.write';
const delegatedTo = 'kilo-gateway:inference';
type MintProjection = Omit<Extract<MintResult, { outcome: 'issued' }>, 'mintTime'>;

async function seed(owner: pg.Client, t: Date) {
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    subject,
    'token-differential@example.test',
  ]);
  await owner.query(
    `INSERT INTO uts.device_sessions
    (id, account_id, client_class, device_label, platform, auth_time, amr)
    VALUES ($1, $2, 'desktop', 'fixture', 'linux', $3, '{passkey}')`,
    [deviceId, subject, t]
  );
  await owner.query(
    `INSERT INTO uts.refresh_grants
    (id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
      allowed_scopes, idle_expires_at, expires_at)
    VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, ARRAY[$6]::text[],
      $7::timestamptz + interval '30 days', $7::timestamptz + interval '180 days')`,
    [grantId, subject, deviceId, hash('grant'), hash('device-jkt'), delegatedFrom, t]
  );
  // The legacy bridge shape must not count as a fresh credential sign-in.
  await owner.query(
    `INSERT INTO uts.browser_sessions
    (id, account_id, handle_hash, handle_issued_at, handle_auth_time, handle_amr, auth_time, amr,
      last_seen_at, idle_expires_at, expires_at)
    VALUES ($1, $2, $3, $4, $4, '{legacy_session}', $4, '{legacy_session}', $4,
      $4::timestamptz + interval '1 minute', $4::timestamptz + interval '1 minute')`,
    [browserId, subject, hash('handle'), t]
  );
  await owner.query(
    `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
    VALUES ($1, $2, 'admin', 1)`,
    [orgId, subject]
  );
}

async function capture(db: TestDatabase, arm: 'legacy' | 'drizzle', t: Date) {
  const owner = await db.connectAsOwner();
  const login = await db.connect('uts_app_a');
  await seed(owner, t);
  const store = new IdentityStore(login);
  const account = identityStoreAccount(store);
  const browser = identityStoreWebSessions(store);
  const grants = identityStoreGrants(store);
  const create = async (
    input: CreatePatInput
  ): Promise<{
    outcome: string;
    id?: string;
    createdAt?: Date;
    expiresAt?: Date;
  }> => {
    if (arm === 'drizzle') return await account.createPat(input);
    const { rows } = await login.query<{
      outcome: string;
      new_pat_id?: string;
      pat_created_at?: Date;
      pat_expires_at?: Date;
    }>('SELECT * FROM uts.create_pat($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
      input.environment,
      input.accountId,
      input.grantId,
      input.name,
      input.tokenHash,
      input.lastFour,
      input.scope,
      input.orgId,
      input.lifetimeDays,
    ]);
    const row = rows[0];
    return {
      outcome: row.outcome,
      id: row.new_pat_id,
      createdAt: row.pat_created_at,
      expiresAt: row.pat_expires_at,
    };
  };
  const pat = {
    environment,
    accountId: subject,
    grantId,
    name: 'differential',
    tokenHash: hash('pat'),
    lastFour: 'abcd',
    scope: 'uts:probe.read',
    orgId,
    lifetimeDays: 2,
  } satisfies CreatePatInput;
  const refused = await create({ ...pat, grantId: browserId });
  const created = await create(pat);
  if (!created.id || !created.createdAt || !created.expiresAt)
    throw new Error('PAT success fixture did not create');
  const patId = created.id;
  const revoke = async () => {
    if (arm === 'drizzle') {
      const result = await account.revokePat({ environment, accountId: subject, grantId, patId });
      return { outcome: result.outcome, ids: result.feedEntries.map(entry => entry.id) };
    }
    const { rows } = await owner.query<{ outcome: string; ids: string[] }>(
      `
      SELECT outcome, ARRAY(SELECT entry ->> 'id'
        FROM jsonb_array_elements(CASE outcome WHEN 'revoked' THEN uts.feed_entries_of_statement()
         WHEN 'already_revoked' THEN uts.live_feed_entries('pat', $4::text) ELSE '[]'::jsonb END) AS entry) AS ids
      FROM uts.revoke_pat($1,$2,$3,$4)`,
      [environment, subject, grantId, patId]
    );
    return rows[0];
  };
  const firstRevoke = await revoke();
  const again = await revoke();

  const bot = { ...pat, name: 'differential bot', tokenHash: hash('bot') };
  const botId = await (async () => {
    if (arm === 'drizzle') {
      const made = await account.createBotKey(bot);
      return made.outcome === 'created' ? made.id : null;
    }
    const { rows } = await login.query<{ new_key_id: string | null }>(
      'SELECT new_key_id FROM uts.create_bot_key($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [
        environment,
        subject,
        grantId,
        orgId,
        bot.name,
        bot.tokenHash,
        bot.lastFour,
        bot.scope,
        bot.lifetimeDays,
      ]
    );
    return rows[0]?.new_key_id;
  })();
  if (!botId) throw new Error('bot success fixture did not create');
  await owner.query(
    `UPDATE uts.org_bot_keys SET status = 'flagged', flagged_at = $1 WHERE id = $2`,
    [t, botId]
  );
  const botAction = { environment, accountId: subject, grantId, orgId, keyId: botId } as const;
  const kept =
    arm === 'drizzle'
      ? await account.keepBotKey(botAction)
      : (
          await login.query<{ outcome: string }>(
            'SELECT outcome FROM uts.keep_bot_key($1,$2,$3,$4,$5)',
            [environment, subject, grantId, orgId, botId]
          )
        ).rows[0]?.outcome;
  const botRevoked =
    arm === 'drizzle'
      ? (await account.revokeBotKey(botAction)).outcome
      : (
          await login.query<{ outcome: string }>(
            'SELECT outcome FROM uts.revoke_bot_key($1,$2,$3,$4,$5)',
            [environment, subject, grantId, orgId, botId]
          )
        ).rows[0]?.outcome;

  const assertion = {
    jti: 'mint-fixture-assertion-001',
    jkt: hash('client-jkt'),
    expiresAt: new Date(t.getTime() + 60_000),
  };
  const mintInput = {
    environment,
    assertion,
    handleHash: hash('handle'),
    scope: 'uts:pats.manage',
    orgId: null,
    stepUp: false,
  } satisfies MintInput;
  const mint = async (input: MintInput): Promise<MintProjection | { outcome: string }> => {
    if (arm === 'drizzle') {
      const result = await browser.mint(input);
      if (result.outcome !== 'issued') return result;
      return {
        outcome: result.outcome,
        subjectId: result.subjectId,
        sessionId: result.sessionId,
        orgId: result.orgId,
        orgRole: result.orgRole,
        authTime: result.authTime,
        amr: result.amr,
        scopes: result.scopes,
        tokenIds: result.tokenIds,
        sessionDeadline: result.sessionDeadline,
      };
    }
    const { rows } = await login.query<MintProjection>(
      `SELECT outcome, subject_id AS "subjectId", web_session_id AS "sessionId",
      bound_org_id AS "orgId", org_role AS "orgRole", signed_in_at AS "authTime", sign_in_methods AS amr,
      token_scopes AS scopes, token_ids AS "tokenIds", session_deadline AS "sessionDeadline"
      FROM uts.mint_web_session_token($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        environment,
        input.handleHash,
        input.assertion.jkt,
        input.assertion.jti,
        input.assertion.expiresAt,
        input.scope,
        input.stepUp,
        input.orgId,
        input.inheritedMembership?.role ?? null,
      ]
    );
    return rows[0]?.outcome === 'issued' ? rows[0] : { outcome: rows[0]?.outcome };
  };
  const minted = await mint(mintInput);
  if (!('tokenIds' in minted)) throw new Error('browser fixture did not mint');
  const replay = await mint(mintInput);
  const inherited = await mint({
    ...mintInput,
    orgId: inheritedOrgId,
    inheritedMembership: { source: 'inherited', role: 'admin' },
    scope: 'git-token-service:bitbucket.repositories.read',
    assertion: { ...assertion, jti: 'mint-fixture-assertion-002' },
  });
  if (!('tokenIds' in inherited)) throw new Error('inherited membership fixture did not mint');
  expect(inherited.orgRole).toBe('admin');
  expect(inherited.orgId).toBe(inheritedOrgId);

  const exchangeInput = {
    environment,
    clientKind: 'first_party',
    accountId: subject,
    clientId: 'kilo-cli',
    grantId,
    orgId: null,
    subjectScope: delegatedFrom,
    subjectIssuedAt: t,
    subjectTokenId,
    subjectKid: 'test-kid',
    scope: delegatedTo,
    actor: 'cloud-agent-next',
    lifetimeSeconds: 180,
  } satisfies DelegatedExchangeInput;
  const exchange = async (scope: string) => {
    if (arm === 'drizzle') return await grants.exchangeDelegated({ ...exchangeInput, scope });
    const { rows } = await login.query<{ outcome: string; tokenId: string | null }>(
      `
      SELECT outcome, token_id AS "tokenId" FROM uts.exchange_delegated_token($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        environment,
        exchangeInput.clientKind,
        subject,
        exchangeInput.clientId,
        grantId,
        null,
        delegatedFrom,
        t,
        subjectTokenId,
        exchangeInput.subjectKid,
        scope,
        exchangeInput.actor,
        exchangeInput.lifetimeSeconds,
      ]
    );
    return rows[0];
  };
  const exchanged = await exchange(delegatedTo);
  const wrongDelegation = await exchange('kilo-api:mcp.call');
  await exchange('kilo-api:mcp.call');

  const state = await owner.query<{ snapshot: unknown }>(
    `SELECT jsonb_build_object(
    'pat', (SELECT jsonb_agg(jsonb_build_array(name, scope, audience, status, revoke_reason,
      expires_at - created_at, gate_pass_id = (SELECT id FROM uts.gate_passes WHERE action = 'pat_create')))
      FROM uts.personal_access_tokens),
    'keys', (SELECT jsonb_agg(jsonb_build_array(name, scope, status, flagged_at, kept_by, revoked_by,
      kept_at IS NOT NULL, revoked_at IS NOT NULL, expires_at - created_at,
      gate_pass_id = (SELECT id FROM uts.gate_passes WHERE action = 'bot_key_create'))) FROM uts.org_bot_keys),
    'pass', (SELECT jsonb_agg(jsonb_build_array(tier, action, satisfied_by, status, consumed_at = passed_at,
      expires_at - passed_at, device_session_id) ORDER BY action) FROM uts.gate_passes),
    'notices', (SELECT jsonb_agg(jsonb_build_array(kind, details - ARRAY['patId','botKeyId'],
      EXISTS (SELECT 1 FROM uts.audit_events WHERE event_id = notice.audit_event_id)) ORDER BY details ->> 'credential') FROM uts.notices AS notice),
    'feed', (SELECT jsonb_agg(jsonb_build_array(kind, subject_id = CASE WHEN kind = 'pat' THEN $1 ELSE $4 END,
      feed_expires_at - revoked_at) ORDER BY kind) FROM uts.revocations),
    'assertions', (SELECT jsonb_agg(jsonb_build_array(jti, expires_at) ORDER BY jti) FROM uts.dpop_proofs),
    'grantDenied', (SELECT denied_audited_at IS NOT NULL FROM uts.refresh_grants WHERE id = $2),
    'session', (SELECT jsonb_build_array(status, idle_expires_at, expires_at,
      denied_audited_at IS NOT NULL) FROM uts.browser_sessions WHERE id = $3),
    'audit', (SELECT jsonb_agg(jsonb_build_array(event_type, account_id, event #> '{data,outcome}',
      event #> '{data,outcomeDetail}', (event #> '{data,attributes}') - ARRAY[
        'patId','patRef','botKeyId','botKeyRef','tokenRefs','handleRef','gatePassId','expiresAt','tokenLifetimeCapSeconds']) ORDER BY id)
      FROM uts.audit_events)
  ) AS snapshot`,
    [patId, grantId, browserId, botId]
  );
  const refs = await owner.query<{ event_type: string; refs: string[] }>(`SELECT event_type,
    event #> '{data,attributes,tokenRefs}' AS refs FROM uts.audit_events
    WHERE event_type IN ('ai.kilo.uts.token.issued', 'ai.kilo.uts.token.exchanged') ORDER BY id`);
  expect(refs.rows.map(row => row.refs)).toEqual([
    minted.tokenIds,
    inherited.tokenIds,
    ['tokenId' in exchanged && exchanged.tokenId],
  ]);
  const { tokenIds, ...claims } = minted;
  return {
    outcomes: [
      refused.outcome,
      created.outcome,
      firstRevoke.outcome,
      again.outcome,
      kept,
      botRevoked,
      minted.outcome,
      replay.outcome,
      inherited.outcome,
      exchanged.outcome,
      wrongDelegation.outcome,
    ],
    feedMatches: firstRevoke.ids[0] === patId && again.ids[0] === patId,
    lifetime: created.expiresAt.getTime() - created.createdAt.getTime(),
    claims,
    tokens: tokenIds.length,
    state: state.rows[0].snapshot,
  };
}

it('matches credential, assertion, delegated mint, feed and audit effects across independent database clones', async () => {
  const databases = await Promise.all([
    TestDatabase.create(),
    TestDatabase.create(),
    TestDatabase.create(),
  ]);
  try {
    const t = new Date(Date.now() - 3_000);
    const [base, repeat, head] = await Promise.all([
      capture(databases[0], 'legacy', t),
      capture(databases[1], 'legacy', t),
      capture(databases[2], 'drizzle', t),
    ]);
    expect(base.outcomes).toEqual([
      'gate_required',
      'created',
      'revoked',
      'already_revoked',
      'kept',
      'revoked',
      'issued',
      'assertion_replay',
      'issued',
      'issued',
      'invalid_scope',
    ]);
    expect(base.feedMatches).toBe(true);
    expect(base.tokens).toBe(1);
    expect(base.lifetime).toBe(172_800_000);
    expect(repeat).toEqual(base);
    expect(head).toEqual(base);
  } finally {
    await Promise.all(databases.map(db => db.drop()));
  }
});
