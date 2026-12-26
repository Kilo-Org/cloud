import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import {
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_SCOPE,
  UTS_ENDPOINTS,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_SCOPE,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JtiUse } from '../../src/bff/client-auth';
import { browserRecoveryCodeChallenge } from '../../src/bff/client-auth';
import { endAllWebSessions, endWebSession } from '../../src/bff/session-end';
import { writeSessionAudit } from '../../src/bff/session-audit';
import {
  type MintResult,
  type WebCodeInput,
  type WebSessionStore,
  identityStoreWebSessions,
} from '../../src/bff/store';
import { IdentityStore, createUtsDb } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { type GrantStore, identityStoreGrants } from '../../src/grants/store';
import { type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { type TicketStore, identityStoreTickets } from '../../src/tickets/store';
import { accessTokenClaims } from '../../src/token/mint';
import { identityStoreWorkflowGrants } from '../../src/workflow-grants/store';
import { workSources } from '../../src/workflow-grants/work-source-store';
import {
  TestDatabase,
  insertAccount,
  insertBrowserSession,
  insertGatePass,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture, type OrgRole } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The browser-session statements of the web BFF (migration 0013) through the Worker's own
 * statements (`src/bff/store.ts`), run as the app login against the migrated schema. Sign-in
 * sessions, step-ups, device grants and subject revocations other slices write are inserted as
 * the owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let sessions: WebSessionStore;
let grants: GrantStore;
let subjects: SubjectStore;
let tickets: TicketStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  sessions = identityStoreWebSessions(new IdentityStore(app), authorityFixture.ports);
  grants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports);
  subjects = identityStoreSubjects(new IdentityStore(app), undefined, undefined, false, {
    sso: authorityFixture.sso,
  });
  tickets = identityStoreTickets(new IdentityStore(app), authorityFixture.ports);
});
afterAll(() => db.drop());

const environment = 'development' as const;
const REDIRECT = 'http://localhost:3000/api/auth/uts/callback';
const SCOPE = 'uts:browser-session.read';
/** The issuer config the claim builder reads; the session statements use only its issuer. */
const claimConfig: UtsConfig = {
  environment,
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:3000'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const keyJkt = randomBytes(32);
/** A fresh client assertion use: one `jti` under the test key, valid 5 minutes. */
const assertion = (jti = `jti-${randomUUID()}`): JtiUse => ({
  jkt: keyJkt,
  jti,
  expiresAt: new Date(Date.now() + 300_000),
});

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

async function sessionRow(id: string) {
  const result = await owner.query(
    `SELECT status, handle_hash, handle_issued_at, handle_auth_time, handle_amr::text[] AS handle_amr,
       token_hash, last_seen_at, idle_expires_at, revoke_reason
     FROM uts.browser_sessions WHERE id = $1`,
    [id]
  );
  return result.rows[0];
}

type WebCode = { code: string; verifier: string; challenge: string };

async function issueWebCode(
  accountId: string,
  browserSessionId: string,
  options: {
    authTime?: Date;
    codeChallenge?: string;
    orgId?: string;
    scopes?: string[];
  } = {}
): Promise<WebCode> {
  const code = token();
  const verifier = token();
  const challenge = options.codeChallenge ?? sha256(verifier).toString('base64url');
  const scopes = options.scopes ?? [SCOPE];
  const outcome = await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'confidential_web', clientId: 'kilo-web' },
    accountId,
    browserSessionId,
    redirectUri: REDIRECT,
    audiences: [...new Set(scopes.map(scope => scope.split(':', 1)[0]))],
    scopes,
    orgId: options.orgId ?? null,
    codeChallenge: challenge,
    authTime: options.authTime ?? new Date(Date.now() - 120_000),
    amr: ['oauth'],
  });
  expect(outcome).toMatchObject({ outcome: 'issued' });
  return { code, verifier, challenge };
}

function exchange(
  code: WebCode,
  handle: string,
  overrides: {
    jti?: string;
    redirect?: string;
    challenge?: string;
    recovery?: WebCodeInput['recovery'];
  } = {}
) {
  return sessions.exchangeCode({
    environment,
    codeHash: sha256(code.code),
    clientId: 'kilo-web',
    redirectUri: overrides.redirect ?? REDIRECT,
    codeChallenge: overrides.challenge ?? code.challenge,
    assertion: assertion(overrides.jti),
    handleHash: sha256(handle),
    scopes: null,
    resources: null,
    ...(overrides.recovery === undefined ? {} : { recovery: overrides.recovery }),
  });
}

/** A signed-in account with one browser session that holds a BFF handle. */
async function webSession() {
  const accountId = await insertAccount(owner);
  const sessionId = await insertBrowserSession(owner, accountId);
  const handle = token();
  const code = await issueWebCode(accountId, sessionId);
  const issued = await exchange(code, handle);
  expect(issued.outcome).toBe('issued');
  return { accountId, sessionId, handle, code };
}

/** A stored passkey under a gate pass of `sessionId`, for a step-up of that session. */
async function insertStepUpPasskey(accountId: string, sessionId: string): Promise<string> {
  const passId = await insertGatePass(owner, accountId, 'passkey_add', sessionId);
  const {
    rows: [{ id }],
  } = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
       backed_up, rp_id, name, user_handle, gate_pass_id)
     VALUES ($1, $2, $3, false, false, 'localhost', 'key', $4, $5) RETURNING id`,
    [accountId, randomBytes(32), randomBytes(32), randomBytes(32), passId]
  );
  return id;
}

const handleInput = (handle: string) => ({
  environment,
  handleHash: sha256(handle),
  assertion: assertion(),
});

it('denies an acknowledged authority hold at token mint and code exchange', async () => {
  const { accountId: subject, sessionId, handle } = await webSession();
  const pendingCode = await issueWebCode(subject, sessionId);
  const mint = () =>
    sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: false, orgId: null });
  expect((await mint()).outcome).toBe('issued');
  const workload = 'web';
  const held = await subjects.authorityHold({
    environment,
    workload,
    action: 'prepare',
    request: {
      intent_id: randomUUID(),
      subject,
      predecessor_version: 0,
      mutation_digest: 'a'.repeat(64),
      effects: [
        {
          kind: 'email',
          body: {
            operation_id: randomUUID(),
            subject,
            actor: 'system:test',
            primary_email: 'new@example.test',
            source_version: 1,
          },
        },
      ],
    },
  });
  if (held.outcome !== 'prepared') throw new Error('expected an accepted hold');
  // The hold masks the account, not the session: mint answers a retry, not a terminal refusal.
  expect((await mint()).outcome).toBe('temporarily_unavailable');
  // The hold masks the account, not the session: a read retries without losing the handle.
  expect((await sessions.read(handleInput(handle))).outcome).toBe('temporarily_unavailable');
  // A valid callback code behind the same hold answers its own retry and stays unconsumed, so
  // the browser can reload the callback once the hold aborts.
  expect(await exchange(pendingCode, token())).toEqual({ outcome: 'account_held' });
  const stored = await owner.query<{ status: string }>(
    'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
    [sha256(pendingCode.code)]
  );
  expect(stored.rows).toEqual([{ status: 'issued' }]);
  expect(
    await subjects.authorityHold({
      environment,
      workload,
      action: 'abort',
      request: {
        intent_id: held.intent_id,
        subject,
        batch_digest: held.batch_digest,
      },
    })
  ).toMatchObject({ outcome: 'aborted' });
  expect((await mint()).outcome).toBe('issued');
  expect((await sessions.read(handleInput(handle))).outcome).toBe('active');
  // The same code completes the sign-in: the hold consumed and rotated nothing.
  const exchangeHandle = token();
  expect(await exchange(pendingCode, exchangeHandle)).toMatchObject({ outcome: 'issued' });
  expect(await sessions.read(handleInput(exchangeHandle))).toMatchObject({ outcome: 'active' });
});

it('keeps expired, mismatched and spent callback codes terminal under a prepared hold', async () => {
  const { accountId, sessionId } = await webSession();
  const expired = await issueWebCode(accountId, sessionId);
  await owner.query(
    `UPDATE uts.authorization_codes SET created_at = now() - interval '2 minutes',
       expires_at = now() - interval '1 minute' WHERE code_hash = $1`,
    [sha256(expired.code)]
  );
  const mismatched = await issueWebCode(accountId, sessionId);
  const spent = await issueWebCode(accountId, sessionId);
  const spentHandle = token();
  expect(await exchange(spent, spentHandle)).toMatchObject({ outcome: 'issued' });
  const held = await prepareCredentialRemoval(accountId);
  expect((await sessions.read(handleInput(spentHandle))).outcome).toBe('temporarily_unavailable');
  // The hold answers only a code that is otherwise complete: a dead one stays terminal.
  expect((await exchange(expired, token())).outcome).toBe('invalid_grant');
  expect((await exchange(mismatched, token(), { challenge: token() })).outcome).toBe(
    'invalid_grant'
  );
  // A spent code retried under another handle names no session, held or not.
  expect((await exchange(spent, token())).outcome).toBe('invalid_grant');
  // Its own retry is still a retry: the hold answers it without consuming what is already spent.
  expect(await exchange(spent, spentHandle)).toEqual({ outcome: 'account_held' });
  await abortCredentialRemoval(accountId, held);
  expect((await sessions.read(handleInput(spentHandle))).outcome).toBe('active');
  expect(await exchange(spent, spentHandle)).toMatchObject({ outcome: 'issued' });
});

it('answers a retryable 503 for a due-for-touch mint and ticket during a hold, and resumes after abort', async () => {
  const { accountId, sessionId, handle } = await webSession();
  // Due for a touch: a hold must mask the session before any touch write. The idle window moves
  // with the last-seen clock so the session's own lifetime check still holds.
  await owner.query(
    `UPDATE uts.browser_sessions
       SET last_seen_at = now() - interval '6 minutes',
           idle_expires_at = least(expires_at, now() + interval '14 days' - interval '6 minutes')
     WHERE id = $1`,
    [sessionId]
  );
  const before = await sessionRow(sessionId);
  const held = await subjects.authorityHold({
    environment,
    workload: 'web',
    action: 'prepare',
    request: {
      intent_id: randomUUID(),
      subject: accountId,
      predecessor_version: 0,
      mutation_digest: 'a'.repeat(64),
      effects: [
        {
          kind: 'email',
          body: {
            operation_id: randomUUID(),
            subject: accountId,
            actor: 'system:test',
            primary_email: 'new@example.test',
            source_version: 1,
          },
        },
      ],
    },
  });
  if (held.outcome !== 'prepared') throw new Error('expected an accepted hold');

  const mint = () =>
    sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: false, orgId: null });
  const issueTicket = () =>
    sessions.issueTicket({
      ...handleInput(handle),
      ticketHash: sha256(token()),
      purpose: 'stream',
      audience: 'cloud-agent-stream',
      resource: 'stream:session-1',
      scope: 'cloud-agent-next:stream',
      orgId: null,
    });
  expect((await mint()).outcome).toBe('temporarily_unavailable');
  expect((await issueTicket()).outcome).toBe('temporarily_unavailable');
  expect((await sessions.read(handleInput(handle))).outcome).toBe('temporarily_unavailable');
  // A retryable answer writes nothing: the session keeps its idle clock and no ticket exists.
  expect(await sessionRow(sessionId)).toEqual(before);
  const ticketRows = await owner.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM uts.tickets WHERE account_id = $1',
    [accountId]
  );
  expect(ticketRows.rows[0].count).toBe(0);

  expect(
    await subjects.authorityHold({
      environment,
      workload: 'web',
      action: 'abort',
      request: { intent_id: held.intent_id, subject: accountId, batch_digest: held.batch_digest },
    })
  ).toMatchObject({ outcome: 'aborted' });
  expect((await mint()).outcome).toBe('issued');
  expect((await issueTicket()).outcome).toBe('issued');
});

async function prepareCredentialRemoval(subject: string) {
  const held = await subjects.authorityHold({
    environment,
    workload: 'web',
    action: 'prepare',
    request: {
      intent_id: randomUUID(),
      subject,
      predecessor_version: 0,
      mutation_digest: 'a'.repeat(64),
      effects: [
        {
          kind: 'email',
          body: {
            operation_id: randomUUID(),
            subject,
            actor: 'system:test',
            primary_email: 'new@example.test',
            source_version: 1,
          },
        },
      ],
    },
  });
  if (held.outcome !== 'prepared') throw new Error('expected an accepted hold');
  return held;
}

async function abortCredentialRemoval(
  subject: string,
  held: { intent_id: string; batch_digest: string }
) {
  expect(
    await subjects.authorityHold({
      environment,
      workload: 'web',
      action: 'abort',
      request: { intent_id: held.intent_id, subject, batch_digest: held.batch_digest },
    })
  ).toMatchObject({ outcome: 'aborted' });
}

it.each(['plain', 'source-bound'] as const)(
  'leaves a %s workflow assertion reusable during a hold',
  async kind => {
    const { accountId, handle } = await webSession();
    const input = {
      ...handleInput(handle),
      purpose: 'code-review',
      requestingWorkload: 'kilo-code-review-worker',
      scopes: ['cloud-agent-next:review-session.start'],
      orgId: null,
    };
    const create =
      kind === 'plain'
        ? () =>
            identityStoreWorkflowGrants(new IdentityStore(app), authorityFixture.ports).create(
              input
            )
        : () =>
            workSources(
              db.url('uts_app_a'),
              { waitUntil: () => undefined },
              authorityFixture.ports
            ).create({
              ...input,
              source: 'installation',
              subjectAudience: 'code-review',
              target: 'installation/example',
              principal: 'session',
            });
    const held = await prepareCredentialRemoval(accountId);
    expect(await create()).toEqual({ outcome: 'account_held' });
    await abortCredentialRemoval(accountId, held);
    expect(await create()).toMatchObject({ outcome: 'created' });
    expect(await create()).toEqual({ outcome: 'assertion_replay' });
  }
);

it('keeps invalid_session for an ended or expired session during a prepared hold', async () => {
  for (const ending of ['revoked', 'expired'] as const) {
    const { accountId, sessionId, handle } = await webSession();
    const held = await prepareCredentialRemoval(accountId);
    if (ending === 'revoked') {
      await owner.query(
        `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(),
           revoke_reason = 'session_ended' WHERE id = $1`,
        [sessionId]
      );
    } else {
      await owner.query(
        `UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second'
         WHERE id = $1`,
        [sessionId]
      );
    }
    // The session's own end comes first: the hold never revives it.
    expect((await sessions.read(handleInput(handle))).outcome).toBe('invalid_session');
    expect(
      (await sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: false, orgId: null }))
        .outcome
    ).toBe('invalid_session');
    expect(
      (
        await sessions.issueTicket({
          ...handleInput(handle),
          ticketHash: sha256(token()),
          purpose: 'stream',
          audience: 'cloud-agent-stream',
          resource: 'stream:session-1',
          scope: 'cloud-agent-next:stream',
          orgId: null,
        })
      ).outcome
    ).toBe('invalid_session');
    await abortCredentialRemoval(accountId, held);
  }
});

it('keeps invalid_session for a blocked account, even under a hold that began blocked', async () => {
  const { accountId, handle } = await webSession();
  await owner.query(
    `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
    [accountId]
  );
  expect((await sessions.read(handleInput(handle))).outcome).toBe('invalid_session');
  await owner.query(
    `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
       batch_digest, state, saved_status)
     VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'blocked')`,
    [randomUUID(), accountId]
  );
  expect((await sessions.read(handleInput(handle))).outcome).toBe('invalid_session');
  expect(await sessions.listDevices(handleInput(handle))).toEqual({ outcome: 'invalid_session' });
});

async function firstPartyGrant(accountId: string, clientClass: 'desktop' | 'mobile') {
  const device = await owner.query<{ id: string }>(
    `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
     VALUES ($1, $2, 'device', 'linux', now(), '{passkey}') RETURNING id`,
    [accountId, clientClass]
  );
  const grant = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, '{kilo-api:profile.read}', now() + interval '30 days',
       now() + interval '180 days') RETURNING id`,
    [
      accountId,
      device.rows[0].id,
      clientClass === 'desktop' ? 'kilo-cli' : 'kilo-mobile',
      clientClass,
      randomBytes(32),
      randomBytes(32),
    ]
  );
  return { deviceSessionId: device.rows[0].id, grantId: grant.rows[0].id };
}

async function grantStatus(grantId: string): Promise<string> {
  const result = await owner.query<{ status: string }>(
    'SELECT status FROM uts.refresh_grants WHERE id = $1',
    [grantId]
  );
  return result.rows[0].status;
}

describe('kilo-web code exchange', () => {
  it('audits the scope lifetime separately from the cap on a code exchange near expiry', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    const code = await issueWebCode(accountId, sessionId);
    await owner.query(
      `UPDATE uts.browser_sessions SET expires_at = now() + interval '30 seconds',
         idle_expires_at = now() + interval '30 seconds' WHERE id = $1`,
      [sessionId]
    );
    const result = await exchange(code, token());
    if (result.outcome !== 'issued') throw new Error(`unexpected ${result.outcome}`);
    const lifetime =
      Math.floor(result.session.expiresAt.getTime() / 1000) -
      Math.floor(result.session.issuedAt.getTime() / 1000);
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      tokenLifetimeSeconds: ['600'],
      tokenLifetimeCapSeconds: [String(lifetime)],
    });
  });

  it('leaves the code and old handle unchanged on a recovery binding or same-second freshness refusal', async () => {
    const prior = await webSession();
    const freshAfter = new Date(Math.floor(Date.now() / 1000) * 1000 - 1_000 + 500);
    const after = new Date(freshAfter.getTime() + 1);
    const before = new Date(freshAfter.getTime() - 1);
    const setSessionTime = (time: Date, provenAuthTime: Date | null = time) =>
      owner.query(
        'UPDATE uts.browser_sessions SET auth_time = $1, proven_auth_time = $3 WHERE id = $2',
        [time, prior.sessionId, provenAuthTime]
      );
    await setSessionTime(after);
    const challenge = await browserRecoveryCodeChallenge('first-signed-request');
    const pending = await issueWebCode(prior.accountId, prior.sessionId, {
      authTime: after,
      codeChallenge: challenge,
    });
    const recovery = { subject: prior.accountId, freshAfter };
    const replacement = token();
    const handleBefore = await sessionRow(prior.sessionId);
    const issuanceBefore = (await auditRows(prior.accountId)).filter(
      row => row.type === 'ai.kilo.uts.token.issued'
    );
    async function expectUnchanged(candidate: WebCode) {
      const codeState = await owner.query(
        'SELECT status, consumed_at FROM uts.authorization_codes WHERE code_hash = $1',
        [sha256(candidate.code)]
      );
      expect(codeState.rows).toEqual([{ status: 'issued', consumed_at: null }]);
      expect(await sessionRow(prior.sessionId)).toEqual(handleBefore);
      expect(await sessions.read(handleInput(prior.handle))).toMatchObject({ outcome: 'active' });
      expect(
        (await auditRows(prior.accountId)).filter(row => row.type === 'ai.kilo.uts.token.issued')
      ).toEqual(issuanceBefore);
    }

    expect(
      await exchange(pending, replacement, {
        challenge: sha256(pending.verifier).toString('base64url'),
      })
    ).toEqual({ outcome: 'invalid_grant' });
    await expectUnchanged(pending);
    expect(
      await exchange(pending, replacement, {
        recovery,
        challenge: await browserRecoveryCodeChallenge('different-signed-request'),
      })
    ).toEqual({ outcome: 'invalid_grant' });
    await expectUnchanged(pending);
    expect(
      await exchange(pending, replacement, {
        recovery: { ...recovery, subject: 'another-account' },
      })
    ).toEqual({ outcome: 'invalid_grant' });
    await expectUnchanged(pending);

    await setSessionTime(before);
    const stale = await issueWebCode(prior.accountId, prior.sessionId, {
      authTime: before,
      codeChallenge: challenge,
    });
    expect(Math.floor(before.getTime() / 1000)).toBe(Math.floor(freshAfter.getTime() / 1000));
    expect(await exchange(stale, replacement, { recovery })).toEqual({ outcome: 'invalid_grant' });
    await expectUnchanged(stale);
    expect(await exchange(pending, replacement, { recovery })).toEqual({
      outcome: 'invalid_grant',
    });
    await expectUnchanged(pending);

    // A silent provider sign-in opens a newer session, but proves no new authentication.
    await setSessionTime(after, null);
    expect(await exchange(pending, replacement, { recovery })).toEqual({
      outcome: 'invalid_grant',
    });
    await expectUnchanged(pending);

    await setSessionTime(after);
    expect(await exchange(pending, replacement, { recovery })).toMatchObject({
      outcome: 'issued',
      subjectId: prior.accountId,
    });
    expect(await sessions.read(handleInput(replacement))).toMatchObject({ outcome: 'active' });
  });

  it('puts a handle on the browser session the code names and audits the tokens', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    const handle = token();
    const code = await issueWebCode(accountId, sessionId);
    const result = await exchange(code, handle);
    expect(result).toMatchObject({
      outcome: 'issued',
      subjectId: accountId,
      orgId: null,
      scopes: [SCOPE],
      amr: ['oauth'],
      session: { sessionId, subject: accountId, amr: ['oauth'], sso: null },
    });
    const row = await sessionRow(sessionId);
    expect(row.handle_hash).toEqual(sha256(handle));
    const audit = await auditRows(accountId);
    expect(audit.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.token.issued',
      event: {
        data: {
          attributes: { clientId: 'kilo-web', sessionId, rotation: 'session_handle' },
        },
      },
    });
    expect(JSON.stringify(audit)).not.toContain(handle);
  });

  it('answers a retry with the same session and handle, and changes nothing', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    const handle = token();
    const code = await issueWebCode(accountId, sessionId);
    const first = await exchange(code, handle);
    const before = await sessionRow(sessionId);
    const retry = await exchange(code, handle);
    expect(first.outcome).toBe('issued');
    expect(retry.outcome).toBe('issued');
    if (first.outcome !== 'issued' || retry.outcome !== 'issued') return;
    expect(retry.session).toEqual(first.session);
    expect(retry.tokenIds).not.toEqual(first.tokenIds);
    expect(await sessionRow(sessionId)).toEqual(before);
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      rotation: 'code_retry',
    });
  });

  it('refuses a retry with another verifier or redirect, and leaves the session live', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    const handle = token();
    const code = await issueWebCode(accountId, sessionId);
    expect((await exchange(code, handle)).outcome).toBe('issued');
    expect((await exchange({ ...code, challenge: token().slice(0, 43) }, handle)).outcome).toBe(
      'invalid_grant'
    );
    expect(
      (await exchange(code, handle, { redirect: 'http://localhost:3000/other' })).outcome
    ).toBe('invalid_grant');
    expect((await exchange(code, token())).outcome).toBe('invalid_grant');
    expect(
      (await sessions.read({ handleHash: sha256(handle), assertion: assertion() })).outcome
    ).toBe('active');
  });

  it('refuses an expired code without ending the session', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const code = await issueWebCode(accountId, sessionId);
    await owner.query(
      `UPDATE uts.authorization_codes SET created_at = now() - interval '2 minutes',
         expires_at = now() - interval '1 minute' WHERE code_hash = $1`,
      [sha256(code.code)]
    );
    expect((await exchange(code, token())).outcome).toBe('invalid_grant');
    expect(
      (await sessions.read({ handleHash: sha256(handle), assertion: assertion() })).outcome
    ).toBe('active');
  });

  it('refuses a replayed client assertion before it reads the code', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await insertBrowserSession(owner, accountId);
    const code = await issueWebCode(accountId, sessionId);
    const jti = `jti-${randomUUID()}`;
    await sessions.read({ handleHash: sha256(token()), assertion: assertion(jti) });
    expect((await exchange(code, token(), { jti })).outcome).toBe('assertion_replay');
    const stored = await owner.query(
      'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
      [sha256(code.code)]
    );
    expect(stored.rows[0].status).toBe('issued');
  });

  it('rotates the handle on a step-up: same session, old handle dead at once', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const before = await sessionRow(sessionId);
    // A passkey step-up of the session, then a new authorization in it.
    const passId = await insertGatePass(owner, accountId, 'passkey_add', sessionId);
    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'localhost', 'key', $4, $5) RETURNING id`,
      [accountId, randomBytes(32), randomBytes(32), randomBytes(32), passId]
    );
    const stepUp = await owner.query<{ completed_at: Date }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes') RETURNING completed_at`,
      [accountId, sessionId, passkey.rows[0].id]
    );
    const oldCode = await issueWebCode(accountId, sessionId);
    const newHandle = token();
    const rotated = await exchange(oldCode, newHandle);
    expect(rotated).toMatchObject({
      outcome: 'issued',
      session: { sessionId, amr: ['oauth', 'passkey'] },
    });
    if (rotated.outcome !== 'issued') return;
    expect(rotated.session.authTime).toEqual(stepUp.rows[0].completed_at);
    expect(rotated.session.issuedAt.getTime()).toBeGreaterThanOrEqual(
      before.handle_issued_at.getTime()
    );
    for (const call of [
      () => sessions.read({ handleHash: sha256(handle), assertion: assertion() }),
      () => sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: false, orgId: null }),
      () => sessions.revokeDevice({ ...handleInput(handle), sid: randomUUID() }),
    ]) {
      expect((await call()).outcome).toBe('invalid_session');
    }
    expect(
      (await sessions.read({ handleHash: sha256(newHandle), assertion: assertion() })).outcome
    ).toBe('active');
  });

  it('refuses a code issued before a passkey step-up, and keeps the stepped-up handle', async () => {
    const { accountId, sessionId, handle } = await webSession();
    // The code is issued first; the session then completes a passkey step-up, which moves its
    // handle proof forward without touching the code. Exchanging the older code must be refused
    // before it consumes itself or rotates the handle the step-up just strengthened.
    const stale = await issueWebCode(accountId, sessionId);
    const passId = await insertGatePass(owner, accountId, 'passkey_add', sessionId);
    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'localhost', 'key', $4, $5) RETURNING id`,
      [accountId, randomBytes(32), randomBytes(32), randomBytes(32), passId]
    );
    const {
      rows: [stepUpRow],
    } = await owner.query<{ completed_at: Date }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes') RETURNING completed_at`,
      [accountId, sessionId, passkey.rows[0].id]
    );
    const {
      rows: [stepUp],
    } = await owner.query<{ auth_time: Date }>(
      `UPDATE uts.browser_sessions
       SET handle_auth_time = $2,
           handle_amr = array(
             SELECT DISTINCT method FROM unnest(handle_amr || '{passkey}'::uts.auth_method[]) method
           )
       WHERE id = $1 RETURNING handle_auth_time AS auth_time`,
      [sessionId, stepUpRow.completed_at]
    );
    expect(await exchange(stale, token())).toEqual({ outcome: 'invalid_grant' });
    // Neither the code nor the stepped-up handle was touched.
    const codes = await owner.query<{ status: string }>(
      'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
      [sha256(stale.code)]
    );
    expect(codes.rows).toEqual([{ status: 'issued' }]);
    const stored = await sessionRow(sessionId);
    expect(stored.handle_hash).toEqual(sha256(handle));
    expect(stored.handle_auth_time).toEqual(stepUp.auth_time);
    expect(stored.handle_amr).toContain('passkey');
    const read = await sessions.read({ handleHash: sha256(handle), assertion: assertion() });
    expect(read).toMatchObject({ outcome: 'active' });
    if (read.outcome !== 'active') return;
    expect(read.session.authTime).toEqual(stepUp.auth_time);
    expect(read.session.amr).toContain('passkey');

    // A code issued after the passkey step-up folds the step-up and exchanges cleanly.
    const next = token();
    const issued = await exchange(await issueWebCode(accountId, sessionId), next);
    expect(issued.outcome).toBe('issued');
    if (issued.outcome !== 'issued') return;
    expect(issued.session.authTime).toEqual(stepUp.auth_time);
    expect(issued.session.amr).toContain('passkey');
  });

  it('refuses a code issued 100 microseconds before a step-up, and keeps both untouched', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const stale = await issueWebCode(accountId, sessionId);
    const passkeyId = await insertStepUpPasskey(accountId, sessionId);
    // The step-up completes 100 microseconds after the code was issued: inside one millisecond,
    // so either side rounded to a JavaScript `Date` would hide the newer proof.
    const {
      rows: [{ id: stepUpId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         completed_at, expires_at)
       SELECT $1, $2, 'gate', $3, code.created_at + interval '100 microseconds',
         code.created_at + interval '10 minutes'
       FROM uts.authorization_codes AS code WHERE code.code_hash = $4
       RETURNING id`,
      [accountId, sessionId, passkeyId, sha256(stale.code)]
    );
    await owner.query(
      `UPDATE uts.browser_sessions AS session SET
         handle_auth_time = (SELECT completed_at FROM uts.step_ups WHERE id = $2),
         handle_amr = array(
           SELECT DISTINCT method
           FROM unnest(session.handle_amr || '{passkey}'::uts.auth_method[]) method
         )
       WHERE session.id = $1`,
      [sessionId, stepUpId]
    );
    const before = await owner.query<{ auth_time: string; amr: string }>(
      `SELECT handle_auth_time::text AS auth_time, handle_amr::text AS amr
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    // Postgres sees the 100 microseconds: the code predates the handle proof.
    const newer = await owner.query<{ newer: boolean }>(
      `SELECT handle_auth_time > (
         SELECT created_at FROM uts.authorization_codes WHERE code_hash = $2
       ) AS newer FROM uts.browser_sessions WHERE id = $1`,
      [sessionId, sha256(stale.code)]
    );
    expect(newer.rows).toEqual([{ newer: true }]);
    expect(await exchange(stale, token())).toEqual({ outcome: 'invalid_grant' });
    const after = await owner.query<{ auth_time: string; amr: string }>(
      `SELECT handle_auth_time::text AS auth_time, handle_amr::text AS amr
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(after.rows).toEqual(before.rows);
    const codes = await owner.query<{ status: string }>(
      'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
      [sha256(stale.code)]
    );
    expect(codes.rows).toEqual([{ status: 'issued' }]);
    expect(
      (await sessions.read({ handleHash: sha256(handle), assertion: assertion() })).outcome
    ).toBe('active');
  });

  it('keeps a handle proof newer than the folded step-up when a later code exchanges', async () => {
    const { accountId, sessionId } = await webSession();
    const passkeyId = await insertStepUpPasskey(accountId, sessionId);
    // The handle holds a passkey proof 50 ms newer than the step-up row a later code folds:
    // that code must not replace the newer pair with the older candidate.
    const {
      rows: [{ id: stepUpId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         completed_at, expires_at)
       VALUES ($1, $2, 'gate', $3, now() - interval '1 minute', now() + interval '8 minutes')
       RETURNING id`,
      [accountId, sessionId, passkeyId]
    );
    await owner.query(
      `UPDATE uts.browser_sessions AS session SET
         handle_auth_time = (
           SELECT completed_at + interval '50 milliseconds' FROM uts.step_ups WHERE id = $2
         ),
         handle_amr = array(
           SELECT DISTINCT method
           FROM unnest(session.handle_amr || '{passkey}'::uts.auth_method[]) method
         )
       WHERE session.id = $1`,
      [sessionId, stepUpId]
    );
    const issued = await exchange(await issueWebCode(accountId, sessionId), token());
    expect(issued.outcome).toBe('issued');
    if (issued.outcome !== 'issued') return;
    expect(issued.session).toMatchObject({ sessionId, amr: expect.arrayContaining(['passkey']) });
    const kept = await owner.query<{ kept: boolean; amr: string }>(
      `SELECT handle_auth_time = (
         SELECT completed_at + interval '50 milliseconds' FROM uts.step_ups WHERE id = $2
       ) AS kept, handle_amr::text AS amr
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId, stepUpId]
    );
    expect(kept.rows[0]?.kept).toBe(true);
    expect(kept.rows[0]?.amr).toContain('passkey');
  });

  it('keeps the handle proof after the step-up row is cleaned up, when a later code exchanges', async () => {
    const { accountId, sessionId } = await webSession();
    const passkeyId = await insertStepUpPasskey(accountId, sessionId);
    const {
      rows: [{ id: stepUpId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         completed_at, expires_at)
       VALUES ($1, $2, 'gate', $3, now() - interval '1 minute', now() + interval '8 minutes')
       RETURNING id`,
      [accountId, sessionId, passkeyId]
    );
    const {
      rows: [{ auth_time: proofAuthTime }],
    } = await owner.query<{ auth_time: string }>(
      `UPDATE uts.browser_sessions AS session SET
         handle_auth_time = (SELECT completed_at FROM uts.step_ups WHERE id = $2),
         handle_amr = array(
           SELECT DISTINCT method
           FROM unnest(session.handle_amr || '{passkey}'::uts.auth_method[]) method
         )
       WHERE session.id = $1
       RETURNING handle_auth_time::text AS auth_time`,
      [sessionId, stepUpId]
    );
    // The maintenance sweep deletes the expired step-up row; the session keeps its proof.
    await owner.query('DELETE FROM uts.step_ups WHERE id = $1', [stepUpId]);
    const issued = await exchange(await issueWebCode(accountId, sessionId), token());
    expect(issued.outcome).toBe('issued');
    if (issued.outcome !== 'issued') return;
    expect(issued.session.amr).toContain('passkey');
    const stored = await owner.query<{ auth_time: string; amr: string }>(
      `SELECT handle_auth_time::text AS auth_time, handle_amr::text AS amr
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(stored.rows[0]?.auth_time).toBe(proofAuthTime);
    expect(stored.rows[0]?.amr).toContain('passkey');
  });

  it('B3-33: keeps the staff purpose when a later code rewrites the exact same handle proof', async () => {
    const { accountId, sessionId } = await webSession();
    const passkeyId = await insertStepUpPasskey(accountId, sessionId);
    const {
      rows: [{ id: stepUpId }],
    } = await owner.query<{ id: string }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id,
         completed_at, expires_at)
       VALUES ($1, $2, 'gate', $3, now() - interval '1 minute', now() + interval '8 minutes')
       RETURNING id`,
      [accountId, sessionId, passkeyId]
    );
    // The staff ceremony wrote this proof: the step-up's own time and the session's methods
    // with the passkey.
    await owner.query(
      `UPDATE uts.browser_sessions SET
         handle_auth_time = (SELECT completed_at FROM uts.step_ups WHERE id = $2),
         handle_amr = '{oauth,passkey}', handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1`,
      [sessionId, stepUpId]
    );
    const before = await owner.query<{ auth_time: string }>(
      'SELECT handle_auth_time::text AS auth_time FROM uts.browser_sessions WHERE id = $1',
      [sessionId]
    );
    const issued = await exchange(await issueWebCode(accountId, sessionId), token());
    expect(issued.outcome).toBe('issued');
    const after = await owner.query<{ auth_time: string; amr: string; purpose: string | null }>(
      `SELECT handle_auth_time::text AS auth_time, handle_amr::text AS amr,
              handle_step_up_purpose AS purpose
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(after.rows).toEqual([
      {
        auth_time: before.rows[0]?.auth_time,
        amr: '{oauth,passkey}',
        purpose: 'staff:uts:keys.revoke-kid',
      },
    ]);
  });

  it('B3-33: clears the staff purpose when a later code writes a newer handle proof', async () => {
    const { accountId, sessionId } = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET handle_auth_time = now() - interval '5 minutes',
         handle_amr = '{oauth,passkey}', handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1`,
      [sessionId]
    );
    const authTime = new Date(Date.now() - 60_000);
    const issued = await exchange(await issueWebCode(accountId, sessionId, { authTime }), token());
    expect(issued).toMatchObject({ outcome: 'issued', session: { amr: ['oauth'] } });
    const after = await owner.query<{ amr: string; purpose: string | null }>(
      `SELECT handle_amr::text AS amr, handle_step_up_purpose AS purpose
       FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );
    expect(after.rows).toEqual([{ amr: '{oauth}', purpose: null }]);
  });

  it('refuses a per-session-only runtime control scope before consuming the code or rotating the handle', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const before = await sessionRow(sessionId);
    const scope = PERSONAL_RUNTIME_CONTROL_SCOPES.interruptSession;
    const code = await issueWebCode(accountId, sessionId, { scopes: [scope] });
    expect(await exchange(code, token())).toEqual({ outcome: 'invalid_scope' });
    // Neither the code nor the working browser handle was touched.
    const stored = await owner.query<{ status: string }>(
      'SELECT status FROM uts.authorization_codes WHERE code_hash = $1',
      [sha256(code.code)]
    );
    expect(stored.rows).toEqual([{ status: 'issued' }]);
    const after = await sessionRow(sessionId);
    expect(after.handle_hash).toEqual(before.handle_hash);
    expect(after.handle_amr).toEqual(before.handle_amr);
    expect(
      (await sessions.read({ handleHash: sha256(handle), assertion: assertion() })).outcome
    ).toBe('active');
    // The live browser session still mints the same scope through its own route.
    expect(
      await sessions.mint({ ...handleInput(handle), scope, stepUp: false, orgId: null })
    ).toMatchObject({ outcome: 'issued', scopes: [scope] });
  });

  it('refuses a code whose browser session ended or a subject revocation covers', async () => {
    const { accountId, sessionId, handle } = await webSession();
    expect((await sessions.end(handleInput(handle))).outcome).toBe('ended');
    expect((await exchange(await issueCodeAfterEnd(accountId, sessionId), token())).outcome).toBe(
      'invalid_grant'
    );

    const other = await insertAccount(owner);
    const otherSession = await insertBrowserSession(owner, other);
    const code = await issueWebCode(other, otherSession);
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '20 minutes')`,
      [other]
    );
    expect((await exchange(code, token())).outcome).toBe('invalid_grant');
  });

  it('keeps the code shape: a kilo-web code has no DPoP key and names a browser session', async () => {
    const accountId = await insertAccount(owner);
    expect(
      await sqlStateOf(() =>
        owner.query(
          `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
             redirect_uri, scopes, code_challenge, auth_time, amr, expires_at)
           VALUES ($1, 'kilo-web', 'first_party', $2, $3, '{uts:browser-session.read}', $4, now(),
             '{oauth}', now() + interval '60 seconds')`,
          [randomBytes(32), accountId, REDIRECT, token()]
        )
      )
    ).toBe('23514');
  });
});

/** A code for an ended session can still be issued by the owner; the exchange refuses it. */
async function issueCodeAfterEnd(accountId: string, sessionId: string): Promise<WebCode> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  await owner.query(
    `INSERT INTO uts.authorization_codes (code_hash, client_id, client_kind, account_id,
       browser_session_id, redirect_uri, scopes, code_challenge, auth_time, amr, expires_at)
     VALUES ($1, 'kilo-web', 'first_party', $2, $3, $4, '{uts:browser-session.read}', $5, now(),
       '{oauth}', now() + interval '60 seconds')`,
    [sha256(code), accountId, sessionId, REDIRECT, challenge]
  );
  return { code, verifier, challenge };
}

describe('read and token', () => {
  it('reads a live session without moving its clocks, and refuses any other handle alike', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const before = await sessionRow(sessionId);
    const read = await sessions.read({ handleHash: sha256(handle), assertion: assertion() });
    expect(read).toMatchObject({
      outcome: 'active',
      session: { sessionId, subject: accountId, amr: ['oauth'] },
    });
    expect(await sessionRow(sessionId)).toEqual(before);
    expect(
      (await sessions.read({ handleHash: sha256(token()), assertion: assertion() })).outcome
    ).toBe('invalid_session');
  });

  it('mints one token, moves the idle clock at most once per 5 minutes, and audits it', async () => {
    const { accountId, sessionId, handle } = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
         idle_expires_at = now() + interval '13 days' WHERE id = $1`,
      [sessionId]
    );
    const minted = await sessions.mint({
      ...handleInput(handle),
      scope: SCOPE,
      stepUp: false,
      orgId: null,
    });
    expect(minted).toMatchObject({
      outcome: 'issued',
      sessionId,
      subjectId: accountId,
      scopes: [SCOPE],
    });
    const after = await sessionRow(sessionId);
    expect(minted).toMatchObject({ sessionDeadline: after.idle_expires_at });
    expect(after.idle_expires_at.getTime()).toBeGreaterThan(Date.now() + 13.9 * 86_400_000);
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      grantType: 'browser_session',
      sessionId,
    });
  });

  it('audits a full 60-second lifetime for each scoped personal runtime control', async () => {
    const { accountId, sessionId, handle } = await webSession();
    for (const scope of Object.values(PERSONAL_RUNTIME_CONTROL_SCOPES)) {
      expect(
        await sessions.mint({ ...handleInput(handle), scope, stepUp: false, orgId: null })
      ).toMatchObject({ outcome: 'issued', sessionId, scopes: [scope] });
      expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
        scopes: [scope],
        tokenLifetimeSeconds: ['60'],
        tokenLifetimeCapSeconds: ['60'],
      });
    }
  });

  it('caps the idle refresh and mint deadline at the absolute expiry', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const { rows } = await owner.query<{ expires_at: Date }>(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
         idle_expires_at = now() + interval '15 seconds', expires_at = now() + interval '30 seconds'
       WHERE id = $1 RETURNING expires_at`,
      [sessionId]
    );
    const result = await sessions.mint({
      ...handleInput(handle),
      scope: SCOPE,
      stepUp: false,
      orgId: null,
    });
    expect(result).toMatchObject({ outcome: 'issued', sessionDeadline: rows[0].expires_at });
    const audit = (await auditRows(accountId)).at(-1)?.event.data.attributes;
    if (result.outcome !== 'issued') throw new Error(`unexpected ${result.outcome}`);
    const lifetime =
      Math.floor(result.sessionDeadline.getTime() / 1000) -
      Math.floor(result.mintTime.getTime() / 1000);
    expect(audit).toMatchObject({
      tokenLifetimeSeconds: ['600'],
      tokenLifetimeCapSeconds: [String(lifetime)],
    });
  });

  it('returns the refreshed deadline when another transaction wins the idle refresh', async () => {
    const { sessionId, handle } = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
         idle_expires_at = now() + interval '13 days' WHERE id = $1`,
      [sessionId]
    );
    const monitor = await db.connect();
    await owner.query('BEGIN');
    let pending: Promise<MintResult> | undefined;
    try {
      const { rows } = await owner.query<{ pid: number; idle_expires_at: Date }>(
        `UPDATE uts.browser_sessions SET last_seen_at = now(),
           idle_expires_at = least(expires_at, now() + interval '14 days')
         WHERE id = $1 RETURNING pg_backend_pid() AS pid, idle_expires_at`,
        [sessionId]
      );
      pending = sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: false, orgId: null });
      let waiting = false;
      for (let attempt = 0; attempt < 200 && !waiting; attempt += 1) {
        const blocked = await monitor.query(
          `SELECT 1 FROM pg_stat_activity
           WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))`,
          [rows[0].pid]
        );
        waiting = blocked.rowCount === 1;
      }
      expect(waiting).toBe(true);
      await owner.query('COMMIT');
      expect(await pending).toMatchObject({
        outcome: 'issued',
        sessionDeadline: rows[0].idle_expires_at,
      });
    } finally {
      await owner.query('ROLLBACK');
      await pending;
    }
  });

  it('refuses a step-up scope without a recent passkey and writes nothing', async () => {
    const { accountId, handle } = await webSession();
    const before = (await auditRows(accountId)).length;
    expect(
      (await sessions.mint({ ...handleInput(handle), scope: SCOPE, stepUp: true, orgId: null }))
        .outcome
    ).toBe('step_up_required');
    expect((await auditRows(accountId)).length).toBe(before);
  });

  it('binds revoke_kid into decisionBinding after fresh staff step-up while keeping handle proof intact', async () => {
    const kid = `uts-token-03-${'A'.repeat(43)}`;
    const { accountId, sessionId, handle } = await webSession();
    const {
      rows: [{ auth_time: proofAuthTime }],
    } = await owner.query<{ auth_time: Date }>(
      `UPDATE uts.browser_sessions SET
         handle_auth_time = now() - interval '30 seconds',
         handle_amr = '{oauth,passkey}',
         handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1
       RETURNING handle_auth_time AS auth_time`,
      [sessionId]
    );

    const bound = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      stepUp: true,
      orgId: null,
      revokeKid: kid,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(bound).toMatchObject({
      outcome: 'issued',
      decisionBinding: { action: 'revoke_kid', kid },
      authTime: proofAuthTime,
      amr: ['oauth', 'passkey'],
    });

    const unbound = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      stepUp: true,
      orgId: null,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(unbound).toEqual({ outcome: 'step_up_required' });

    await owner.query(
      `UPDATE uts.browser_sessions SET handle_step_up_purpose = 'staff:sts:secret-crud.manage'
       WHERE id = $1`,
      [sessionId]
    );
    const wrongPurpose = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      stepUp: true,
      orgId: null,
      revokeKid: kid,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(wrongPurpose).toEqual({ outcome: 'step_up_required' });
  });

  it('binds recovery_clear into decisionBinding and refuses unbound mints', async () => {
    const recoveryClear = {
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const { accountId, sessionId, handle } = await webSession();
    const {
      rows: [{ auth_time: proofAuthTime }],
    } = await owner.query<{ auth_time: Date }>(
      `SELECT handle_auth_time AS auth_time FROM uts.browser_sessions WHERE id = $1`,
      [sessionId]
    );

    const bound = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stepUp: false,
      orgId: null,
      recoveryClear,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(bound).toMatchObject({
      outcome: 'issued',
      decisionBinding: {
        action: 'recovery_clear',
        subject: recoveryClear.subject,
        operation_id: recoveryClear.operation_id,
      },
      authTime: proofAuthTime,
      amr: ['oauth'],
    });

    const unbound = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stepUp: false,
      orgId: null,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(unbound).toEqual({ outcome: 'step_up_required' });

    const nonStaff = await sessions.mint({
      ...handleInput(handle),
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stepUp: false,
      orgId: null,
      recoveryClear,
      staff: { accountIds: new Set(['someone-else']) },
    });
    expect(nonStaff).toEqual({ outcome: 'staff_required' });
  });

  it('binds secret_crud_write into decisionBinding after fresh secret-crud step-up while dual-accepting unbound mints', async () => {
    const secretCrudWrite = {
      request_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
      value_sha256: '0123456789abcdef'.repeat(4),
    };
    const { sessionId, handle } = await webSession();
    const {
      rows: [{ auth_time: proofAuthTime }],
    } = await owner.query<{ auth_time: Date }>(
      `UPDATE uts.browser_sessions SET
         handle_auth_time = now() - interval '30 seconds',
         handle_amr = '{oauth,passkey}',
         handle_step_up_purpose = 'staff:sts:secret-crud.manage'
       WHERE id = $1
       RETURNING handle_auth_time AS auth_time`,
      [sessionId]
    );

    const bound = await sessions.mint({
      ...handleInput(handle),
      scope: STS_SECRET_CRUD_SCOPE,
      stepUp: true,
      orgId: null,
      secretCrudWrite,
    });
    expect(bound).toMatchObject({
      outcome: 'issued',
      decisionBinding: {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: secretCrudWrite.request_id,
        value_sha256: secretCrudWrite.value_sha256,
      },
      authTime: proofAuthTime,
      amr: ['oauth', 'passkey'],
    });

    const unbound = await sessions.mint({
      ...handleInput(handle),
      scope: STS_SECRET_CRUD_SCOPE,
      stepUp: true,
      orgId: null,
    });
    expect(unbound).toMatchObject({
      outcome: 'issued',
      authTime: proofAuthTime,
      amr: ['oauth', 'passkey'],
    });
    if (unbound.outcome === 'issued') {
      expect(unbound.decisionBinding).toBeUndefined();
    }

    await owner.query(
      `UPDATE uts.browser_sessions SET handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1`,
      [sessionId]
    );
    const wrongPurpose = await sessions.mint({
      ...handleInput(handle),
      scope: STS_SECRET_CRUD_SCOPE,
      stepUp: true,
      orgId: null,
      secretCrudWrite,
    });
    expect(wrongPurpose).toEqual({ outcome: 'step_up_required' });
  });

  it('binds read_proxy_mint into decisionBinding after fresh read-proxy step-up while dual-accepting unbound mints', async () => {
    const readProxyMint = {
      service: 'r2' as const,
      ttl_days: 7 as const,
      params_hash: 'a'.repeat(64),
    };
    const { accountId, sessionId, handle } = await webSession();
    const {
      rows: [{ auth_time: proofAuthTime }],
    } = await owner.query<{ auth_time: Date }>(
      `UPDATE uts.browser_sessions SET
         handle_auth_time = now() - interval '30 seconds',
         handle_amr = '{oauth,passkey}',
         handle_step_up_purpose = 'staff:internal-read-proxy:staff.manage'
       WHERE id = $1
       RETURNING handle_auth_time AS auth_time`,
      [sessionId]
    );

    const bound = await sessions.mint({
      ...handleInput(handle),
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      stepUp: true,
      orgId: null,
      readProxyMint,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(bound).toMatchObject({
      outcome: 'issued',
      decisionBinding: {
        action: 'read_proxy_mint',
        ...readProxyMint,
      },
      authTime: proofAuthTime,
      amr: ['oauth', 'passkey'],
    });

    const unbound = await sessions.mint({
      ...handleInput(handle),
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      stepUp: true,
      orgId: null,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(unbound).toMatchObject({
      outcome: 'issued',
      authTime: proofAuthTime,
      amr: ['oauth', 'passkey'],
    });
    if (unbound.outcome === 'issued') {
      expect(unbound.decisionBinding).toBeUndefined();
    }

    const nonStaff = await sessions.mint({
      ...handleInput(handle),
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      stepUp: true,
      orgId: null,
      readProxyMint,
      staff: { accountIds: new Set(['someone-else']) },
    });
    expect(nonStaff).toEqual({ outcome: 'staff_required' });

    await owner.query(
      `UPDATE uts.browser_sessions SET handle_step_up_purpose = 'staff:uts:keys.revoke-kid'
       WHERE id = $1`,
      [sessionId]
    );
    const wrongPurpose = await sessions.mint({
      ...handleInput(handle),
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      stepUp: true,
      orgId: null,
      readProxyMint,
      staff: { accountIds: new Set([accountId]) },
    });
    expect(wrongPurpose).toEqual({ outcome: 'step_up_required' });
  });

  it('refuses an idle, expired or blocked session', async () => {
    const idle = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '15 days',
         idle_expires_at = now() - interval '1 day' WHERE id = $1`,
      [idle.sessionId]
    );
    const blocked = await webSession();
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blocked.accountId]
    );
    for (const { handle } of [idle, blocked]) {
      expect(
        (await sessions.read({ handleHash: sha256(handle), assertion: assertion() })).outcome
      ).toBe('invalid_session');
    }
  });
});

describe('browser-session tickets', () => {
  const SCOPE = 'cloud-agent-next:stream';
  const AUDIENCE = 'cloud-agent-stream';
  const RESOURCE = 'stream:session-1';

  const issue = (
    handle: string,
    overrides: { ticket?: string; assertion?: JtiUse; orgId?: string | null } = {}
  ) =>
    sessions.issueTicket({
      ...handleInput(handle),
      ...(overrides.assertion === undefined ? {} : { assertion: overrides.assertion }),
      ticketHash: sha256(overrides.ticket ?? token()),
      purpose: 'stream',
      audience: AUDIENCE,
      resource: RESOURCE,
      scope: SCOPE,
      orgId: overrides.orgId ?? null,
    });

  it('mints from the live session, redeems once with the session id as sid, and stores no grant', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const ticket = token();
    expect(await issue(handle, { ticket })).toMatchObject({ outcome: 'issued' });
    const row = await owner.query(
      'SELECT grant_id, web_session_id, client_id, purpose, audience, resource FROM uts.tickets WHERE ticket_hash = $1',
      [sha256(ticket)]
    );
    expect(row.rows).toEqual([
      {
        grant_id: null,
        web_session_id: sessionId,
        client_id: 'kilo-web',
        purpose: 'stream',
        audience: AUDIENCE,
        resource: RESOURCE,
      },
    ]);
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      grantType: 'browser_session',
      sessionId,
    });

    const sourceSession = await sessionRow(sessionId);
    expect(await tickets.redeem(environment, sha256(ticket), AUDIENCE, 'stream', RESOURCE)).toEqual(
      {
        outcome: 'redeemed',
        accountId,
        purpose: 'stream',
        resource: RESOURCE,
        orgId: null,
        grantId: sessionId,
        clientId: 'kilo-web',
        sourceExpiresAt: Math.floor(sourceSession.idle_expires_at.getTime() / 1000),
      }
    );
    expect(await tickets.redeem(environment, sha256(ticket), AUDIENCE, 'stream', RESOURCE)).toEqual(
      { outcome: 'unknown' }
    );
  });

  it('leaves the ticket usable when a redeemer names another purpose or resource', async () => {
    const { handle } = await webSession();
    const ticket = token();
    await issue(handle, { ticket });
    for (const [purpose, resource] of [
      ['terminal', RESOURCE],
      ['stream', 'stream:another'],
    ] as const) {
      expect(
        await tickets.redeem(environment, sha256(ticket), AUDIENCE, purpose, resource)
      ).toEqual({ outcome: 'unknown' });
    }
    expect(
      await tickets.redeem(environment, sha256(ticket), AUDIENCE, 'stream', RESOURCE)
    ).toMatchObject({ outcome: 'redeemed' });
  });

  it('caps the ticket at the session deadlines and never moves its idle clock', async () => {
    const { sessionId, handle } = await webSession();
    await owner.query(
      `UPDATE uts.browser_sessions SET last_seen_at = now() - interval '6 minutes',
         idle_expires_at = now() + interval '30 seconds' WHERE id = $1`,
      [sessionId]
    );
    const before = await sessionRow(sessionId);
    const ticket = token();
    const issued = await issue(handle, { ticket });
    if (issued.outcome !== 'issued') throw new Error('expected a ticket');
    const ttl = issued.expiresAt.getTime() - Date.now();
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30_000);
    expect(await sessionRow(sessionId)).toEqual(before);
    const stored = await owner.query('SELECT expires_at FROM uts.tickets WHERE ticket_hash = $1', [
      sha256(ticket),
    ]);
    expect(stored.rows[0].expires_at).toEqual(issued.expiresAt);
  });

  it('refuses an ended session, a replaced handle and a replayed assertion', async () => {
    const ended = await webSession();
    const endedTicket = token();
    await issue(ended.handle, { ticket: endedTicket });
    await sessions.end(handleInput(ended.handle));
    expect(
      await tickets.redeem(environment, sha256(endedTicket), AUDIENCE, 'stream', RESOURCE)
    ).toEqual({ outcome: 'unknown' });

    const replayed = await webSession();
    const assertionUse = assertion();
    expect(await issue(replayed.handle, { assertion: assertionUse })).toMatchObject({
      outcome: 'issued',
    });
    expect(await issue(replayed.handle, { assertion: assertionUse })).toEqual({
      outcome: 'assertion_replay',
    });
    expect(await issue(token())).toEqual({ outcome: 'invalid_session' });
  });
});

describe('an organization-bound token from the browser session', () => {
  const ORG_SCOPE = 'git-token-service:bitbucket.repositories.read';
  /** `ai-attribution:identity.read` allows owners and members only (`uts.scope_org_roles`). */
  const ROLE_SCOPE = 'ai-attribution:identity.read';

  async function joinOrg(accountId: string, role: OrgRole, enforcement?: 'required') {
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, role);
    if (enforcement !== undefined) {
      authorityFixture.policy(orgId, enforcement);
    }
    return orgId;
  }

  /** A required-SSO organization and its active connection, with the proof a sign-in records. */
  async function joinSsoOrg(accountId: string, role: OrgRole) {
    const orgId = await joinOrg(accountId, role, 'required');
    const connection = `conn_${randomUUID()}`;
    const organization = `org_${randomUUID()}`;
    const { selectedSsoActivation } = authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: organization,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    return {
      orgId,
      proof: { connection, organization, activation: selectedSsoActivation },
    };
  }

  async function proveSso(
    sessionId: string,
    proof: { connection: string; organization: string; activation: string }
  ) {
    await owner.query(
      `UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}',
         sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
       WHERE id = $1`,
      [sessionId, proof.connection, proof.organization, proof.activation]
    );
  }

  const mint = (handle: string, scope: string, orgId: string | null) =>
    sessions.mint({ ...handleInput(handle), scope, stepUp: false, orgId });

  it('mints for an active member, with the organization and role, and audits the organization', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const orgId = await joinOrg(accountId, 'member');
    expect(await mint(handle, ORG_SCOPE, orgId)).toMatchObject({
      outcome: 'issued',
      sessionId,
      subjectId: accountId,
      orgId,
      orgRole: 'member',
      scopes: [ORG_SCOPE],
    });
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      grantType: 'browser_session',
      org: orgId,
    });
  });

  it('mints and audits an asserted inherited role that Web’s live answer carries', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'owner');
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}' WHERE id = $1",
      [sessionId]
    );
    const inherited = {
      ...handleInput(handle),
      scope: ROLE_SCOPE,
      stepUp: false,
      orgId,
      inheritedMembership: { source: 'inherited', role: 'owner' },
    } as const;
    expect(await sessions.mint(inherited)).toMatchObject({
      outcome: 'issued',
      sessionId,
      subjectId: accountId,
      orgId,
      orgRole: 'owner',
      scopes: [ROLE_SCOPE],
    });
    expect((await auditRows(accountId)).at(-1)?.event.data.attributes).toMatchObject({
      org: orgId,
      membershipSource: 'inherited',
    });
  });

  it('refuses an asserted inherited role when Web answers no membership', async () => {
    const { accountId, handle } = await webSession();
    const orgId = randomUUID();
    authorityFixture.organization(orgId);
    const before = await auditRows(accountId);
    for (const role of ['owner', 'admin'] as const) {
      expect(
        await sessions.mint({
          ...handleInput(handle),
          scope: ROLE_SCOPE,
          stepUp: false,
          orgId,
          inheritedMembership: { source: 'inherited', role },
        })
      ).toEqual({ outcome: 'org_denied' });
    }
    expect(await auditRows(accountId)).toEqual(before);
  });

  it('gates an asserted inherited role on the live role, not the asserted one', async () => {
    const { accountId, handle } = await webSession();
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'admin');
    const before = await auditRows(accountId);
    const scopedMint = (role: 'owner' | 'admin') =>
      sessions.mint({
        ...handleInput(handle),
        scope: ROLE_SCOPE,
        stepUp: false,
        orgId,
        inheritedMembership: { source: 'inherited', role },
      });
    expect(await scopedMint('admin')).toEqual({ outcome: 'org_denied' });
    expect(await scopedMint('owner')).toEqual({ outcome: 'org_denied' });
    expect(await auditRows(accountId)).toEqual(before);
    authorityFixture.role(accountId, orgId, 'owner');
    expect(await scopedMint('admin')).toMatchObject({ outcome: 'issued', orgId, orgRole: 'owner' });
  });

  it.each([
    'cloud-agent-next:allocation-offers.read',
    'cloud-agent-next:org-message-result.read',
    'cloud-agent-next:org-session-history.hydrate',
  ])('issues %s to a target member only', async scope => {
    const { accountId, sessionId, handle } = await webSession();
    const orgId = await joinOrg(accountId, 'member');
    expect(await mint(handle, scope, orgId)).toMatchObject({
      outcome: 'issued',
      sessionId,
      orgId,
      orgRole: 'member',
      scopes: [scope],
    });
    expect((await mint(handle, scope, randomUUID())).outcome).toBe('org_denied');
  });

  it('refuses a non-member, and a member of another account, and writes no audit row', async () => {
    const { accountId, handle } = await webSession();
    const other = await webSession();
    const othersOrg = await joinOrg(other.accountId, 'owner');
    const before = (await auditRows(accountId)).length;
    for (const orgId of [randomUUID(), othersOrg]) {
      expect((await mint(handle, ORG_SCOPE, orgId)).outcome).toBe('org_denied');
    }
    expect((await auditRows(accountId)).length).toBe(before);
  });

  it('keeps an organization’s SSO rule: only a handle whose sign-in proves its connection passes', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const { orgId, proof } = await joinSsoOrg(accountId, 'member');
    expect((await mint(handle, ORG_SCOPE, orgId)).outcome).toBe('org_denied');
    await proveSso(sessionId, proof);
    expect((await mint(handle, ORG_SCOPE, orgId)).outcome).toBe('issued');
  });

  it('returns the SSO organization for the sso_org claim on code exchange and browser mint', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const { orgId, proof } = await joinSsoOrg(accountId, 'member');
    await proveSso(sessionId, proof);
    // The original handle mints before another exchange replaces it.
    const minted = await mint(handle, ORG_SCOPE, orgId);
    if (minted.outcome !== 'issued') throw new Error('expected tokens');
    expect(minted.ssoOrganizationId).toBe(proof.organization);
    // A code carries the browser session's own sign-in time in production
    // (`bff/session-exchange.ts`), which is what the SSO proof lookup compares against.
    const sessionAuth = (
      await owner.query<{ auth_time: Date }>(
        'SELECT auth_time FROM uts.browser_sessions WHERE id = $1',
        [sessionId]
      )
    ).rows[0].auth_time;
    const code = await issueWebCode(accountId, sessionId, { orgId, authTime: sessionAuth });
    const issued = await exchange(code, token());
    if (issued.outcome !== 'issued') throw new Error('expected tokens');
    expect(issued.ssoOrganizationId).toBe(proof.organization);

    // The claim is emitted only while the switch is on.
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(
      accessTokenClaims(claimConfig, 'kilo-web', sessionId, minted, nowSeconds)[0]
    ).not.toHaveProperty('sso_org');
    expect(
      accessTokenClaims(
        { ...claimConfig, emitSsoOrgClaim: true },
        'kilo-web',
        sessionId,
        issued,
        nowSeconds
      )[0]
    ).toMatchObject({ sso_org: proof.organization });
  });

  it('refuses a session that proved SSO for another organization', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const first = await joinSsoOrg(accountId, 'member');
    const second = await joinSsoOrg(accountId, 'member');
    await proveSso(sessionId, first.proof);
    expect((await mint(handle, ORG_SCOPE, first.orgId)).outcome).toBe('issued');
    expect((await mint(handle, ORG_SCOPE, second.orgId)).outcome).toBe('org_denied');
  });

  it('refuses a removed member’s organization mint, code exchange and ticket', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const orgId = await joinOrg(accountId, 'member');
    expect((await mint(handle, ORG_SCOPE, orgId)).outcome).toBe('issued');
    const code = await issueWebCode(accountId, sessionId, { orgId });
    const ticketHash = sha256(token());
    expect(
      await sessions.issueTicket({
        ...handleInput(handle),
        ticketHash,
        purpose: 'stream',
        audience: 'cloud-agent-stream',
        resource: 'stream:org',
        scope: 'cloud-agent-next:stream',
        orgId,
      })
    ).toMatchObject({ outcome: 'issued' });
    authorityFixture.removeMember(accountId, orgId);
    // The membership alone admitted the member before: every organization-bound step now refuses.
    expect((await mint(handle, ORG_SCOPE, orgId)).outcome).toBe('org_denied');
    expect((await exchange(code, token())).outcome).toBe('invalid_grant');
    expect(
      await tickets.redeem(environment, ticketHash, 'cloud-agent-stream', 'stream', 'stream:org')
    ).toEqual({ outcome: 'unknown' });
  });

  it('holds a role-limited scope to its roles, with or without an organization', async () => {
    const { accountId, handle } = await webSession();
    const adminOrg = await joinOrg(accountId, 'admin');
    const memberOrg = await joinOrg(accountId, 'member');
    expect((await mint(handle, ROLE_SCOPE, adminOrg)).outcome).toBe('org_denied');
    expect((await mint(handle, ROLE_SCOPE, null)).outcome).toBe('org_denied');
    expect(await mint(handle, ROLE_SCOPE, memberOrg)).toMatchObject({
      outcome: 'issued',
      orgId: memberOrg,
      orgRole: 'member',
    });
  });

  it('mints the workspace scopes without an organization, and holds a named one to membership', async () => {
    const { accountId, handle } = await webSession();
    const other = await webSession();
    const memberOrg = await joinOrg(accountId, 'member');
    const othersOrg = await joinOrg(other.accountId, 'owner');
    for (const scope of [
      'cloud-agent-next:worktrees.chat.create',
      'cloud-agent-next:workspaces.parent.register',
    ]) {
      expect(await mint(handle, scope, null)).toMatchObject({
        outcome: 'issued',
        orgId: null,
        scopes: [scope],
      });
      expect((await mint(handle, scope, othersOrg)).outcome).toBe('org_denied');
      expect((await mint(handle, scope, randomUUID())).outcome).toBe('org_denied');
      expect(await mint(handle, scope, memberOrg)).toMatchObject({
        outcome: 'issued',
        orgId: memberOrg,
        orgRole: 'member',
      });
    }
  });
});

describe('end, end-all and device revoke', () => {
  it('ends one session with one session feed entry, and repeats authoritatively', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const other = await insertBrowserSession(owner, accountId);
    const ended = await sessions.end(handleInput(handle));
    expect(ended).toMatchObject({
      outcome: 'ended',
      sessionId,
      feedEntries: [
        expect.objectContaining({ kind: 'session', id: sessionId, revokedBefore: null }),
      ],
    });
    const repeat = await sessions.end(handleInput(handle));
    expect(repeat).toMatchObject({
      outcome: 'already_ended',
      feedEntries: [expect.objectContaining({ kind: 'session', id: sessionId })],
    });
    expect(await sessions.end(handleInput(token()))).toEqual({ outcome: 'invalid_session' });
    expect(await sessions.endAll(handleInput(handle))).toEqual({ outcome: 'invalid_session' });
    expect((await sessionRow(other)).status).toBe('active');
    const subject = await owner.query(
      `SELECT count(*)::int AS count FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1`,
      [accountId]
    );
    expect(subject.rows[0].count).toBe(0);
    expect((await auditRows(accountId)).at(-1)).toMatchObject({
      type: 'ai.kilo.uts.session.revoked',
    });
  });

  it('ends every browser session of the subject and keeps its CLI and mobile grants', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const second = await insertBrowserSession(owner, accountId);
    const cli = await firstPartyGrant(accountId, 'desktop');
    const mobile = await firstPartyGrant(accountId, 'mobile');
    const bystander = await webSession();

    const ended = await sessions.endAll(handleInput(handle));
    expect(ended).toMatchObject({ outcome: 'ended', ended: 2 });
    if (ended.outcome !== 'ended') return;
    expect(ended.feedEntries.map(entry => [entry.kind, entry.id]).sort()).toEqual(
      [
        ['session', sessionId],
        ['session', second],
      ].sort()
    );
    for (const id of [sessionId, second]) expect((await sessionRow(id)).status).toBe('revoked');
    expect(await grantStatus(cli.grantId)).toBe('active');
    expect(await grantStatus(mobile.grantId)).toBe('active');
    expect((await sessionRow(bystander.sessionId)).status).toBe('active');
    const subject = await owner.query(
      `SELECT count(*)::int AS count FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1`,
      [accountId]
    );
    expect(subject.rows[0].count).toBe(0);

    // A repeat with the dead handle ends nothing and hands back the batch's entries.
    const repeat = await sessions.endAll(handleInput(handle));
    expect(repeat).toMatchObject({ outcome: 'ended', ended: 0, replayed: true });
    if (repeat.outcome !== 'ended') return;
    expect(repeat.feedEntries.map(entry => entry.id).sort()).toEqual([sessionId, second].sort());
    expect(await sessions.endAll(handleInput(token()))).toEqual({ outcome: 'invalid_session' });
  });

  it.each([
    ['end', 'end-all'],
    ['end-all', 'end'],
    ['end-all', 'end-all'],
  ] as const)(
    'serializes a %s before replaying or refusing a competing %s on the same handle',
    async (first, second) => {
      const { accountId, sessionId, handle } = await webSession();
      const other = await insertBrowserSession(owner, accountId);
      const holder = await db.connect('uts_app_b');
      const tx = createUtsDb(holder);
      await holder.query('BEGIN');
      let drained: Promise<unknown> | undefined;
      try {
        const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        const input = handleInput(handle);
        const ended =
          first === 'end' ? await endWebSession(tx, input) : await endAllWebSessions(tx, input);
        if (ended.outcome !== 'ended') throw new Error('Expected the first sign-out to succeed');
        const nextInput = handleInput(handle);
        const competing = second === 'end' ? sessions.end(nextInput) : sessions.endAll(nextInput);
        drained = Promise.allSettled([competing]);
        await waitForLockWaiters(owner, rows[0].pid, 1);
        await holder.query('COMMIT');

        const result = await competing;
        const replay = await sessions.endAll(handleInput(handle));

        if (first === 'end') {
          expect(result).toEqual({ outcome: 'invalid_session' });
          expect(replay).toEqual({ outcome: 'invalid_session' });
          expect((await sessionRow(other)).status).toBe('active');
        } else {
          const ids = ended.feedEntries.map(entry => entry.id);
          expect(ids.sort()).toEqual([sessionId, other].sort());
          const expected = {
            outcome: 'ended',
            ended: 0,
            replayed: true,
            feedEntries: ended.feedEntries,
          };
          expect(replay).toEqual(expected);
          if (second === 'end-all') expect(result).toEqual(expected);
          else expect(result).toMatchObject({ outcome: 'already_ended' });
        }
      } finally {
        await holder.query('ROLLBACK');
        await drained;
      }
    }
  );

  it.each([null, 'current_session', 'all_browser_sessions'] as const)(
    'classifies a historical sign_out with audit extent %s',
    async extent => {
      const { accountId, sessionId, handle } = await webSession();
      const other = await insertBrowserSession(owner, accountId);
      const otherHandle = token();
      expect(await exchange(await issueWebCode(accountId, other), otherHandle)).toMatchObject({
        outcome: 'issued',
      });
      const wasEndAll = extent === 'all_browser_sessions';
      const ids = wasEndAll ? [sessionId, other] : [sessionId];
      await new IdentityStore(owner).transaction(async tx => {
        await tx.execute(sql`
          UPDATE uts.browser_sessions
          SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
          WHERE id = ANY(${sql.param(ids)}::uuid[])
        `);
        if (extent !== null) {
          await writeSessionAudit(tx, {
            environment,
            type: 'ai.kilo.uts.session.revoked',
            classUid: 3002,
            activity: 2,
            accountId,
            attributes: {
              clientId: 'kilo-web',
              sessionId,
              sessionKind: 'browser',
              reason: 'sign_out',
              extent,
              ended: ids.length,
            },
          });
        }
      });

      const replay = await sessions.endAll(handleInput(handle));
      if (wasEndAll) {
        expect(replay).toMatchObject({ outcome: 'ended', ended: 0, replayed: true });
        if (replay.outcome !== 'ended') throw new Error('Expected the historical end-all batch');
        expect(replay.feedEntries.map(entry => entry.id).sort()).toEqual(ids.sort());
        expect(await sessions.endAll(handleInput(otherHandle))).toEqual(replay);
      } else {
        expect(replay).toEqual({ outcome: 'invalid_session' });
        expect((await sessionRow(other)).status).toBe('active');
      }
    }
  );

  it('refuses a prepared hold and an expired handle instead of claiming to end other sessions', async () => {
    const { accountId, sessionId, handle } = await webSession();
    const other = await insertBrowserSession(owner, accountId);
    const held = await prepareCredentialRemoval(accountId);
    const input = handleInput(handle);

    expect(await sessions.endAll(input)).toEqual({
      outcome: 'temporarily_unavailable',
    });
    expect((await sessionRow(other)).status).toBe('active');

    await abortCredentialRemoval(accountId, held);
    await owner.query(
      `UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1`,
      [sessionId]
    );
    expect(await sessions.endAll(input)).toEqual({ outcome: 'invalid_session' });
    expect((await sessionRow(other)).status).toBe('active');
  });

  it('revokes one device grant by grant id or device session id, and nothing of another subject', async () => {
    const { accountId, handle, sessionId } = await webSession();
    const first = await firstPartyGrant(accountId, 'desktop');
    const second = await firstPartyGrant(accountId, 'mobile');
    const foreign = await firstPartyGrant(await insertAccount(owner), 'desktop');

    const byGrant = await sessions.revokeDevice({ ...handleInput(handle), sid: first.grantId });
    expect(byGrant).toMatchObject({
      outcome: 'ended',
      feedEntries: [expect.objectContaining({ kind: 'grant', id: first.grantId })],
    });
    // One device only: the other grant of the account still refreshes.
    expect(await grantStatus(second.grantId)).toBe('active');
    const bySession = await sessions.revokeDevice({
      ...handleInput(handle),
      sid: second.deviceSessionId,
    });
    expect(bySession).toMatchObject({
      outcome: 'ended',
      feedEntries: [expect.objectContaining({ kind: 'grant', id: second.grantId })],
    });
    expect(await sessions.revokeDevice({ ...handleInput(handle), sid: foreign.grantId })).toEqual({
      outcome: 'ended',
      feedEntries: [],
    });
    expect(await grantStatus(first.grantId)).toBe('revoked');
    expect(await grantStatus(second.grantId)).toBe('revoked');
    expect(await grantStatus(foreign.grantId)).toBe('active');
    expect((await sessionRow(sessionId)).status).toBe('active');
    // A repeat answers the same and hands back the entry for a publish retry.
    expect(
      await sessions.revokeDevice({ ...handleInput(handle), sid: first.grantId })
    ).toMatchObject({
      outcome: 'ended',
      feedEntries: [expect.objectContaining({ id: first.grantId })],
    });
  });

  it('revokes a device by its app grant id with its live widget grant, and answers both feed entries', async () => {
    const { accountId, handle } = await webSession();
    const app = await firstPartyGrant(accountId, 'mobile');
    const widget = await owner.query<{ id: string }>(
      `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at, parent_grant_id,
         audit_environment)
       VALUES ($1, $2, 'kilo-mobile', 'mobile', $3, $4, '{kilo-api:home-widget.use}',
         now() + interval '1 day', now() + interval '1 day', $5, 'development') RETURNING id`,
      [accountId, app.deviceSessionId, randomBytes(32), randomBytes(32), app.grantId]
    );
    const widgetId = widget.rows[0].id;

    const revoked = await sessions.revokeDevice({ ...handleInput(handle), sid: app.grantId });
    if (revoked.outcome !== 'ended') throw new Error(`answered ${revoked.outcome}`);
    expect(revoked.feedEntries.map(entry => entry.id).sort()).toEqual(
      [app.grantId, widgetId].sort()
    );
    expect(await grantStatus(widgetId)).toBe('revoked');
    // A repeat publishes both entries again.
    const repeat = await sessions.revokeDevice({ ...handleInput(handle), sid: app.grantId });
    if (repeat.outcome !== 'ended') throw new Error(`answered ${repeat.outcome}`);
    expect(repeat.feedEntries.map(entry => entry.id).sort()).toEqual(
      [app.grantId, widgetId].sort()
    );
  });

  it('lists only active root device grants of the caller, and omits revoked, expired, child and foreign grants', async () => {
    const { accountId, handle } = await webSession();
    const cli = await firstPartyGrant(accountId, 'desktop');
    const mobile = await firstPartyGrant(accountId, 'mobile');
    const revokedGrant = await firstPartyGrant(accountId, 'desktop');
    const expiredGrant = await firstPartyGrant(accountId, 'desktop');
    const foreign = await firstPartyGrant(await insertAccount(owner), 'desktop');
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [revokedGrant.grantId]
    );
    await owner.query(
      `UPDATE uts.refresh_grants SET idle_expires_at = now() - interval '1 second' WHERE id = $1`,
      [expiredGrant.grantId]
    );
    await owner.query(
      `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at, parent_grant_id,
         audit_environment)
       VALUES ($1, $2, 'kilo-mobile', 'mobile', $3, $4, '{kilo-api:home-widget.use}',
         now() + interval '1 day', now() + interval '1 day', $5, 'development')`,
      [accountId, mobile.deviceSessionId, randomBytes(32), randomBytes(32), mobile.grantId]
    );

    const firstInput = handleInput(handle);
    const listed = await sessions.listDevices(firstInput);
    if (listed.outcome !== 'listed') throw new Error(`answered ${listed.outcome}`);
    expect(listed.devices.map(d => d.sid).sort()).toEqual([cli.grantId, mobile.grantId].sort());
    for (const device of listed.devices) {
      expect(device.device_label.length).toBeGreaterThan(0);
      expect(device.platform.length).toBeGreaterThan(0);
      expect(device.org).toBeNull();
      expect(device.expires_at).toBeGreaterThan(device.last_used_at);
    }
    // signed_in_at reflects device_sessions.created_at rather than an older inherited auth_time.
    await owner.query(
      `UPDATE uts.device_sessions SET auth_time = created_at - interval '5 days' WHERE id = $1`,
      [cli.deviceSessionId]
    );
    const dated = await sessions.listDevices(handleInput(handle));
    if (dated.outcome !== 'listed') throw new Error(`answered ${dated.outcome}`);
    const cliRow = dated.devices.find(d => d.sid === cli.grantId);
    const {
      rows: [dsTimes],
    } = await owner.query<{ created_sec: number; auth_sec: number }>(
      `SELECT floor(extract(epoch from created_at))::int AS created_sec,
              floor(extract(epoch from auth_time))::int AS auth_sec
       FROM uts.device_sessions WHERE id = $1`,
      [cli.deviceSessionId]
    );
    expect(cliRow?.signed_in_at).toBe(dsTimes.created_sec);
    expect(cliRow?.signed_in_at).not.toBe(dsTimes.auth_sec);

    // A revoked device session whose root grant row is still marked active is omitted as dead.
    const deadDeviceSession = await firstPartyGrant(accountId, 'desktop');
    await owner.query(
      `UPDATE uts.device_sessions
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [deadDeviceSession.deviceSessionId]
    );
    const withoutDeadDevice = await sessions.listDevices(handleInput(handle));
    if (withoutDeadDevice.outcome !== 'listed')
      throw new Error(`answered ${withoutDeadDevice.outcome}`);
    expect(withoutDeadDevice.devices.map(d => d.sid).sort()).toEqual(
      [cli.grantId, mobile.grantId].sort()
    );

    // Replayed assertion jti is refused.
    expect(await sessions.listDevices(firstInput)).toEqual({ outcome: 'assertion_replay' });

    // A prepared authority hold masks the active account as retryable temporarily_unavailable for both list and revoke.
    const held = await prepareCredentialRemoval(accountId);
    const heldList = handleInput(handle);
    expect(await sessions.listDevices(heldList)).toEqual({ outcome: 'temporarily_unavailable' });
    expect(await sessions.revokeDevice({ ...handleInput(handle), sid: cli.grantId })).toEqual({
      outcome: 'temporarily_unavailable',
    });
    await abortCredentialRemoval(accountId, held);
    expect(await sessions.listDevices(heldList)).toMatchObject({ outcome: 'listed' });
    expect(await sessions.listDevices(heldList)).toEqual({ outcome: 'assertion_replay' });

    // A subject revocation feed row rejects an active browser session handle.
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '20 minutes')`,
      [accountId]
    );
    expect(await sessions.listDevices(handleInput(handle))).toEqual({ outcome: 'invalid_session' });
    await owner.query(`DELETE FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1`, [
      accountId,
    ]);

    // Revoking a listed grant omits it from the next list without affecting siblings or foreign grants.
    expect(await sessions.revokeDevice({ ...handleInput(handle), sid: cli.grantId })).toMatchObject(
      { outcome: 'ended' }
    );
    const afterRevoke = await sessions.listDevices(handleInput(handle));
    if (afterRevoke.outcome !== 'listed') throw new Error(`answered ${afterRevoke.outcome}`);
    expect(afterRevoke.devices.map(d => d.sid)).toEqual([mobile.grantId]);
    expect(await grantStatus(foreign.grantId)).toBe('active');

    // An ended browser session refuses to list devices.
    await sessions.end(handleInput(handle));
    expect(await sessions.listDevices(handleInput(handle))).toEqual({ outcome: 'invalid_session' });

    // The durable accounts.revoked_before cutoff rejects an active row even with no feed row present.
    const fenced = await webSession();
    await owner.query(`UPDATE uts.accounts SET revoked_before = now() WHERE id = $1`, [
      fenced.accountId,
    ]);
    expect(await sessions.listDevices(handleInput(fenced.handle))).toEqual({
      outcome: 'invalid_session',
    });
  });

  it('keeps an ended session ended and its handle fixed', async () => {
    const { sessionId, handle } = await webSession();
    await sessions.end(handleInput(handle));
    expect(
      await sqlStateOf(() =>
        owner.query(
          `UPDATE uts.browser_sessions SET status = 'active', revoked_at = NULL, revoke_reason = NULL
           WHERE id = $1`,
          [sessionId]
        )
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        owner.query('UPDATE uts.browser_sessions SET handle_hash = $2 WHERE id = $1', [
          sessionId,
          randomBytes(32),
        ])
      )
    ).toBe('23514');
  });
});

describe('a handle replaced by a step-up', () => {
  it('cannot end the session, and the first code cannot bring it back, while the new handle lives', async () => {
    const { accountId, sessionId, handle, code } = await webSession();
    const newHandle = token();
    expect((await exchange(await issueWebCode(accountId, sessionId), newHandle)).outcome).toBe(
      'issued'
    );
    // A sign-out with the stale handle is not told the live session ended.
    expect(await sessions.end(handleInput(handle))).toEqual({ outcome: 'invalid_session' });
    // The first code with its own verifier no longer matches the session's handle.
    expect((await exchange(code, handle)).outcome).toBe('invalid_grant');
    expect((await sessionRow(sessionId)).status).toBe('active');
    expect(
      (await sessions.read({ handleHash: sha256(newHandle), assertion: assertion() })).outcome
    ).toBe('active');
  });
});

describe('dead original WorkOS connection on destructive BFF operations', () => {
  it('refuses endAll and revokeDevice while leaving sibling sessions and device grants untouched, yet keeps single-session end working', async () => {
    const { accountId, sessionId: ssoSessionId, handle: ssoHandle } = await webSession();
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    authorityFixture.policy(orgId, 'optional');
    const { selectedSsoActivation } = authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.member(accountId, orgId, 'member');
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
           selected_sso_activation = $4
       WHERE id = $1`,
      [ssoSessionId, connection, workosOrg, selectedSsoActivation]
    );
    expect((await sessions.listDevices(handleInput(ssoHandle))).outcome).toBe('listed');

    const siblingSessionId = await insertBrowserSession(owner, accountId);
    const siblingHandle = token();
    expect(
      (await exchange(await issueWebCode(accountId, siblingSessionId), siblingHandle)).outcome
    ).toBe('issued');

    const deviceSession = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
         VALUES ($1, 'desktop', 'CLI', 'darwin', now(), '{passkey}') RETURNING id`,
        [accountId]
      )
    ).rows[0].id;
    const grantId = randomUUID();
    await owner.query(
      `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, '{uts:pats.manage}',
         now() + interval '1 day', now() + interval '7 days')`,
      [grantId, accountId, deviceSession, randomBytes(32), randomBytes(32)]
    );

    authorityFixture.connectionStatus(connection, 'inactive');

    expect(await sessions.endAll(handleInput(ssoHandle))).toEqual({ outcome: 'invalid_session' });
    expect(await sessions.revokeDevice({ ...handleInput(ssoHandle), sid: grantId })).toEqual({
      outcome: 'invalid_session',
    });
    expect(
      (
        await owner.query<{ status: string }>(
          'SELECT status::text FROM uts.browser_sessions WHERE id = $1',
          [siblingSessionId]
        )
      ).rows
    ).toEqual([{ status: 'active' }]);
    expect(
      (
        await owner.query<{ status: string }>(
          'SELECT status::text FROM uts.refresh_grants WHERE id = $1',
          [grantId]
        )
      ).rows
    ).toEqual([{ status: 'active' }]);

    // Single-session sign-out stays unconditional so the user can always sign out the dead browser.
    expect((await sessions.end(handleInput(ssoHandle))).outcome).toBe('ended');
  });
});
