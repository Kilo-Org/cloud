import { randomUUID } from 'node:crypto';
import {
  PreviewSessionBindingSchema,
  previewTicketResource,
  UTS_PREVIEW_TICKET_AUDIENCE,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { z } from 'zod';
import { issueWebSessionTicket } from '../../src/bff/session-tickets';
import { IdentityStore, createUtsDb } from '../../src/db/client';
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
  } = await owner.query<{ id: string }>(
    `
    INSERT INTO uts.browser_sessions
      (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
       expires_at, idle_expires_at)
    VALUES ($1, now(), '{passkey}', $2, now(), now(), '{passkey}', now() + interval '20 minutes',
      now() + interval '20 minutes')
    RETURNING id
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
    issueWebSessionTicket(tx, {
      environment: 'development',
      handleHash: handle,
      assertion: { jkt: randomHash(), jti: randomUUID(), expiresAt: new Date(Date.now() + 60_000) },
      ticketHash: ticket,
      purpose: 'preview',
      audience: UTS_PREVIEW_TICKET_AUDIENCE,
      resource,
      scope: 'cloud-agent-next:sessions.preview',
      orgId: null,
    })
  );
  expect(issued.outcome).toBe('issued');
  return { userId, browserId: browser.id, binding, ticket, resource };
}

it('inspects without consuming and issues only once', async () => {
    const { userId, browserId, ticket, resource, binding } = await entry();
    const cookieHash = randomHash();
    const store = new IdentityStore(app);
    const inspect = () => store.drizzle(db => inspectPreviewEntry(db, ticket, resource));
    const mint = (hash: Buffer, input: typeof binding) =>
      store.transaction(tx =>
        issuePreviewSession(
          tx,
          'development',
          ticket,
          hash,
          PreviewSessionBindingSchema.parse(input)
        )
      );
    const read = (host: string) => store.drizzle(db => verifyPreviewSession(db, cookieHash, host));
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
    });
    expect(await read('app.preview.example')).toBeNull();
    expect(await read('other.preview.example:8443')).toBeNull();
    await owner.query(
      "UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
      [browserId]
    );
    expect(await read(binding.host)).toBeNull();
  }
);

it('requires redemption, a bounded deadline, and issuance audit in the same transaction', async () => {
  const { ticket, binding, resource, browserId } = await entry();
  await owner.query(
    `UPDATE uts.browser_sessions
     SET expires_at = now() + interval '2 hours', idle_expires_at = now() + interval '2 hours'
     WHERE id = $1`,
    [browserId]
  );
  const cookieHash = randomHash();
  const insert = (minutes: number) =>
    app.query(
      `INSERT INTO uts.preview_sessions (ticket_hash, credential_hash, binding, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [ticket, cookieHash, binding, minutes]
    );
  await expect(insert(1)).rejects.toMatchObject({
    code: '23514',
    constraint: 'preview_session_redeemed_ticket',
  });
  for (const [minutes, constraint] of [
    [120, 'preview_session_deadline'],
    [1, 'preview_session_audit'],
  ] as const) {
    await app.query('BEGIN');
    try {
      expect(
        await redeemTicket(
          createUtsDb(app),
          'development',
          ticket,
          UTS_PREVIEW_TICKET_AUDIENCE,
          'preview',
          resource
        )
      ).toEqual({ outcome: 'redeemed' });
      if (minutes === 120) {
        await expect(insert(minutes)).rejects.toMatchObject({ code: '23514', constraint });
      } else {
        await insert(minutes);
        await expect(app.query('COMMIT')).rejects.toMatchObject({ code: '23514', constraint });
      }
    } finally {
      await app.query('ROLLBACK');
    }
  }
  const store = new IdentityStore(app);
  const expiry = await store.transaction(tx =>
    issuePreviewSession(tx, 'development', ticket, cookieHash, binding)
  );
  expect(expiry).toBeGreaterThan(Math.floor(Date.now() / 1000));
  expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
  expect(
    await store.transaction(tx =>
      issuePreviewSession(tx, 'development', ticket, randomHash(), binding)
    )
  ).toBeNull();
});
