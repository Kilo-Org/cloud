import { randomBytes, randomUUID } from 'node:crypto';
import type { AccountImportRequest } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { type SubjectDeps, runAccountImport } from '../../src/subjects/operations';
import { identityStoreSubjects } from '../../src/subjects/store';
import { TestDatabase, insertAccount } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * An import that loses its provider identity to a concurrent link: the link holds the identity
 * uncommitted, the import's single statement waits on that link, and once the link commits the
 * import must answer `identity_taken` with none of its own rows left behind.
 */

let db: TestDatabase;
let owner: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(() => db.drop());

const environment = 'development';
const workload = 'web';
const provider = 'github';
const providerSubject = randomUUID();

function depsFor(importClient: pg.Client): SubjectDeps {
  const subjects = identityStoreSubjects(
    new IdentityStore(importClient),
    undefined,
    undefined,
    false,
    {
      sso: authorityFixture.sso,
    }
  );
  return {
    environment,
    rpId: 'localhost',
    subjects: work => work(subjects),
    publish: async () => {
      throw new Error('an account import publishes no feed entries');
    },
  };
}

function importRequest(overrides: Partial<AccountImportRequest> = {}): AccountImportRequest {
  return {
    app_user_id: `oauth/google:${randomUUID()}`,
    primary_email: `${randomBytes(6).toString('hex')}@example.com`,
    status: 'active',
    verified_identities: [
      {
        provider,
        provider_subject: providerSubject,
        verified_email: null,
        workos_connection_id: null,
        linked_at: '2025-01-02T03:04:05Z',
      },
    ],
    sso_authority: null,
    passkeys: [
      {
        credential_id: randomBytes(32).toString('base64url'),
        public_key: randomBytes(77).toString('base64url'),
        sign_count: 0,
        transports: ['internal'],
        backup_eligible: false,
        backed_up: false,
        aaguid: null,
        name: 'Laptop',
        user_handle: randomBytes(32).toString('base64url'),
        created_at: '2025-01-02T03:04:05Z',
      },
    ],
    source_version: 1,
    ...overrides,
  };
}

async function backendPid(client: pg.Client): Promise<number> {
  const result = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return result.rows[0].pid;
}

/** Waits until the server reports the import's backend locked by the link's backend. */
async function waitForImportBlocked(importPid: number, linkPid: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const blocked = await owner.query<{ blockers: number[] }>(
        'SELECT pg_blocking_pids($1) AS blockers',
        [importPid]
      );
      expect(blocked.rows[0].blockers).toContain(linkPid);
    },
    { timeout: 5_000, interval: 20 }
  );
}

describe('runAccountImport under a concurrent provider link', () => {
  it('refuses with identity_taken and leaves no row when the link commits first', async () => {
    const winnerId = await insertAccount(owner);
    const request = importRequest();
    const importClient = await db.connect('uts_import');
    const link = await db.connectAsOwner();
    try {
      const importPid = await backendPid(importClient);
      const linkPid = await backendPid(link);
      await link.query('BEGIN');
      await link.query(
        `INSERT INTO uts.sign_in_methods (account_id, provider, provider_subject)
         VALUES ($1, $2, $3)`,
        [winnerId, provider, providerSubject]
      );

      const pending = runAccountImport(depsFor(importClient), request, workload);
      // Report a lost race, not an unhandled rejection, if the wait below fails first.
      void pending.catch(() => undefined);
      await waitForImportBlocked(importPid, linkPid);
      await link.query('COMMIT');

      expect(await pending).toEqual({ outcome: 'refused', error: 'identity_taken' });

      const held = await owner.query<{ account_id: string }>(
        `SELECT account_id FROM uts.sign_in_methods
         WHERE provider = $1 AND provider_subject = $2`,
        [provider, providerSubject]
      );
      expect(held.rows).toEqual([{ account_id: winnerId }]);

      const loser = await owner.query<{
        accounts: number;
        methods: number;
        passkeys: number;
        audits: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM uts.accounts WHERE id = $1) AS accounts,
           (SELECT count(*)::int FROM uts.sign_in_methods WHERE account_id = $1) AS methods,
           (SELECT count(*)::int FROM uts.passkey_credentials WHERE account_id = $1) AS passkeys,
           (SELECT count(*)::int FROM uts.audit_events WHERE account_id = $1) AS audits`,
        [request.app_user_id]
      );
      expect(loser.rows[0]).toEqual({ accounts: 0, methods: 0, passkeys: 0, audits: 0 });
    } finally {
      await link.query('ROLLBACK').catch(() => undefined);
      await link.end();
      await importClient.end();
    }
  });
});
