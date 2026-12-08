import { randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  gatewayCiBotAccountId,
  KILO_API_AUDIENCE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
} from '@kilocode/uts-contracts';
import { ensureInternalBotAccount } from '../../src/bot-token/ci-account';
import {
  type BotTokenInput,
  type BotTokenStore,
  identityStoreBotTokens,
} from '../../src/bot-token/store';
import { IdentityStore } from '../../src/db/client';
import { type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase } from './harness';

/**
 * The bot-token mint's statement (migration 0026, `uts.mint_bot_token`) through the Worker's own
 * store (`src/bot-token/store.ts`), run as the app login: the issued and denied audit rows, the
 * membership rule, and the access block that stops a bot account's tokens.
 */

let db: TestDatabase;
let owner: pg.Client;
let store: BotTokenStore;
let subjects: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  const app = new IdentityStore(await db.connect('uts_app_a'));
  store = identityStoreBotTokens(app);
  subjects = identityStoreSubjects(app);
});
afterAll(() => db.drop());

const ORG = randomUUID();
const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

/** A bot account, an active member of `ORG` in `role` unless `role` is null. */
async function insertBot(role: string | null = 'member', accountId?: string): Promise<string> {
  const id = accountId ?? `bot-internal-test-${randomBytes(6).toString('hex')}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    id,
    `${randomBytes(4).toString('hex')}-internal-bot@example.com`,
  ]);
  if (role !== null) {
    await owner.query(
      'INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, $3, 1)',
      [ORG, id, role]
    );
  }
  return id;
}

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

function input(accountId: string, overrides: Partial<BotTokenInput> = {}): BotTokenInput {
  return {
    environment: 'development',
    workload: 'bouncer-watch',
    accountId,
    orgId: ORG,
    scope: 'kilo-gateway:inference',
    lifetimeSeconds: 3600,
    ...overrides,
  };
}

describe('uts.mint_bot_token', () => {
  it('ensures the CI bot account without a membership, and refuses another workload or payer', async () => {
    const org = KILO_CI_BOT_PAYER_ORGANIZATION_ID;
    const id = gatewayCiBotAccountId('ci-kilocode-docs-sync');
    if (id === undefined) throw new Error('registered CI bot');
    const ensure = () =>
      ensureInternalBotAccount(
        db.url('uts_app_a'),
        { waitUntil: () => undefined },
        'development',
        'ci-kilocode-docs-sync'
      );
    expect(await ensure()).toMatchObject({ outcome: 'ensured', membershipCreated: false });
    expect(await ensure()).toMatchObject({ outcome: 'ensured', membershipCreated: false });
    const ciInput = input(id, {
      orgId: org,
      workload: 'ci-kilocode-docs-sync',
      lifetimeSeconds: 600,
    });
    expect((await store.mint(ciInput)).outcome).toBe('issued');
    // Another CI workload may not mint as this job's bot, and no other organization may pay.
    expect((await store.mint({ ...ciInput, workload: 'ci-kilo-bench-eval' })).outcome).toBe(
      'membership_denied'
    );
    expect((await store.mint({ ...ciInput, orgId: randomUUID() })).outcome).toBe(
      'membership_denied'
    );
    // UTS reads no membership for a bot token: the workload and the payer organization are its
    // whole authority, so the mint and the ensure do not change with a mirrored role.
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'owner', 1)`,
      [org, id]
    );
    expect(await ensure()).toMatchObject({ outcome: 'ensured', membershipCreated: false });
    expect((await store.mint(ciInput)).outcome).toBe('issued');
    await owner.query('DELETE FROM uts.org_memberships WHERE account_id = $1', [id]);
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
      [id]
    );
    expect(await ensure()).toBeNull();
    expect((await store.mint(ciInput)).outcome).toBe('account_inactive');
  });

  it('issues for an active owner or member and writes bot_token.issued with the workload as actor', async () => {
    for (const role of ['member', 'owner']) {
      const accountId = await insertBot(role);
      const result = await store.mint(input(accountId));
      if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
      const rows = await auditRows(accountId);
      expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.bot_token.issued']);
      const [row] = rows;
      expect(row.event.source).toBe('kilo:uts:development');
      expect(row.event.data).toEqual({
        classUid: 6003,
        activityId: 1,
        outcome: 'success',
        actor: { kind: 'workload', id: 'bouncer-watch' },
        attributes: {
          grantType: 'bot_token',
          org: ORG,
          scopes: ['kilo-gateway:inference'],
          audiences: ['kilo-gateway'],
          tokenRefs: [result.tokenId],
          tokenLifetimeSeconds: ['3600'],
        },
      });
      // UTS holds no role for the account: the audit event carries no `orgRole` at all.
      expect(row.event.data.attributes).not.toHaveProperty('orgRole');
    }
  });

  it.each([
    ['auto-routing-benchmark', KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
    ['auto-routing-benchmark', KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE],
    ['bouncer-watch', KILO_API_AUDIENCE, KILO_API_WATCH_CATALOG_SCOPE],
  ])(
    'mints the %s catalog scope for any active account, with no mirrored role',
    async (workload, audience, scope) => {
      for (const role of ['owner', 'member', 'admin', 'billing_manager']) {
        const accountId = await insertBot(role);
        const result = await store.mint(
          input(accountId, { workload, scope, lifetimeSeconds: 600 })
        );
        expect(result.outcome).toBe('issued');
        const [row] = await auditRows(accountId);
        expect(row.event.data.attributes).toMatchObject({
          scopes: [scope],
          audiences: [audience],
        });
        expect(row.event.data.attributes).not.toHaveProperty('orgRole');
      }
    }
  );

  it('issues for a per-organization product bot account as the webhook ingest creates it', async () => {
    const accountId = await insertBot('member', `bot-webhook-${randomUUID()}`);
    const result = await store.mint(input(accountId));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.bot_token.issued']);
  });

  it('refuses a blocked or missing account and writes bot_token.denied', async () => {
    const blocked = await insertBot();
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blocked]
    );
    const missing = `bot-internal-missing-${randomBytes(4).toString('hex')}`;
    for (const accountId of [blocked, missing]) {
      expect(await store.mint(input(accountId))).toEqual({ outcome: 'account_inactive' });
      const rows = await auditRows(accountId);
      expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.bot_token.denied']);
      expect(rows[0].event.data).toMatchObject({
        outcome: 'denied',
        outcomeDetail: 'account_inactive',
        actor: { kind: 'workload', id: 'bouncer-watch' },
      });
      expect(rows[0].event.data.attributes).not.toHaveProperty('tokenRefs');
    }
  });

  it('mints for every active account its workload names, with no membership read', async () => {
    const outsider = await insertBot(null);
    const removed = await insertBot('member');
    await owner.query(
      `UPDATE uts.org_memberships SET status = 'removed', removed_at = now() WHERE account_id = $1`,
      [removed]
    );
    const admin = await insertBot('admin');
    const billing = await insertBot('billing_manager');
    for (const accountId of [outsider, removed, admin, billing]) {
      expect((await store.mint(input(accountId))).outcome).toBe('issued');
      const rows = await auditRows(accountId);
      expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.bot_token.issued']);
    }
    // Only the CI payer's own job may mint as a CI account, and only for the payer organization.
    const ci = gatewayCiBotAccountId('ci-kilo-bench-eval');
    if (ci === undefined) throw new Error('registered CI bot');
    await owner.query(
      'INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [ci, `${randomBytes(4).toString('hex')}-internal-bot@example.com`]
    );
    const ciInput = input(ci, { orgId: KILO_CI_BOT_PAYER_ORGANIZATION_ID, lifetimeSeconds: 600 });
    expect((await store.mint({ ...ciInput, workload: 'ci-handbook-weekly-digest' })).outcome).toBe(
      'membership_denied'
    );
    expect((await store.mint({ ...ciInput, orgId: randomUUID() })).outcome).toBe(
      'membership_denied'
    );
  });

  it('blocking the bot account puts it on the feed past its longest token, and refuses new mints', async () => {
    const accountId = await insertBot();
    // The token's iat: the Worker stamps it just before the statement runs.
    const issuedAtSeconds = Math.floor(Date.now() / 1000);
    const issued = await store.mint(input(accountId));
    if (issued.outcome !== 'issued') throw new Error(`expected issued, got ${issued.outcome}`);
    const blocked = await subjects.applyOperation({
      environment: 'development',
      workload: 'web',
      operation: 'revoke',
      operationId: randomUUID(),
      subject: accountId,
      reason: 'access_block',
      actor: 'admin:staff-1',
      sourceVersion: 1,
    });
    if (blocked.outcome !== 'applied') throw new Error(`block answered ${blocked.outcome}`);
    const subject = blocked.feedEntries.find(entry => entry.kind === 'subject');
    if (subject?.kind !== 'subject') throw new Error('expected a subject entry');
    expect(Math.floor(subject.revokedBefore / 1000)).toBeGreaterThanOrEqual(issuedAtSeconds);
    expect(subject.expiresAt - subject.revokedAt).toBeGreaterThan(3600 * 1000);
    expect(blocked.feedEntries.map(entry => [entry.kind, entry.id])).toContainEqual([
      'blocked_account',
      accountId,
    ]);
    expect(await store.mint(input(accountId))).toEqual({ outcome: 'account_inactive' });
  });
});
