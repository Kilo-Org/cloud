import { randomUUID } from 'node:crypto';
import { previewTicketResource, UTS_PREVIEW_TICKET_AUDIENCE } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
  const issued = await app.query<{ outcome: string }>(
    `
    SELECT outcome FROM uts.issue_web_session_ticket(
      'development', $1, $2, $3, now() + interval '1 minute', $4, 'preview', $5, $6,
      'cloud-agent-next:sessions.preview', NULL)
  `,
    [handle, randomHash(), randomUUID(), ticket, UTS_PREVIEW_TICKET_AUDIENCE, resource]
  );
  expect(issued.rows).toEqual([{ outcome: 'issued' }]);
  return { userId, browserId: browser.id, binding, ticket, resource };
}

async function issue(ticket: Buffer, hash: Buffer, resource: string, binding: object) {
  const result = await app.query<{ expires: number | null }>(
    "SELECT uts.issue_preview_session('development', $1, $2, $3, $4) AS expires",
    [ticket, hash, resource, binding]
  );
  return result.rows[0].expires;
}

async function verify(hash: Buffer, host: string) {
  const result = await app.query<{ claims: unknown }>(
    'SELECT uts.verify_preview_session($1, $2) AS claims',
    [hash, host]
  );
  return result.rows[0].claims;
}

it('inspects without consuming and issues only once for the exact target and port', async () => {
  const { userId, browserId, ticket, resource, binding } = await entry();
  const cookieHash = randomHash();
  const inspect = () =>
    app.query<{ owner: unknown }>('SELECT uts.inspect_preview_entry($1, $2) AS owner', [
      ticket,
      resource,
    ]);
  expect((await inspect()).rows).toEqual([{ owner: { userId } }]);
  expect(await issue(ticket, cookieHash, `${resource}1`, { ...binding, port: 30001 })).toBeNull();
  expect((await inspect()).rows).toEqual([{ owner: { userId } }]);
  const deadline = await issue(ticket, cookieHash, resource, binding);
  expect(deadline).toBeGreaterThan(Math.floor(Date.now() / 1000));
  expect(deadline).toBeLessThan(Math.floor(Date.now() / 1000) + 3600);
  expect(await issue(ticket, randomHash(), resource, binding)).toBeNull();
  expect((await inspect()).rows).toEqual([{ owner: null }]);
  expect(await verify(cookieHash, binding.host)).toEqual({
    ...binding,
    userId,
    expiresAt: deadline,
  });
  expect(await verify(cookieHash, 'app.preview.example')).toBeNull();
  expect(await verify(cookieHash, 'other.preview.example:8443')).toBeNull();
  await owner.query(
    "UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
    [browserId]
  );
  expect(await verify(cookieHash, binding.host)).toBeNull();
});
