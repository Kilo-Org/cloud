import { SQL, getTableName, is } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import type { UtsDb } from '../../src/db/client';
import { gatePasses } from '../../src/db/tables';
import {
  PASSKEY_ACCOUNT_LIMIT,
  completeSignIn,
  completeStepUp,
  createChallenge,
  createStepUpChallengeForSession,
  liveBrowserSession,
  readAssertion,
  registerPasskey,
  spendStepUpAssertion,
  type LiveBrowserSession,
} from '../../src/signin/passkey/store';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexMigrationJournal,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const dialect = new PgDialect();

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_SESSION_ID = '33333333-3333-4333-8333-333333333333';
const PASSKEY_ID = '44444444-4444-4444-8444-444444444444';
const GATE_PASS_ID = '55555555-5555-4555-8555-555555555555';
const STEP_UP_ID = '66666666-6666-4666-8666-666666666666';
const EXISTING_CREDENTIAL = Buffer.alloc(16, 21);
const CREDENTIAL_ID = Buffer.alloc(16, 22);
const USER_HANDLE = Buffer.alloc(16, 23);
const PUBLIC_KEY = Buffer.alloc(32, 24);
const CHALLENGE_HASH = Buffer.alloc(32, 25);
const TOKEN_HASH = Buffer.alloc(32, 26);

type SelectStatement = {
  kind: 'select';
  tables: string[];
  joins: { kind: 'inner' | 'left'; table: string }[];
  keys: string[];
  selection: SQL[];
  where: string;
  lock?: string;
};
type UpdateStatement = { kind: 'update'; table: string; where: string; returning?: string[] };
type ExecuteStatement = { kind: 'execute'; text: string; params: unknown[] };
type Statement = SelectStatement | UpdateStatement | ExecuteStatement;

type FakeOptions = {
  onSelect?: (statement: SelectStatement) => unknown[];
  onUpdate?: (statement: UpdateStatement) => unknown[];
  onExecute?: (statement: ExecuteStatement) => unknown[];
};

function tableName(table: unknown): string {
  try {
    return String(getTableName(table as never));
  } catch {
    return 'other';
  }
}

function fakeTx(options: FakeOptions = {}) {
  const statements: Statement[] = [];

  function selectBuilder(selection: Record<string, unknown>) {
    const statement: SelectStatement = {
      kind: 'select',
      tables: [],
      joins: [],
      keys: Object.keys(selection),
      selection: Object.values(selection).filter((value): value is SQL => is(value, SQL)),
      where: '',
    };
    const builder = {
      from(table: unknown) {
        statement.tables.push(tableName(table));
        return builder;
      },
      innerJoin(table: unknown) {
        const name = tableName(table);
        statement.tables.push(name);
        statement.joins.push({ kind: 'inner', table: name });
        return builder;
      },
      leftJoin(table: unknown) {
        const name = tableName(table);
        statement.tables.push(name);
        statement.joins.push({ kind: 'left', table: name });
        return builder;
      },
      where(condition: SQL) {
        statement.where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      limit() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      for(mode: string) {
        statement.lock = mode;
        return builder;
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        statements.push(statement);
        return Promise.resolve(options.onSelect?.(statement) ?? []).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  function updateBuilder(table: unknown) {
    const statement: UpdateStatement = { kind: 'update', table: tableName(table), where: '' };
    const finish = () => {
      statements.push(statement);
      return Promise.resolve(options.onUpdate?.(statement) ?? []);
    };
    const builder = {
      set() {
        return builder;
      },
      where(condition: SQL) {
        statement.where = dialect.sqlToQuery(condition).sql;
        return builder;
      },
      returning(selection: Record<string, unknown>) {
        statement.returning = Object.keys(selection);
        return finish();
      },
      then<TResult1 = unknown[], TResult2 = never>(
        onFulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        return finish().then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    select(selection: Record<string, unknown> = {}) {
      return selectBuilder(selection);
    },
    update(table: unknown) {
      return updateBuilder(table);
    },
    execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const statement: ExecuteStatement = {
        kind: 'execute',
        text: compiled.sql,
        params: compiled.params,
      };
      statements.push(statement);
      return Promise.resolve({ rows: options.onExecute?.(statement) ?? [] });
    },
  };

  return { tx: tx as unknown as UtsDb, statements };
}

const passkeyUse = {
  challengeHash: CHALLENGE_HASH,
  passkeyId: PASSKEY_ID,
  previousCount: 1n,
  newCount: 2n,
  backedUp: false,
};

const network = {
  userAgent: null,
  clientIp: null,
  asn: null,
  country: null,
  city: null,
};

function passkeyResultRow(overrides: Record<string, unknown> = {}) {
  return {
    challengeRpId: 'app.kilo.ai',
    passkeyId: PASSKEY_ID,
    accountId: ACCOUNT_ID,
    publicKey: PUBLIC_KEY,
    signCount: '5',
    userHandle: USER_HANDLE,
    transports: ['internal'],
    backupEligible: false,
    ...overrides,
  };
}

function liveSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: SESSION_ID,
    accountId: ACCOUNT_ID,
    authTime: '2026-01-01T00:00:00.000Z',
    provenAuthTime: '2026-01-01T00:00:00.000Z',
    amr: ['passkey'] as LiveBrowserSession['amr'],
    email: 'operator@example.com',
    importedAt: null,
    ssoConnectionId: null,
    ssoOrganizationId: null,
    selectedSsoActivation: null,
    recent: true,
    provenRecent: true,
    refresh: false,
    ...overrides,
  };
}

function stepUpRow(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: SESSION_ID,
    ssoConnectionId: null,
    ssoOrganizationId: null,
    refresh: false,
    ...passkeyResultRow(overrides),
  };
}

const selects = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is SelectStatement => statement.kind === 'select');
const updates = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is UpdateStatement => statement.kind === 'update');
const executes = (statements: readonly Statement[]) =>
  statements.filter((statement): statement is ExecuteStatement => statement.kind === 'execute');

describe('passkey assertion reads', () => {
  it('reads a sign_in assertion with one left join query', async () => {
    const { tx, statements } = fakeTx({ onSelect: () => [passkeyResultRow()] });

    const result = await readAssertion(tx, {
      ceremony: 'sign_in',
      challengeHash: CHALLENGE_HASH,
      credentialId: CREDENTIAL_ID,
      sessionTokenHash: null,
    });

    expect(result).toMatchObject({
      outcome: 'ok',
      passkeyId: PASSKEY_ID,
      accountId: ACCOUNT_ID,
      signCount: 5n,
    });
    const reads = selects(statements);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.tables).toEqual(['webauthn_challenges', 'passkey_credentials']);
    expect(reads[0]?.joins).toEqual([{ kind: 'left', table: 'passkey_credentials' }]);
  });

  it('keeps sign_in outcome precedence from the single joined row', async () => {
    const missingChallenge = fakeTx({ onSelect: () => [] });
    await expect(
      readAssertion(missingChallenge.tx, {
        ceremony: 'sign_in',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: null,
      })
    ).resolves.toEqual({ outcome: 'unknown_challenge' });

    const missingPasskey = fakeTx({
      onSelect: () => [passkeyResultRow({ passkeyId: null })],
    });
    await expect(
      readAssertion(missingPasskey.tx, {
        ceremony: 'sign_in',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: null,
      })
    ).resolves.toEqual({ outcome: 'unknown_passkey' });
  });

  it('uses the shared session intervals for touch and recent sign-in', async () => {
    const { tx, statements } = fakeTx();
    await liveBrowserSession(tx, TOKEN_HASH);
    const selection = selects(statements)[0]?.selection ?? [];
    const params = selection.flatMap(value => dialect.sqlToQuery(value).params);
    expect(params).toEqual([600, 600, 300]);
  });

  it('reads a step_up assertion with one joined query and touches only after success', async () => {
    const quiet = fakeTx({ onSelect: () => [stepUpRow({ refresh: false })] });
    const result = await readAssertion(quiet.tx, {
      ceremony: 'step_up',
      challengeHash: CHALLENGE_HASH,
      credentialId: CREDENTIAL_ID,
      sessionTokenHash: TOKEN_HASH,
      expectedSessionId: SESSION_ID,
    });
    expect(result).toMatchObject({ outcome: 'ok', passkeyId: PASSKEY_ID, signCount: 5n });
    const reads = selects(quiet.statements);
    expect(reads).toHaveLength(1);
    expect(reads[0]?.tables).toEqual([
      'browser_sessions',
      'accounts',
      'webauthn_challenges',
      'passkey_credentials',
    ]);
    expect(reads[0]?.joins).toEqual([
      { kind: 'inner', table: 'accounts' },
      { kind: 'left', table: 'webauthn_challenges' },
      { kind: 'left', table: 'passkey_credentials' },
    ]);
    expect(updates(quiet.statements)).toEqual([]);

    const refreshing = fakeTx({ onSelect: () => [stepUpRow({ refresh: true })] });
    await expect(
      readAssertion(refreshing.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
      })
    ).resolves.toMatchObject({ outcome: 'ok' });
    expect(updates(refreshing.statements).map(statement => statement.table)).toEqual([
      'browser_sessions',
    ]);
  });

  it('keeps step_up session, challenge, and passkey precedence', async () => {
    const noSession = fakeTx({ onSelect: () => [] });
    await expect(
      readAssertion(noSession.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
        expectedSessionId: SESSION_ID,
      })
    ).resolves.toEqual({ outcome: 'session_mismatch' });
    await expect(
      readAssertion(noSession.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
      })
    ).resolves.toEqual({ outcome: 'unknown_challenge' });

    const replaced = fakeTx({ onSelect: () => [stepUpRow({ sessionId: OTHER_SESSION_ID })] });
    await expect(
      readAssertion(replaced.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
        expectedSessionId: SESSION_ID,
      })
    ).resolves.toEqual({ outcome: 'session_mismatch' });

    const noChallenge = fakeTx({ onSelect: () => [stepUpRow({ challengeRpId: null })] });
    await expect(
      readAssertion(noChallenge.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
      })
    ).resolves.toEqual({ outcome: 'unknown_challenge' });

    const noPasskey = fakeTx({ onSelect: () => [stepUpRow({ passkeyId: null })] });
    await expect(
      readAssertion(noPasskey.tx, {
        ceremony: 'step_up',
        challengeHash: CHALLENGE_HASH,
        credentialId: CREDENTIAL_ID,
        sessionTokenHash: TOKEN_HASH,
      })
    ).resolves.toEqual({ outcome: 'unknown_passkey' });
  });

  it('fails closed on an unavailable SSO authority after the joined read', async () => {
    const { tx } = fakeTx({
      onSelect: () => [
        stepUpRow({
          ssoConnectionId: 'conn_acme',
          ssoOrganizationId: 'org_acme',
        }),
      ],
    });
    await expect(
      readAssertion(
        tx,
        {
          ceremony: 'step_up',
          challengeHash: CHALLENGE_HASH,
          credentialId: CREDENTIAL_ID,
          sessionTokenHash: TOKEN_HASH,
        },
        null
      )
    ).rejects.toThrow();

    await expect(
      readAssertion(
        tx,
        {
          ceremony: 'step_up',
          challengeHash: CHALLENGE_HASH,
          credentialId: CREDENTIAL_ID,
          sessionTokenHash: TOKEN_HASH,
          expectedSessionId: SESSION_ID,
        },
        { kind: 'absent' }
      )
    ).resolves.toEqual({ outcome: 'session_mismatch' });

    await expect(
      readAssertion(
        tx,
        {
          ceremony: 'step_up',
          challengeHash: CHALLENGE_HASH,
          credentialId: CREDENTIAL_ID,
          sessionTokenHash: TOKEN_HASH,
        },
        {
          kind: 'ok',
          appOrganizationId: '11111111-1111-4111-8111-111111111111',
          orgName: 'Acme',
          workosOrganizationId: 'org_other',
          workosConnectionIds: ['conn_acme'],
          workosConnectionId: 'conn_acme',
          verifiedDomains: [],
          enforcement: 'required',
        }
      )
    ).resolves.toEqual({ outcome: 'unknown_challenge' });
  });
});

describe('passkey row-locked write transactions', () => {
  it('collapses sign-in consumption, account lock, counter move, and status read into one CTE', async () => {
    const { tx, statements } = fakeTx({
      onExecute: () => [
        {
          rp_id: 'app.kilo.ai',
          account_id: ACCOUNT_ID,
          status: 'inactive',
          email: 'a@example.com',
        },
      ],
    });
    const result = await completeSignIn(
      tx,
      {
        ...passkeyUse,
        environment: 'production',
        sessionTokenHash: TOKEN_HASH,
        network,
      },
      { checkedAccountId: ACCOUNT_ID, checkedDomain: 'example.com', required: false }
    );
    expect(result).toEqual({ outcome: 'account_inactive' });
    const statementsRun = executes(statements);
    expect(statementsRun).toHaveLength(1);
    const text = statementsRun[0]!.text.toLowerCase();
    const challenge = text.indexOf('update "uts"."webauthn_challenges"');
    const lock = text.indexOf('for no key update');
    const passkey = text.indexOf('update "uts"."passkey_credentials" as p');
    expect(challenge).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(challenge);
    expect(passkey).toBeGreaterThan(lock);
    expect(text).toContain('from locked');
    expect(text).toContain('a."status" as status');
    expect(text).toContain('a."primary_email" as email');
    const selectLockedStatus = text.indexOf('(select status from locked)');
    const selectMovedAccount = text.indexOf('(select account_id from moved)');
    expect(selectLockedStatus).toBeGreaterThan(-1);
    expect(selectMovedAccount).toBeGreaterThan(selectLockedStatus);
  });

  it('distinguishes challenge_used and counter_conflict from the single CTE row', async () => {
    const used = fakeTx({
      onExecute: () => [{ rp_id: null, account_id: null, status: null, email: null }],
    });
    await expect(
      completeSignIn(
        used.tx,
        { ...passkeyUse, environment: 'production', sessionTokenHash: TOKEN_HASH, network },
        { checkedAccountId: null, checkedDomain: '', required: false }
      )
    ).resolves.toEqual({ outcome: 'challenge_used' });

    const conflict = fakeTx({
      onExecute: () => [
        { rp_id: 'app.kilo.ai', account_id: null, status: 'active', email: 'a@example.com' },
      ],
    });
    await expect(
      completeSignIn(
        conflict.tx,
        { ...passkeyUse, environment: 'production', sessionTokenHash: TOKEN_HASH, network },
        { checkedAccountId: ACCOUNT_ID, checkedDomain: 'example.com', required: false }
      )
    ).resolves.toEqual({ outcome: 'counter_conflict' });
  });

  it('spends a step-up assertion in one CTE with challenge, account, passkey lock order', async () => {
    const { tx, statements } = fakeTx({
      onExecute: () => [{ rp_id: 'app.kilo.ai', account_id: ACCOUNT_ID }],
    });
    await expect(
      spendStepUpAssertion(tx, passkeyUse, { id: SESSION_ID, accountId: ACCOUNT_ID })
    ).resolves.toBe('spent');
    const statementsRun = executes(statements);
    expect(statementsRun).toHaveLength(1);
    const text = statementsRun[0]!.text.toLowerCase();
    const challenge = text.indexOf('update "uts"."webauthn_challenges"');
    const lock = text.indexOf('for no key update');
    const passkey = text.indexOf('update "uts"."passkey_credentials" as p');
    expect(challenge).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(challenge);
    expect(passkey).toBeGreaterThan(lock);
    expect(text).toContain('from locked');
    const selectLockedId = text.indexOf('(select id from locked)');
    const selectMovedAccount = text.indexOf('(select account_id from moved)');
    expect(selectLockedId).toBeGreaterThan(-1);
    expect(selectMovedAccount).toBeGreaterThan(selectLockedId);
    expect(text).not.toContain('secret_crud_confirmations');

    const used = fakeTx({ onExecute: () => [{ rp_id: null, account_id: null }] });
    await expect(
      spendStepUpAssertion(used.tx, passkeyUse, { id: SESSION_ID, accountId: ACCOUNT_ID })
    ).resolves.toBe('challenge_used');
    const conflict = fakeTx({
      onExecute: () => [{ rp_id: 'app.kilo.ai', account_id: null }],
    });
    await expect(
      spendStepUpAssertion(conflict.tx, passkeyUse, { id: SESSION_ID, accountId: ACCOUNT_ID })
    ).resolves.toBe('counter_conflict');
  });

  it('guards generic step-up completion against secret-CRUD confirmation challenges', async () => {
    const { tx, statements } = fakeTx({
      onSelect: () => [liveSessionRow()],
      onExecute: () => [{ rp_id: null, account_id: null }],
    });
    const result = await completeStepUp(tx, {
      ...passkeyUse,
      environment: 'production',
      sessionTokenHash: TOKEN_HASH,
      purpose: 'generic',
    });
    expect(result).toEqual({ outcome: 'challenge_used' });
    const statementsRun = executes(statements);
    expect(statementsRun).toHaveLength(1);
    const text = statementsRun[0]!.text.toLowerCase();
    expect(text).toContain('not exists');
    expect(text).toContain('"uts"."secret_crud_confirmations"');
  });

  it('combines the step_ups insert and browser session handle update in one CTE statement', async () => {
    const { tx, statements } = fakeTx({
      onSelect: () => [liveSessionRow()],
      onExecute: statement => {
        if (statement.text.includes('secret_crud_confirmations'))
          return [{ rp_id: 'app.kilo.ai', account_id: ACCOUNT_ID }];
        if (statement.text.includes('with inserted as'))
          return [
            {
              id: STEP_UP_ID,
              expires_at: '2026-01-01T00:10:00.000Z',
              handle_updated: true,
            },
          ];
        return [];
      },
    });
    const result = await completeStepUp(tx, {
      ...passkeyUse,
      environment: 'production',
      sessionTokenHash: TOKEN_HASH,
      purpose: 'generic',
    });
    expect(result).toMatchObject({
      outcome: 'completed',
      stepUpId: STEP_UP_ID,
      handleUpdated: true,
    });
    const statementsRun = executes(statements);
    const spend = statementsRun.findIndex(statement =>
      statement.text.includes('secret_crud_confirmations')
    );
    const combined = statementsRun.findIndex(
      statement =>
        statement.text.includes('insert into "uts"."step_ups"') &&
        statement.text.includes('update "uts"."browser_sessions"')
    );
    expect(spend).toBeGreaterThan(-1);
    expect(combined).toBeGreaterThan(spend);
    const combinedText = statementsRun[combined]!.text.toLowerCase();
    expect(combinedText).toContain('exists(select 1 from updated)');
    expect(combinedText).toContain('returning "id" as id, "expires_at" as expires_at');
    expect(combinedText).toMatch(/select\s+id,\s+expires_at,\s+exists\(select 1 from updated\)/);
    expect(combinedText).not.toContain('"step_ups"."id"');
    expect(combinedText).not.toContain('"step_ups"."expires_at"');
  });
});

describe('passkey registration round trips', () => {
  function registrationTx(options: {
    pre: Record<string, unknown>;
    saved?: Record<string, unknown>;
  }) {
    return fakeTx({
      onSelect: statement => {
        if (statement.tables.includes('browser_sessions')) return [liveSessionRow()];
        if (statement.tables.length === 1 && statement.tables[0] === 'accounts')
          return [{ id: ACCOUNT_ID }];
        return [];
      },
      onExecute: statement => {
        if (statement.text.includes('json_agg')) return [options.pre];
        if (statement.text.includes('with pass as')) return [options.saved ?? {}];
        return [];
      },
      onUpdate: () => [{ id: SESSION_ID }],
    });
  }

  const registration = {
    environment: 'production' as const,
    challengeHash: CHALLENGE_HASH,
    sessionTokenHash: TOKEN_HASH,
    credentialId: CREDENTIAL_ID,
    publicKey: PUBLIC_KEY,
    signCount: 0n,
    aaguid: null,
    transports: ['internal'],
    backupEligible: false,
    backedUp: false,
    name: 'Key',
  };

  it('consolidates pre-checks and writes, and derives accepted without a post-insert read', async () => {
    const fixture = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: false,
        key_count: 1,
        existing: [
          {
            credentialId: EXISTING_CREDENTIAL.toString('hex'),
            userHandle: USER_HANDLE.toString('hex'),
          },
        ],
      },
      saved: { gate_pass_id: GATE_PASS_ID, passkey_id: PASSKEY_ID },
    });

    const result = await registerPasskey(fixture.tx, registration);

    expect(result).toEqual({
      outcome: 'registered',
      passkeyId: PASSKEY_ID,
      accepted: [
        {
          userId: USER_HANDLE.toString('base64url'),
          credentialIds: [
            EXISTING_CREDENTIAL.toString('base64url'),
            CREDENTIAL_ID.toString('base64url'),
          ],
        },
      ],
    });
    const reads = selects(fixture.statements);
    expect(reads).toHaveLength(3);
    expect(reads.some(statement => statement.tables.includes('passkey_credentials'))).toBe(false);

    const pre = executes(fixture.statements).find(statement => statement.text.includes('json_agg'));
    expect(pre).toBeDefined();
    const preText = pre!.text.toLowerCase();
    expect(preText).toContain('for update');
    expect(preText).toContain('as duplicate');
    expect(preText).toContain('count(*)');
    expect(preText).toContain('as key_count');
    expect(preText).toContain('as existing');
    expect(preText).toContain('json_agg');
    expect(preText).toContain("'beforenow'");

    const write = executes(fixture.statements).find(statement =>
      statement.text.includes('with pass as')
    );
    expect(write).toBeDefined();
    const writeText = write!.text.toLowerCase();
    expect(writeText).toContain('order by "passed_at" desc');
    expect(writeText).toContain('limit 1');
    expect(writeText).toContain('for update');
    expect(writeText).toContain('and exists (select 1 from pass)');
    expect(writeText).toContain('update "uts"."webauthn_challenges"');
    expect(writeText).toContain('update "uts"."gate_passes"');
    expect(writeText).toContain('insert into "uts"."passkey_credentials"');
  });

  it('keeps challenge, duplicate, cap, and gate precedence', async () => {
    const challengeMissing = registrationTx({
      pre: {
        rp_id: null,
        user_handle: null,
        duplicate: true,
        key_count: PASSKEY_ACCOUNT_LIMIT,
        existing: [],
      },
    });
    await expect(registerPasskey(challengeMissing.tx, registration)).resolves.toEqual({
      outcome: 'challenge_used',
    });
    expect(
      executes(challengeMissing.statements).some(statement =>
        statement.text.includes('with pass as')
      )
    ).toBe(false);

    const duplicate = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: true,
        key_count: PASSKEY_ACCOUNT_LIMIT,
        existing: [],
      },
    });
    await expect(registerPasskey(duplicate.tx, registration)).resolves.toEqual({
      outcome: 'already_registered',
    });
    expect(
      executes(duplicate.statements).some(statement => statement.text.includes('with pass as'))
    ).toBe(false);

    const capped = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: false,
        key_count: PASSKEY_ACCOUNT_LIMIT,
        existing: [],
      },
    });
    await expect(registerPasskey(capped.tx, registration)).resolves.toEqual({
      outcome: 'limit_reached',
    });
    expect(
      executes(capped.statements).some(statement => statement.text.includes('with pass as'))
    ).toBe(false);

    const belowCap = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: false,
        key_count: PASSKEY_ACCOUNT_LIMIT - 1,
        existing: [],
      },
      saved: { gate_pass_id: null, passkey_id: null },
    });
    await expect(registerPasskey(belowCap.tx, registration)).resolves.toEqual({
      outcome: 'gate_required',
    });

    const noPass = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: false,
        key_count: 0,
        existing: [],
      },
      saved: { gate_pass_id: null, passkey_id: null },
    });
    await expect(registerPasskey(noPass.tx, registration)).resolves.toEqual({
      outcome: 'gate_required',
    });
  });

  it('orders accepted oldest-first when a concurrent transaction committed with added_at > now()', async () => {
    const LATER_CREDENTIAL = Buffer.alloc(16, 29);
    const fixture = registrationTx({
      pre: {
        rp_id: 'app.kilo.ai',
        user_handle: USER_HANDLE,
        duplicate: false,
        key_count: 2,
        existing: [
          {
            credentialId: EXISTING_CREDENTIAL.toString('hex'),
            userHandle: USER_HANDLE.toString('hex'),
            beforeNow: true,
          },
          {
            credentialId: LATER_CREDENTIAL.toString('hex'),
            userHandle: USER_HANDLE.toString('hex'),
            beforeNow: false,
          },
        ],
      },
      saved: { gate_pass_id: GATE_PASS_ID, passkey_id: PASSKEY_ID },
    });

    const result = await registerPasskey(fixture.tx, registration);
    expect(result).toEqual({
      outcome: 'registered',
      passkeyId: PASSKEY_ID,
      accepted: [
        {
          userId: USER_HANDLE.toString('base64url'),
          credentialIds: [
            EXISTING_CREDENTIAL.toString('base64url'),
            CREDENTIAL_ID.toString('base64url'),
            LATER_CREDENTIAL.toString('base64url'),
          ],
        },
      ],
    });
  });
});

const INDEX = 'gate_passes_open_session_action_idx';
const INDEX_QUALIFIED = `"uts"."${INDEX}"`;
const CREATE_STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."gate_passes" USING btree ("browser_session_id","account_id","action","passed_at") WHERE ((status = 'open'::uts.gate_pass_status) AND (browser_session_id IS NOT NULL));`;
const MIGRATION_TAG = '0133_gate_passes_open_session_action_idx';

describe('passkey account limit', () => {
  it('matches the applied database trigger cap', async () => {
    const migration = await migrationByTag('0030_signin_write_invariants');
    const start = migration.sql.indexOf('CREATE FUNCTION uts.check_passkey_registration_cap()');
    expect(start).toBeGreaterThan(-1);
    const end = migration.sql.indexOf('$$;', start);
    const capTrigger = migration.sql.slice(start, end);
    expect(capTrigger).toContain(`>= ${PASSKEY_ACCOUNT_LIMIT} THEN`);
    expect(capTrigger).toContain(
      `an account can register at most ${PASSKEY_ACCOUNT_LIMIT} passkeys`
    );
    expect(PASSKEY_ACCOUNT_LIMIT).toBe(20);
  });

  it('refuses registration challenges at the account limit and allows one below', async () => {
    const credentials = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        credentialId: Buffer.alloc(16, index + 40),
        transports: ['internal'],
        backupEligible: false,
        rpId: 'app.kilo.ai',
        userHandle: USER_HANDLE,
      }));
    const challengeTx = (count: number) =>
      fakeTx({
        onSelect: statement => {
          if (statement.tables.includes('browser_sessions')) return [liveSessionRow()];
          if (statement.tables.includes('passkey_credentials')) return credentials(count);
          return [];
        },
      });
    const input = {
      ceremony: 'registration' as const,
      challengeHash: CHALLENGE_HASH,
      rpId: 'app.kilo.ai',
      sessionTokenHash: TOKEN_HASH,
      newUserHandle: USER_HANDLE,
    };

    const atLimit = challengeTx(PASSKEY_ACCOUNT_LIMIT);
    await expect(createChallenge(atLimit.tx, input)).resolves.toEqual({
      outcome: 'limit_reached',
    });

    const belowLimit = challengeTx(PASSKEY_ACCOUNT_LIMIT - 1);
    await expect(createChallenge(belowLimit.tx, input)).resolves.toEqual({
      outcome: 'gate_required',
    });
  });
});

describe('account passkey loader', () => {
  it('reads all account credentials once and excludes other relying parties from step-up', async () => {
    const otherRow = {
      credentialId: Buffer.alloc(16, 31),
      transports: ['usb'],
      backupEligible: false,
      rpId: 'other.example',
      userHandle: USER_HANDLE,
    };
    const { tx, statements } = fakeTx({
      onSelect: statement => (statement.tables.includes('passkey_credentials') ? [otherRow] : []),
    });
    const live = { ...liveSessionRow(), hasHandle: true };
    const result = await createStepUpChallengeForSession(tx, live, {
      challengeHash: CHALLENGE_HASH,
      rpId: 'app.kilo.ai',
    });

    expect(result).toMatchObject({ outcome: 'no_passkey', email: 'operator@example.com' });
    const reads = selects(statements).filter(statement =>
      statement.tables.includes('passkey_credentials')
    );
    expect(reads).toHaveLength(1);
    expect(reads[0]?.keys).toEqual([
      'credentialId',
      'transports',
      'backupEligible',
      'rpId',
      'userHandle',
    ]);
    expect(executes(statements)).toHaveLength(0);
  });
});

describe('gate_passes open session action index', () => {
  it('declares the partial composite btree index on the Drizzle table', () => {
    const config = getTableConfig(gatePasses).indexes.find(
      ({ config }) => config.name === INDEX
    )?.config;
    expect(config).toBeDefined();
    expect(config!.unique).toBe(false);
    expect(config!.method).toBe('btree');
    const columns = config!.columns.map(column => {
      if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
      return column.name;
    });
    expect(columns).toEqual(['browser_session_id', 'account_id', 'action', 'passed_at']);
    expect(new PgDialect().sqlToQuery(config!.where!).sql).toBe(
      "((status = 'open'::uts.gate_pass_status) AND (browser_session_id IS NOT NULL))"
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 133,
      tag: MIGRATION_TAG,
      previousIdx: 132,
      statements: [CREATE_STATEMENT],
    });
  });

  it('builds the index concurrently outside a transaction and records it', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({
      queries,
      statements: [CREATE_STATEMENT],
      migration,
      applied,
    });
    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [CREATE_STATEMENT], [INDEX_QUALIFIED]);
    expect(validRun.queries.some(query => query.values?.includes(INDEX_QUALIFIED))).toBe(true);
    assertMigrationRecorded(validRun.applied, migration);
  });
});
