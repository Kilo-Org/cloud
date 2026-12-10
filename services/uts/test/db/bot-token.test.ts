import { randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  gatewayCiBotAccountId,
  KILO_API_AUDIENCE,
  KILO_API_BENCHMARK_CATALOG_SCOPE,
  KILO_API_WATCH_CATALOG_SCOPE,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE,
  UTS_BOT_TOKEN_PATH,
  UTS_ENDPOINTS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { ensureInternalBotAccount } from '../../src/bot-token/ci-account';
import {
  type BotTokenInput,
  type BotTokenStore,
  identityStoreBotTokens,
} from '../../src/bot-token/store';
import { IdentityStore } from '../../src/db/client';
import type { Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase } from './harness';
import { AuthorityFixture, type OrgRole } from './sso-stub';

/**
 * The bot-token mint's statement (migration 0026, `uts.mint_bot_token`) through the Worker's own
 * store (`src/bot-token/store.ts`), run as the app login: the issued and denied audit rows, the
 * workload and payer rule, and the access block that stops a bot account's tokens.
 */

const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let store: BotTokenStore;
let subjects: SubjectStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  const app = new IdentityStore(await db.connect('uts_app_a'));
  store = identityStoreBotTokens(app, authorityFixture.orgs);
  subjects = identityStoreSubjects(app);
});
afterAll(() => db.drop());

const ORG = randomUUID();
const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

/** Create the identity separately from its live Web membership. */
async function insertBot(accountId?: string): Promise<string> {
  const id = accountId ?? `bot-internal-test-${randomBytes(6).toString('hex')}`;
  await owner.query('INSERT INTO uts.accounts (id, primary_email) VALUES ($1, $2)', [
    id,
    `${randomBytes(4).toString('hex')}-internal-bot@example.com`,
  ]);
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

function httpMint(
  { accountId, orgId, workload, scope, lifetimeSeconds }: BotTokenInput,
  ports: AuthorityPorts
) {
  const env = {
    UTS_ENVIRONMENT: 'development',
    DO_JURISDICTION: 'none',
    WEBAUTHN_RP_ID: 'localhost',
    WEBAUTHN_ORIGINS: 'http://localhost:8800',
    IDENTITY_STORE: { connectionString: db.url('uts_app_a') },
    BOT_TOKEN_POLICIES: JSON.stringify([
      { workload, account: accountId, org: orgId, scopes: [scope], lifetimeSeconds },
    ]),
  } as Env;
  return async () => {
    const pending: Promise<unknown>[] = [];
    try {
      return await handleRequest(
        new Request(`${UTS_ENDPOINTS.development.issuer}${UTS_BOT_TOKEN_PATH}`, {
          method: 'POST',
          body: JSON.stringify({ account: accountId, audience: KILO_GATEWAY_AUDIENCE, scope }),
        }),
        env,
        { waitUntil: (work: Promise<unknown>) => void pending.push(work) } as ExecutionContext,
        {
          authorizationHandoff: null,
          signer: async () => ({ status: 'signed', tokens: ['test-bot-token'] }),
          scopes: utsScopeEntry,
          recordingMailer: null,
          serviceTokens: async () => ({ status: 'missing' }),
          botTokenCallers: async () => ({ status: 'verified', workload }),
          metadataFetcher: async () => {
            throw new Error('unexpected metadata fetch');
          },
          stsCallers: null,
          orgsDirectory: ports.orgs,
          ssoAuthority: ports.sso,
        }
      );
    } finally {
      await Promise.all(pending);
    }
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
    expect(await ensure()).toMatchObject({ outcome: 'ensured', membershipCreated: false });
    expect((await store.mint(ciInput)).outcome).toBe('issued');
    const issued = (await auditRows(id)).filter(row => row.type === 'ai.kilo.uts.bot_token.issued');
    expect(issued.map(row => row.event.data.attributes.orgRole)).toEqual(['member', 'member']);
    expect(
      await store.mint({ ...ciInput, scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest })
    ).toEqual({ outcome: 'membership_denied' });
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1",
      [id]
    );
    expect(await ensure()).toBeNull();
    expect((await store.mint(ciInput)).outcome).toBe('account_inactive');
  });

  it('audits the live role and token ID for an admitted bot', async () => {
    const accountId = await insertBot();
    authorityFixture.member(accountId, ORG, 'owner');
    const result = await store.mint(input(accountId));
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.bot_token.issued']);
    expect(rows[0].event.source).toBe('kilo:uts:development');
    expect(rows[0].event.data).toEqual({
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      actor: { kind: 'workload', id: 'bouncer-watch' },
      attributes: {
        grantType: 'bot_token',
        org: ORG,
        orgRole: 'owner',
        scopes: ['kilo-gateway:inference'],
        audiences: ['kilo-gateway'],
        tokenRefs: [result.tokenId],
        tokenLifetimeSeconds: ['3600'],
      },
    });
  });

  it.each([
    ['auto-routing-benchmark', KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_BENCHMARK_CATALOG_SCOPE],
    ['auto-routing-benchmark', KILO_API_AUDIENCE, KILO_API_BENCHMARK_CATALOG_SCOPE],
    ['bouncer-watch', KILO_API_AUDIENCE, KILO_API_WATCH_CATALOG_SCOPE],
  ])('mints the %s catalog scope for a live member', async (workload, audience, scope) => {
    const accountId = await insertBot();
    authorityFixture.member(accountId, ORG);
    const result = await store.mint(input(accountId, { workload, scope, lifetimeSeconds: 600 }));
    expect(result.outcome).toBe('issued');
    const [row] = await auditRows(accountId);
    expect(row.event.data.attributes).toMatchObject({
      orgRole: 'member',
      scopes: [scope],
      audiences: [audience],
    });
  });

  it('issues for a per-organization product bot account as the webhook ingest creates it', async () => {
    const orgId = randomUUID();
    const accountId = await insertBot(`bot-webhook-${orgId}`);
    authorityFixture.member(accountId, orgId);
    const result = await store.mint(input(accountId, { orgId }));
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

  it('refuses the next HTTP mint after membership ends on a warm Worker', async () => {
    const accountId = await insertBot();
    authorityFixture.member(accountId, ORG);
    const mint = httpMint(input(accountId), authorityFixture.ports);
    expect((await mint()).status).toBe(200);
    authorityFixture.removeMember(accountId, ORG);
    const response = await mint();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error_description: 'membership_denied' });
  });

  it('mints for an SSO-enforcing org when WorkOS resolution is unavailable', async () => {
    const accountId = await insertBot();
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId).policy(orgId, 'required');
    let directoryAvailable = true;
    const mint = httpMint(input(accountId, { orgId }), {
      orgs: async query =>
        directoryAvailable ? await authorityFixture.orgs(query) : { outcome: 'retry' },
      sso: async () => ({ outcome: 'retry' }),
    });
    expect((await mint()).status).toBe(200);
    directoryAvailable = false;
    const response = await mint();
    expect(response.status).toBe(503);
    expect(response.headers.has('Retry-After')).toBe(true);
  });

  it('checks the live membership and scope after each change in Web', async () => {
    const accountId = await insertBot();
    const standard = input(accountId);
    const restricted = input(accountId, { scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest });
    expect(await store.mint(standard)).toEqual({ outcome: 'membership_denied' });
    authorityFixture.member(accountId, ORG, 'owner');
    expect(await store.mint(restricted)).toMatchObject({ outcome: 'issued' });
    authorityFixture.role(accountId, ORG, 'member');
    expect(await store.mint(restricted)).toEqual({ outcome: 'membership_denied' });
    for (const role of ['admin', 'billing_manager'] satisfies OrgRole[]) {
      authorityFixture.role(accountId, ORG, role);
      expect(await store.mint(standard)).toEqual({ outcome: 'membership_denied' });
    }
    authorityFixture.removeMember(accountId, ORG);
    expect(await store.mint(standard)).toEqual({ outcome: 'membership_denied' });
    const audits = await auditRows(accountId);
    expect(audits.map(row => [row.event.data.outcome, row.event.data.attributes.orgRole])).toEqual([
      ['denied', undefined],
      ['success', 'owner'],
      ['denied', 'member'],
      ['denied', 'admin'],
      ['denied', 'billing_manager'],
      ['denied', undefined],
    ]);
  });

  it('blocking the bot account puts it on the feed past its longest token, and refuses new mints', async () => {
    const accountId = await insertBot();
    authorityFixture.member(accountId, ORG);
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
