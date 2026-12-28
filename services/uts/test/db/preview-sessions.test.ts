import { randomUUID } from 'node:crypto';
import {
  PreviewSessionBindingSchema,
  previewTicketResource,
  UTS_PREVIEW_TICKET_AUDIENCE,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { issueWebSessionTicket } from '../../src/bff/session-tickets';
import { IdentityStore } from '../../src/db/client';
import {
  inspectPreviewEntry,
  issuePreviewSession,
  verifyPreviewSession,
} from '../../src/local-credentials/preview-session-store';
import { redeemTicket } from '../../src/tickets/redeem';
import { insertAccount, randomHash, TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(async () => db?.drop());

async function entry() {
  const userId = await insertAccount(owner);
  const handle = randomHash();
  const {
    rows: [browser],
  } = await owner.query<{ id: string; parent_issued_at: number }>(
    `
    INSERT INTO uts.browser_sessions
      (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
       expires_at, idle_expires_at)
    VALUES ($1, now(), '{passkey}', $2, now(), now(), '{passkey}', now() + interval '20 minutes',
      now() + interval '20 minutes')
    RETURNING id, floor(extract(epoch FROM handle_issued_at))::double precision AS parent_issued_at
  `,
    [userId, handle]
  );
  const ticket = randomHash();
  const binding = {
    targetId: `workspace_${randomUUID()}`,
    port: 3000,
    host: 'app.preview.example:8443',
    provider: 'vercel',
    logicalSandboxId: randomUUID(),
    allocationRef: randomUUID(),
  };
  const resource = previewTicketResource(binding);
  const issued = await new IdentityStore(app).transaction(tx =>
    issueWebSessionTicket(
      tx,
      {
        environment: 'development',
        handleHash: handle,
        assertion: {
          jkt: randomHash(),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
        ticketHash: ticket,
        purpose: 'preview',
        audience: UTS_PREVIEW_TICKET_AUDIENCE,
        resource,
        scope: 'cloud-agent-next:sessions.preview',
        orgId: null,
      },
      null
    )
  );
  expect(issued.outcome).toBe('issued');
  return {
    userId,
    browserId: browser.id,
    parentIssuedAt: browser.parent_issued_at,
    binding,
    ticket,
    resource,
  };
}

it('returns the earlier browser deadline rather than the one-use ticket expiry', async () => {
  const { browserId, ticket, resource } = await entry();
  const idleExpiry = Math.floor(Date.now() / 1000) + 300;
  await owner.query(
    'UPDATE uts.browser_sessions SET idle_expires_at = to_timestamp($2) WHERE id = $1',
    [browserId, idleExpiry]
  );
  const store = new IdentityStore(app);
  await expect(
    store.transaction(tx =>
      redeemTicket(
        tx,
        'development',
        ticket,
        UTS_PREVIEW_TICKET_AUDIENCE,
        'preview',
        resource,
        null
      )
    )
  ).resolves.toMatchObject({ outcome: 'redeemed', sourceExpiresAt: idleExpiry });
});

it('inspects without consuming and issues only once', async () => {
  const { userId, browserId, parentIssuedAt, ticket, resource, binding } = await entry();
  const cookieHash = randomHash();
  const store = new IdentityStore(app);
  const inspect = () => store.drizzle(db => inspectPreviewEntry(db, ticket, resource, null));
  const mint = (hash: Buffer, input: typeof binding) =>
    store.transaction(tx =>
      issuePreviewSession(
        tx,
        'development',
        ticket,
        hash,
        PreviewSessionBindingSchema.parse(input),
        null
      )
    );
  const read = (host: string) =>
    store.drizzle(db =>
      verifyPreviewSession(db, cookieHash, host, null, { accountId: userId, orgId: null })
    );
  expect(await inspect()).toEqual({ userId });
  expect(await mint(cookieHash, { ...binding, port: 30001 })).toBeNull();
  expect(await inspect()).toEqual({ userId });
  const deadline = await mint(cookieHash, binding);
  expect(deadline).toBeGreaterThan(Math.floor(Date.now() / 1000));
  expect(deadline).toBeLessThan(Math.floor(Date.now() / 1000) + 3600);
  expect(await mint(randomHash(), binding)).toBeNull();
  expect(await inspect()).toBeNull();
  expect(await read(binding.host)).toEqual({
    ...binding,
    userId,
    expiresAt: deadline,
    parentSid: browserId,
    parentIssuedAt,
  });
  expect(await read('app.preview.example')).toBeNull();
  expect(
    await store.drizzle(db =>
      verifyPreviewSession(db, cookieHash, binding.host, null, {
        accountId: 'other-user',
        orgId: null,
      })
    )
  ).toBeNull();
  expect(
    await store.drizzle(db =>
      verifyPreviewSession(db, cookieHash, binding.host, null, {
        accountId: userId,
        orgId: '00000000-0000-4000-8000-000000000001',
      })
    )
  ).toBeNull();
  expect(
    await store.drizzle(db => verifyPreviewSession(db, cookieHash, binding.host, null, null))
  ).toBeNull();
  expect(await read('other.preview.example:8443')).toBeNull();
  await owner.query(
    "UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
    [browserId]
  );
  expect(await read(binding.host)).toBeNull();
});

it('rejects a parent session whose account was revoked after the session handle was issued', async () => {
  const { userId, browserId, ticket: revokedTicket, resource: revokedResource } = await entry();
  const store = new IdentityStore(app);
  expect(
    await store.drizzle(db => inspectPreviewEntry(db, revokedTicket, revokedResource, null))
  ).toEqual({
    userId,
  });
  await owner.query(
    'UPDATE uts.accounts SET revoked_before = (SELECT handle_issued_at FROM uts.browser_sessions WHERE id = $1) WHERE id = $2',
    [browserId, userId]
  );
  expect(
    await store.drizzle(db => inspectPreviewEntry(db, revokedTicket, revokedResource, null))
  ).toBeNull();

  const {
    userId: retainedUserId,
    browserId: retainedBrowserId,
    ticket: retainedTicket,
    resource: retainedResource,
  } = await entry();
  await owner.query(
    `UPDATE uts.accounts
     SET revoked_before = (SELECT handle_issued_at - interval '1 second' FROM uts.browser_sessions WHERE id = $1)
     WHERE id = $2`,
    [retainedBrowserId, retainedUserId]
  );
  expect(
    await store.drizzle(db => inspectPreviewEntry(db, retainedTicket, retainedResource, null))
  ).toEqual({ userId: retainedUserId });
});

it('redeems the ticket once and bounds the deadline at the parent session and one hour', async () => {
  const { userId, ticket, binding, browserId } = await entry();
  await owner.query(
    `UPDATE uts.browser_sessions
     SET expires_at = now() + interval '2 hours', idle_expires_at = now() + interval '2 hours'
     WHERE id = $1`,
    [browserId]
  );
  const store = new IdentityStore(app);
  const expiry = await store.transaction(tx =>
    issuePreviewSession(tx, 'development', ticket, randomHash(), binding, null)
  );
  expect(expiry).toBeGreaterThan(Math.floor(Date.now() / 1000));
  expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
  // Issuance consumes the ticket, so it issues at most once.
  expect(
    await store.transaction(tx =>
      issuePreviewSession(tx, 'development', ticket, randomHash(), binding, null)
    )
  ).toBeNull();
  const { rows: audits } = await owner.query<{ event_type: string }>(
    `SELECT event_type FROM uts.audit_events
     WHERE account_id = $1
       AND event_type IN ('ai.kilo.uts.ticket.redeemed', 'ai.kilo.uts.preview_session.issued')
     ORDER BY id`,
    [userId]
  );
  expect(audits.map(row => row.event_type)).toEqual([
    'ai.kilo.uts.ticket.redeemed',
    'ai.kilo.uts.preview_session.issued',
  ]);
  const {
    rows: [consumed],
  } = await owner.query<{ status: string }>(
    'SELECT status FROM uts.tickets WHERE ticket_hash = $1',
    [ticket]
  );
  expect(consumed.status).toBe('consumed');
});
