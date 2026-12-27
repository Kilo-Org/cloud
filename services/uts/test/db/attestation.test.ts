import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AttestationStore,
  type ClaimInput,
  identityStoreAttestations,
} from '../../src/attest/store';
import { IdentityStore, IdentityStoreError } from '../../src/db/client';
import { maintainAttestationRows, reservePlayDecode } from '../../src/attest/statements';
import { type GrantStore, identityStoreGrants } from '../../src/grants/store';
import {
  TestDatabase,
  insertAccount,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
  withPacificDayTransaction,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/** The SQLSTATE a statement through the Worker's store fails with. */
async function storeStateOf(work: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await work();
  } catch (error) {
    if (error instanceof IdentityStoreError) return error.sqlState;
    throw error;
  }
  throw new Error('expected the statement to fail');
}

/**
 * The attestation statements (migration 0017) through the Worker's own statements
 * (`src/attest/store.ts`), as the app login: the claim checks the code against the request before
 * any verification, one request verifies a code at a time, a late settle changes nothing, App
 * Attest counters only grow, a refusal kills the code and writes one audit row, and an attested
 * code exchanges and re-exchanges without a second verification.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let grants: GrantStore;
let identity: IdentityStore;
let attestations: AttestationStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  identity = new IdentityStore(app);
  grants = identityStoreGrants(identity, authorityFixture.ports);
  attestations = identityStoreAttestations(identity);
});
afterAll(() => db.drop());

function reserve(accountId: string, clientIp?: string | null) {
  return identity.drizzle(db => reservePlayDecode(db, accountId, clientIp, true));
}

const environment = 'development';
const REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');

type MobileCode = {
  accountId: string;
  code: string;
  codeHash: Buffer;
  verifier: string;
  challenge: string;
  jkt: Buffer;
};

async function mobileCode(): Promise<MobileCode> {
  const accountId = await insertAccount(owner);
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  const issued = await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'first_party', clientId: 'kilo-mobile', dpopJkt: jkt },
    accountId,
    browserSessionId: null,
    redirectUri: REDIRECT,
    audiences: ['notifications'],
    scopes: ['notifications:badges.read'],
    orgId: null,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['passkey'],
  });
  expect(issued).toMatchObject({ outcome: 'issued' });
  return { accountId, code, codeHash: sha256(code), verifier, challenge, jkt };
}

function claim(
  fixture: MobileCode,
  proof: ClaimInput['proof'],
  overrides: Partial<ClaimInput> = {}
) {
  return attestations.claim({
    codeHash: fixture.codeHash,
    clientId: 'kilo-mobile',
    redirectUri: REDIRECT,
    codeChallenge: fixture.challenge,
    dpopJkt: fixture.jkt,
    claimId: randomUUID(),
    proof,
    ...overrides,
  });
}

function exchange(fixture: MobileCode, grantId: string, refreshHash: Buffer) {
  return grants.exchangeCode({
    environment,
    codeHash: fixture.codeHash,
    clientId: 'kilo-mobile',
    redirectUri: REDIRECT,
    codeChallenge: fixture.challenge,
    binding: {
      kind: 'first_party',
      proof: proofOf(fixture.jkt),
      clientClass: 'mobile',
      device: {
        label: 'Kilo mobile app',
        platform: 'ios',
        clientIp: null,
        asn: null,
        country: null,
        city: null,
      },
    },
    grantId,
    refreshTokenHash: refreshHash,
    scopes: null,
    resources: null,
  });
}

/** A P-256 point and its App Attest key id. */
function appAttestKey() {
  const point = Buffer.concat([Buffer.from([4]), randomBytes(64)]);
  return { point, keyId: sha256(point) };
}

async function claimAs(fixture: MobileCode, proof: ClaimInput['proof']) {
  const claimId = randomUUID();
  const result = await claim(fixture, proof, { claimId });
  return { claimId, result };
}

describe('claim_code_attestation', () => {
  it('checks the code against the request before claiming anything', async () => {
    const fixture = await mobileCode();
    const play = { type: 'play_integrity' as const, keyId: null };
    expect(await claim(fixture, play, { codeHash: sha256(token()) })).toEqual({
      outcome: 'invalid_grant',
    });
    expect(
      await claim(fixture, play, { codeChallenge: sha256(token()).toString('base64url') })
    ).toEqual({
      outcome: 'invalid_grant',
    });
    expect(await claim(fixture, play, { dpopJkt: randomBytes(32) })).toEqual({
      outcome: 'invalid_grant',
    });
    expect(await claim(fixture, play, { redirectUri: 'com.kilocode.kiloapp:/other' })).toEqual({
      outcome: 'invalid_grant',
    });
    expect(await claim(fixture, play, { clientId: 'kilo-cli' })).toEqual({
      outcome: 'invalid_grant',
    });
    const rows = await owner.query('SELECT 1 FROM uts.code_attestations WHERE code_hash = $1', [
      fixture.codeHash,
    ]);
    expect(rows.rowCount).toBe(0);
  });

  it('refuses an expired code', async () => {
    const fixture = await mobileCode();
    await owner.query(
      `UPDATE uts.authorization_codes SET created_at = now() - interval '2 minutes',
         expires_at = now() - interval '1 minute' WHERE code_hash = $1`,
      [fixture.codeHash]
    );
    expect(await claim(fixture, { type: 'play_integrity', keyId: null })).toEqual({
      outcome: 'invalid_grant',
    });
  });

  it('asks for a proof when none is sent and the code has none', async () => {
    expect(await claim(await mobileCode(), null)).toEqual({ outcome: 'proof_required' });
  });

  it('sees a concurrent verifying claim after waiting on the code lock', async () => {
    const fixture = await mobileCode();
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1 FOR UPDATE', [
      fixture.codeHash,
    ]);
    await blocker.query(
      `INSERT INTO uts.code_attestations (code_hash, attestation_type, key_id, state, claim_id)
       VALUES ($1, 'play_integrity', NULL, 'verifying', $2)`,
      [fixture.codeHash, randomUUID()]
    );
    const pending = claim(fixture, null);
    try {
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('COMMIT');
      expect(await pending).toEqual({ outcome: 'busy' });
    } finally {
      await blocker.end();
    }
  });

  it('sees a concurrent terminal attestation after waiting on the code lock', async () => {
    const fixture = await mobileCode();
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1 FOR UPDATE', [
      fixture.codeHash,
    ]);
    await blocker.query(
      `INSERT INTO uts.code_attestations
         (code_hash, attestation_type, key_id, state, claim_id, settled_at)
       VALUES ($1, 'play_integrity', NULL, 'attested', $2, now())`,
      [fixture.codeHash, randomUUID()]
    );
    const pending = claim(fixture, { type: 'play_integrity', keyId: null });
    try {
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('COMMIT');
      expect(await pending).toEqual({ outcome: 'attested' });
    } finally {
      await blocker.end();
    }
  });

  it('sees a concurrent terminal attestation of a consumed code after waiting on the code lock', async () => {
    const fixture = await mobileCode();
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query('SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1 FOR UPDATE', [
      fixture.codeHash,
    ]);
    await blocker.query(
      `INSERT INTO uts.code_attestations
         (code_hash, attestation_type, key_id, state, claim_id, settled_at)
       VALUES ($1, 'play_integrity', NULL, 'attested', $2, now())`,
      [fixture.codeHash, randomUUID()]
    );
    await blocker.query(
      `UPDATE uts.authorization_codes
         SET status = 'consumed', consumed_at = now(), grant_id = gen_random_uuid()
       WHERE code_hash = $1`,
      [fixture.codeHash]
    );
    const pending = claim(fixture, { type: 'play_integrity', keyId: null });
    try {
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('COMMIT');
      expect(await pending).toEqual({ outcome: 'attested' });
    } finally {
      await blocker.end();
    }
  });

  it('lets one request verify a code at a time, and takes over a claim older than 15 seconds', async () => {
    const fixture = await mobileCode();
    const first = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    expect(first.result).toEqual({
      outcome: 'claimed',
      accountId: fixture.accountId,
      storedKey: null,
    });
    expect(await claim(fixture, { type: 'play_integrity', keyId: null })).toEqual({
      outcome: 'busy',
    });
    expect(await claim(fixture, null)).toEqual({ outcome: 'busy' });

    await owner.query(
      `UPDATE uts.code_attestations SET claimed_at = now() - interval '16 seconds' WHERE code_hash = $1`,
      [fixture.codeHash]
    );
    const second = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    expect(second.result).toEqual({
      outcome: 'claimed',
      accountId: fixture.accountId,
      storedKey: null,
    });
    // The first verification ends late: its result changes nothing.
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: first.claimId,
        result: { kind: 'attested', publicKey: null, signCount: null },
      })
    ).toBe('stale');
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: second.claimId,
        result: { kind: 'attested', publicKey: null, signCount: null },
      })
    ).toBe('attested');
  });

  it('answers unknown_key for an assertion of a key it does not hold, and claims nothing', async () => {
    const fixture = await mobileCode();
    const { keyId } = appAttestKey();
    expect(await claim(fixture, { type: 'app_attest_assertion', keyId })).toEqual({
      outcome: 'unknown_key',
    });
    expect(await claim(fixture, null)).toEqual({ outcome: 'proof_required' });
  });

  it('refuses inputs that do not fit the attestation type', async () => {
    const fixture = await mobileCode();
    expect(
      await storeStateOf(() => claim(fixture, { type: 'play_integrity', keyId: randomBytes(32) }))
    ).toBe('22004');
    expect(
      await storeStateOf(() => claim(fixture, { type: 'e2e_ed25519', keyId: randomBytes(32) }))
    ).toBe('22004');
    expect(await storeStateOf(() => claim(fixture, { type: 'app_attest_key', keyId: null }))).toBe(
      '22004'
    );
  });

  it('claims and settles keyless e2e_ed25519 attestations (attested and terminal refused) cleanly', async () => {
    const fixture = await mobileCode();
    const { claimId, result } = await claimAs(fixture, { type: 'e2e_ed25519', keyId: null });
    expect(result.outcome).toBe('claimed');
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId,
        result: { kind: 'attested', publicKey: null, signCount: null },
      })
    ).toBe('attested');

    for (const reason of [
      'synthetic_disabled',
      'synthetic_client_not_allowed',
      'synthetic_account_not_allowed',
      'synthetic_signature_invalid',
    ]) {
      const denied = await mobileCode();
      const claimed = await claimAs(denied, { type: 'e2e_ed25519', keyId: null });
      expect(claimed.result.outcome).toBe('claimed');
      expect(
        await attestations.settle({
          environment,
          codeHash: denied.codeHash,
          claimId: claimed.claimId,
          result: { kind: 'refused', reason },
        })
      ).toBe('refused');
      expect(await claim(denied, { type: 'e2e_ed25519', keyId: null })).toEqual({
        outcome: 'refused',
      });
    }
  });
});

describe('settle_code_attestation', () => {
  it('binds settlement to the current claim and the matching App Attest key write', async () => {
    const fixture = await mobileCode();
    const { keyId, point } = appAttestKey();
    const { claimId, result } = await claimAs(fixture, { type: 'app_attest_key', keyId });
    expect(result.outcome).toBe('claimed');
    await expect(
      app.query(
        `UPDATE uts.code_attestations SET claim_id = $2, state = 'attested', settled_at = now()
       WHERE code_hash = $1`,
        [fixture.codeHash, randomUUID()]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'attestation_claim' });
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId,
        result: { kind: 'attested', publicKey: point, signCount: null },
      })
    ).toBe('attested');

    const assertion = await mobileCode();
    const claimed = await claimAs(assertion, { type: 'app_attest_assertion', keyId });
    expect(claimed.result.outcome).toBe('claimed');
    expect(
      await attestations.settle({
        environment,
        codeHash: assertion.codeHash,
        claimId: claimed.claimId,
        result: { kind: 'attested', publicKey: null, signCount: 1 },
      })
    ).toBe('attested');
  });

  it('stores a new App Attest key, then accepts only growing assertion counters', async () => {
    const { point, keyId } = appAttestKey();
    const attested = await mobileCode();
    const keyClaim = await claimAs(attested, { type: 'app_attest_key', keyId });
    expect(
      await attestations.settle({
        environment,
        codeHash: attested.codeHash,
        claimId: keyClaim.claimId,
        result: { kind: 'attested', publicKey: point, signCount: null },
      })
    ).toBe('attested');

    const assertWith = async (signCount: number) => {
      const fixture = await mobileCode();
      const claimed = await claimAs(fixture, { type: 'app_attest_assertion', keyId });
      if (claimed.result.outcome !== 'claimed') throw new Error(claimed.result.outcome);
      const settled = await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: claimed.claimId,
        result: { kind: 'attested', publicKey: null, signCount },
      });
      return { stored: claimed.result.storedKey, settled, fixture };
    };
    const first = await assertWith(1);
    expect(first.stored?.signCount).toBe(0);
    expect(Buffer.from(first.stored?.publicKey ?? [])).toEqual(point);
    expect(first.settled).toBe('attested');
    expect((await assertWith(5)).settled).toBe('attested');
    const replayed = await assertWith(5);
    expect(replayed.settled).toBe('refused');
    expect((await assertWith(3)).settled).toBe('refused');
    expect(await claim(replayed.fixture, null)).toEqual({ outcome: 'refused' });

    // A lost answer: the app attests the stored key again for another code. The code stays
    // usable, and an assertion of the key then attests it.
    const again = await mobileCode();
    const againClaim = await claimAs(again, { type: 'app_attest_key', keyId });
    expect(
      await attestations.settle({
        environment,
        codeHash: again.codeHash,
        claimId: againClaim.claimId,
        result: { kind: 'attested', publicKey: point, signCount: null },
      })
    ).toBe('key_known');
    const retried = await claimAs(again, { type: 'app_attest_assertion', keyId });
    expect(retried.result).toEqual({
      outcome: 'claimed',
      accountId: again.accountId,
      storedKey: { publicKey: expect.anything(), signCount: 5 },
    });
    expect(
      await attestations.settle({
        environment,
        codeHash: again.codeHash,
        claimId: retried.claimId,
        result: { kind: 'attested', publicKey: null, signCount: 6 },
      })
    ).toBe('attested');
    const denied = await owner.query(
      `SELECT 1 FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.token.denied'`,
      [again.accountId]
    );
    expect(denied.rowCount).toBe(0);
  });

  it('refuses a key whose id is not the SHA-256 of its point', async () => {
    const fixture = await mobileCode();
    const { point } = appAttestKey();
    const claimed = await claimAs(fixture, { type: 'app_attest_key', keyId: randomBytes(32) });
    expect(
      await storeStateOf(() =>
        attestations.settle({
          environment,
          codeHash: fixture.codeHash,
          claimId: claimed.claimId,
          result: { kind: 'attested', publicKey: point, signCount: null },
        })
      )
    ).toBe('23514');
  });

  it('kills the code on a refusal and writes one denied audit row without credential values', async () => {
    const fixture = await mobileCode();
    const claimed = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: claimed.claimId,
        result: { kind: 'refused', reason: 'package_mismatch' },
      })
    ).toBe('refused');
    // B3-C3: the refused verdict exhausts the account's daily Play decode budget.
    const exhausted = await owner.query<{ decodes: number }>(
      `SELECT decodes FROM uts.play_decode_budget
       WHERE scope = 'account' AND key = $1`,
      [fixture.accountId]
    );
    expect(exhausted.rows).toEqual([{ decodes: 5 }]);
    expect(await claim(fixture, { type: 'play_integrity', keyId: null })).toEqual({
      outcome: 'refused',
    });
    const rows = await owner.query<{ event_type: string; event: unknown }>(
      `SELECT event_type, event FROM uts.audit_events
       WHERE account_id = $1 AND event_type <> 'ai.kilo.uts.authorization_code.issued'`,
      [fixture.accountId]
    );
    expect(rows.rows.map(row => row.event_type)).toEqual(['ai.kilo.uts.token.denied']);
    const event = AuditEventSchema.parse(rows.rows[0].event);
    expect(event.data).toMatchObject({
      outcome: 'denied',
      outcomeDetail: 'attestation refused',
      attributes: {
        grantType: 'authorization_code',
        clientId: 'kilo-mobile',
        attestationType: 'play_integrity',
        reason: 'package_mismatch',
      },
    });
    const text = JSON.stringify(rows.rows);
    for (const secret of [fixture.code, fixture.verifier, fixture.codeHash.toString('hex')]) {
      expect(text).not.toContain(secret);
    }
  });

  it('lets a rollback worker reclaim and settle a released code', async () => {
    const fixture = await mobileCode();
    const claimed = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    await expect(
      app.query(
        "UPDATE uts.code_attestations SET claimed_at = now() - interval '15 seconds' WHERE code_hash = $1",
        [fixture.codeHash]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'attestation_claim' });
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: claimed.claimId,
        result: { kind: 'released' },
      })
    ).toBe('released');
    const retried = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    expect(retried.result.outcome).toBe('claimed');
    expect(
      await attestations.settle({
        environment,
        codeHash: fixture.codeHash,
        claimId: retried.claimId,
        result: { kind: 'attested', publicKey: null, signCount: null },
      })
    ).toBe('attested');
    expect(await claim(fixture, null)).toEqual({ outcome: 'attested' });
  });
});

describe('the exchange backstop', () => {
  it('refuses to consume an unattested kilo-mobile code', async () => {
    const fixture = await mobileCode();
    expect(await storeStateOf(() => exchange(fixture, randomUUID(), randomBytes(32)))).toBe(
      '23514'
    );
    const claimed = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    expect(await storeStateOf(() => exchange(fixture, randomUUID(), randomBytes(32)))).toBe(
      '23514'
    );
    await attestations.settle({
      environment,
      codeHash: fixture.codeHash,
      claimId: claimed.claimId,
      result: { kind: 'refused', reason: 'package_mismatch' },
    });
    expect(await storeStateOf(() => exchange(fixture, randomUUID(), randomBytes(32)))).toBe(
      '23514'
    );
  });

  it('lets a code marked exempt in development through, and refuses the mark elsewhere', async () => {
    const fixture = await mobileCode();
    expect(
      await storeStateOf(() =>
        attestations.exempt({ environment: 'production', codeHash: fixture.codeHash })
      )
    ).toBe('22004');
    await attestations.exempt({ environment, codeHash: fixture.codeHash });
    expect(await claim(fixture, null)).toEqual({ outcome: 'attested' });
    expect((await exchange(fixture, randomUUID(), randomBytes(32))).outcome).toBe('issued');
  });
});

describe('an attested code', () => {
  it('exchanges once, and a second use revokes the grant under strict single-use', async () => {
    const fixture = await mobileCode();
    const claimed = await claimAs(fixture, { type: 'play_integrity', keyId: null });
    await attestations.settle({
      environment,
      codeHash: fixture.codeHash,
      claimId: claimed.claimId,
      result: { kind: 'attested', publicKey: null, signCount: null },
    });
    const grantId = randomUUID();
    const refreshHash = randomBytes(32);
    expect((await exchange(fixture, grantId, refreshHash)).outcome).toBe('issued');
    expect(await claim(fixture, null)).toEqual({ outcome: 'attested' });
    expect(await claim(fixture, { type: 'play_integrity', keyId: null })).toEqual({
      outcome: 'attested',
    });
    expect((await exchange(fixture, grantId, refreshHash)).outcome).toBe('invalid_grant');
    // Another DPoP key with the consumed code is a reuse, for the exchange statement to decide.
    expect(await claim(fixture, null, { dpopJkt: randomBytes(32) })).toEqual({ outcome: 'reused' });
  });

  it('goes with its code when the code is deleted', async () => {
    const fixture = await mobileCode();
    await claimAs(fixture, { type: 'play_integrity', keyId: null });
    await owner.query('DELETE FROM uts.authorization_codes WHERE code_hash = $1', [
      fixture.codeHash,
    ]);
    const rows = await owner.query('SELECT 1 FROM uts.code_attestations WHERE code_hash = $1', [
      fixture.codeHash,
    ]);
    expect(rows.rowCount).toBe(0);
  });
});

describe('the Play decode budget of the code exchange (B3-29)', () => {
  type BudgetRow = { scope: string; key: string; decodes: number; today: boolean };

  async function budgetRows(accountId: string, client: pg.Client = owner): Promise<BudgetRow[]> {
    const result = await client.query<BudgetRow>(
      `SELECT scope, key, decodes,
         day = (now() AT TIME ZONE 'America/Los_Angeles')::date AS today
       FROM uts.play_decode_budget
       WHERE (scope = 'account' AND key = $1) OR scope = 'project'
       ORDER BY scope`,
      [accountId]
    );
    return result.rows;
  }

  async function setDecodes(
    scope: 'account' | 'project',
    budgetKey: string,
    decodes: number,
    day: string
  ) {
    await owner.query(
      `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
       VALUES ($1, $2, $3::date, $4)
       ON CONFLICT ON CONSTRAINT play_decode_budget_pkey DO UPDATE SET decodes = excluded.decodes`,
      [scope, budgetKey, day, decodes]
    );
  }

  it('B3-29: reserves one decode of the account and of the exchange on the Pacific day, up to 5 for the account', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const accountId = await insertAccount(owner);
    await withPacificDayTransaction(app, async () => {
      expect(await reserve(accountId)).toBe(true);
      expect(await budgetRows(accountId, app)).toEqual([
        { scope: 'account', key: accountId, decodes: 1, today: true },
        { scope: 'project', key: 'exchange', decodes: 1, today: true },
      ]);
      expect(await reserve(accountId)).toBe(true);
      for (let step = 0; step < 3; step += 1) {
        await app.query(
          `UPDATE uts.play_decode_budget SET decodes = decodes + 1
           WHERE scope = 'account' AND key = $1`,
          [accountId]
        );
      }
      expect(await reserve(accountId)).toBe(false);
      expect(await budgetRows(accountId, app)).toEqual([
        { scope: 'account', key: accountId, decodes: 5, today: true },
        { scope: 'project', key: 'exchange', decodes: 2, today: true },
      ]);
    });
  });

  it('claims and reserves one Play exchange decode in one transaction, rolling the claim back when spent', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const fixture = await mobileCode();
    const inputFor = (code: MobileCode): ClaimInput => ({
      codeHash: code.codeHash,
      clientId: 'kilo-mobile',
      redirectUri: REDIRECT,
      codeChallenge: code.challenge,
      dpopJkt: code.jkt,
      claimId: randomUUID(),
      proof: { type: 'play_integrity', keyId: null },
    });
    expect(await attestations.claimPlayAttestation(inputFor(fixture))).toEqual({
      outcome: 'claimed',
      accountId: fixture.accountId,
      storedKey: null,
    });
    const claimed = await owner.query<{
      scope: string;
      key: string;
      day: string;
      decodes: number;
    }>(
      `SELECT scope, key, day::text AS day, decodes FROM uts.play_decode_budget
       WHERE (scope = 'account' AND key = $1) OR scope = 'project'
       ORDER BY scope`,
      [fixture.accountId]
    );
    expect(claimed.rows).toHaveLength(2);
    expect(new Set(claimed.rows.map(row => row.day)).size).toBe(1);
    expect(claimed.rows.map(({ scope, key, decodes }) => ({ scope, key, decodes }))).toEqual([
      { scope: 'account', key: fixture.accountId, decodes: 1 },
      { scope: 'project', key: 'exchange', decodes: 1 },
    ]);
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);

    const second = await mobileCode();
    const seeded = await owner.query<{ day: string }>(
      `WITH days AS (
         SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date AS day
         UNION ALL
         SELECT (now() AT TIME ZONE 'America/Los_Angeles')::date + 1
       )
       INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
       SELECT 'project', 'exchange', day, 5000 FROM days
       ON CONFLICT ON CONSTRAINT play_decode_budget_pkey DO UPDATE SET decodes = excluded.decodes
       RETURNING day::text AS day`
    );
    expect(seeded.rows).toHaveLength(2);
    try {
      expect(await attestations.claimPlayAttestation(inputFor(second))).toEqual({
        outcome: 'budget_exhausted',
      });
      expect(await attestations.claim(inputFor(second))).toEqual({
        outcome: 'claimed',
        accountId: second.accountId,
        storedKey: null,
      });
      const rows = await owner.query<{
        scope: string;
        key: string;
        day: string;
        decodes: number;
      }>(
        `SELECT scope, key, day::text AS day, decodes FROM uts.play_decode_budget
         WHERE scope = 'project' OR (scope = 'account' AND key = $1)
         ORDER BY scope, day`,
        [second.accountId]
      );
      expect(rows.rows).toEqual(
        seeded.rows
          .map(row => row.day)
          .sort()
          .map(day => ({ scope: 'project', key: 'exchange', day, decodes: 5000 }))
      );
    } finally {
      await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    }
  });

  it('B3-C3: caps one network at 20 exchange decodes a day across accounts, rolling back the account count', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const network = '198.51.100.9';
    await withPacificDayTransaction(app, async () => {
      for (let round = 0; round < 20; round += 1) {
        const accountId = await insertAccount(owner);
        expect(await reserve(accountId, network)).toBe(true);
      }
      const refusedAccount = await insertAccount(owner);
      expect(await reserve(refusedAccount, network)).toBe(false);
      expect(await budgetRows(refusedAccount, app)).toEqual([
        { scope: 'project', key: 'exchange', decodes: 20, today: true },
      ]);
      const [row] = (
        await app.query<{ decodes: number }>(
          `SELECT decodes FROM uts.play_decode_budget
           WHERE scope = 'account' AND key = 'network:198.51.100.0/24'`
        )
      ).rows;
      expect(row?.decodes).toBe(20);
    });
  });

  it('counts a decode without a connecting address against the unknown-network budget', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    await owner.query(
      `DELETE FROM uts.play_decode_budget WHERE scope = 'account' AND key = 'network:0.0.0.0/32'`
    );
    const accountId = await insertAccount(owner);
    expect(await reserve(accountId)).toBe(true);
    const [row] = (
      await owner.query<{ decodes: number }>(
        `SELECT decodes FROM uts.play_decode_budget
         WHERE scope = 'account' AND key = 'network:0.0.0.0/32'`
      )
    ).rows;
    expect(row?.decodes).toBe(1);
  });

  it('B3-29: rolls the account decode back when the exchange budget of 5000 is spent', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    const accountId = await insertAccount(owner);
    try {
      await withPacificDayTransaction(app, async day => {
        await setDecodes('project', 'exchange', 5000, day);
        expect(await reserve(accountId)).toBe(false);
        expect(await budgetRows(accountId, app)).toEqual([
          { scope: 'project', key: 'exchange', decodes: 5000, today: true },
        ]);
      });
    } finally {
      await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    }
  });

  it('B3-29: lets the app login start only today at one and raise a day only by one', async () => {
    const accountId = await insertAccount(owner);
    expect(
      await sqlStateOf(() =>
        app.query(
          `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
           VALUES ('account', $1, (now() AT TIME ZONE 'America/Los_Angeles')::date + 1, 1)`,
          [accountId]
        )
      )
    ).toBe('23514');
    expect(await reserve(accountId)).toBe(true);
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.play_decode_budget SET decodes = decodes + 2
           WHERE scope = 'account' AND key = $1`,
          [accountId]
        )
      )
    ).toBe('23514');
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
  });

  it('locks the shared project budget row before the account row, so a concurrent reservation cannot deadlock', async () => {
    await owner.query(`DELETE FROM uts.play_decode_budget WHERE scope = 'project'`);
    await owner.query(
      `DELETE FROM uts.play_decode_budget WHERE scope = 'account' AND key = 'network:203.0.113.0/24'`
    );
    const accountId = await insertAccount(owner);
    const network = '203.0.113.77';
    expect(await reserve(accountId, network)).toBe(true);
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    try {
      await withPacificDayTransaction(app, async day => {
        await owner.query(
          `INSERT INTO uts.play_decode_budget (scope, key, day, decodes)
           VALUES ('project', 'exchange', $1::date, 1),
                  ('account', $2, $1::date, 1),
                  ('account', 'network:203.0.113.0/24', $1::date, 1)
           ON CONFLICT ON CONSTRAINT play_decode_budget_pkey DO NOTHING`,
          [day, accountId]
        );
        await blocker.query('BEGIN');
        let pending: Promise<boolean> | undefined;
        try {
          await blocker.query(
            `SELECT 1 FROM uts.play_decode_budget
             WHERE scope = 'project' AND key = 'exchange' AND day = $1::date
             FOR UPDATE`,
            [day]
          );
          pending = reserve(accountId, network);
          await waitForLockWaiters(owner, pid, 1);
          const aside = await db.connectAsOwner();
          try {
            await expect(
              aside.query(
                `SELECT 1 FROM uts.play_decode_budget
                 WHERE scope = 'account' AND key = $1 AND day = $2::date
                 FOR UPDATE NOWAIT`,
                [accountId, day]
              )
            ).resolves.toBeDefined();
          } finally {
            await aside.end();
          }
        } finally {
          await blocker.query('ROLLBACK');
        }
        expect(await pending).toBe(true);
      });
    } finally {
      await blocker.end();
    }
  });
});

describe('the App Attest key statements of a native email start', () => {
  it('registers a key, advances its counter under the app login and lets the trigger stamp the use', async () => {
    const { keyId, point } = appAttestKey();
    expect(await attestations.registerAppAttestKey({ keyId, publicKey: point })).toBe('registered');
    const enrolled = await attestations.appAttestKey(keyId);
    expect(enrolled?.signCount).toBe(0);
    expect(Buffer.from(enrolled?.publicKey ?? new Uint8Array())).toEqual(point);
    // The counter advance is the only write the app login makes: migration 0030 revoked
    // `last_used_at` and stamps it from the counter's own trigger.
    await owner.query(
      `UPDATE uts.app_attest_keys SET last_used_at = now() - interval '2 days' WHERE key_id = $1`,
      [keyId]
    );
    expect(await attestations.advanceAppAttestKey({ keyId, signCount: 1 })).toBe(true);
    expect((await attestations.appAttestKey(keyId))?.signCount).toBe(1);
    const stamped = await owner.query<{ fresh: boolean }>(
      `SELECT last_used_at > now() - interval '1 minute' AS fresh
       FROM uts.app_attest_keys WHERE key_id = $1`,
      [keyId]
    );
    expect(stamped.rows).toEqual([{ fresh: true }]);
    // A counter that did not increase changes nothing, and the app login cannot write the time.
    expect(await attestations.advanceAppAttestKey({ keyId, signCount: 1 })).toBe(false);
    expect(await attestations.advanceAppAttestKey({ keyId, signCount: 0 })).toBe(false);
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.app_attest_keys SET last_used_at = now() WHERE key_id = $1', [keyId])
      )
    ).toBe('42501');
  });
});

describe('maintain_attestation_rows', () => {
  it('deletes App Attest keys 400 days past their last use and keeps the others', async () => {
    const stale = appAttestKey();
    const fresh = appAttestKey();
    await owner.query(
      `INSERT INTO uts.app_attest_keys (key_id, public_key, sign_count, last_used_at)
       VALUES ($1, $2, 3, now() - interval '401 days'), ($3, $4, 3, now() - interval '399 days')`,
      [stale.keyId, stale.point, fresh.keyId, fresh.point]
    );
    const result = await new IdentityStore(app).drizzle(db => maintainAttestationRows(db));
    expect(result).toEqual([{ kind: 'app_attest_keys', deleted: 1 }]);
    const left = await owner.query<{ key_id: Buffer }>(
      'SELECT key_id FROM uts.app_attest_keys WHERE key_id = ANY($1)',
      [[stale.keyId, fresh.keyId]]
    );
    expect(left.rows.map(row => Buffer.from(row.key_id))).toEqual([fresh.keyId]);
  });

  it('does not grant the app login changes to enrolled key identity or authorization code ownership', async () => {
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.app_attest_keys SET public_key = public_key WHERE false')
      )
    ).toBe('42501');
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.code_attestations SET code_hash = code_hash WHERE false')
      )
    ).toBe('42501');
  });
});
