import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AuthorityHoldStateSchema,
  type AuthorityHoldPrepare,
  type AccountImportRequest,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
} from '@kilocode/uts-contracts';
import { isLoopbackHost } from './connection';

const base = new URL(process.env.UTS_E2E_BASE_URL ?? '');
assert(
  base.protocol === 'http:' && base.origin + '/' === base.href && isLoopbackHost(base),
  'UTS_E2E_BASE_URL must be a loopback HTTP origin'
);

async function post(
  route: string,
  body: unknown,
  scope: string = UTS_AUTHORITY_SCOPE,
  workload = 'web'
) {
  const response = await fetch(new URL(route, base), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer uts-dev-sts:${workload}:${scope}`,
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  const payload: unknown = await response.json();
  return { status: response.status, payload, retryAfter: response.headers.get('Retry-After') };
}

const subject = `authority-hold-e2e:${randomUUID()}`;
const snapshot: AccountImportRequest = {
  app_user_id: subject,
  primary_email: `${randomUUID()}@example.test`,
  status: 'active',
  verified_identities: [
    {
      provider: 'google',
      provider_subject: randomUUID(),
      verified_email: null,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ],
  sso_authority: null,
  passkeys: [],
  source_version: 8,
};
const mutation_digest = 'a'.repeat(64);
const email = {
  operation_id: randomUUID(),
  subject,
  actor: 'system:e2e',
  source_version: 9,
  primary_email: `${randomUUID()}@example.test`,
};
const second = {
  ...email,
  operation_id: randomUUID(),
  source_version: 10,
  primary_email: `${randomUUID()}@example.test`,
};
const batch = {
  intent_id: randomUUID(),
  subject,
  predecessor_version: 8,
  mutation_digest,
  effects: [
    { kind: 'email', body: email },
    { kind: 'email', body: second },
  ],
} satisfies AuthorityHoldPrepare;
const hold = UTS_AUTHORITY_HOLD_PATH_PREFIX;
const emailPath = `${UTS_AUTHORITY_PATH_PREFIX}email`;
assert.equal((await post(`${hold}prepare`, batch, UTS_ACCOUNT_IMPORT_SCOPE)).status, 403);
assert.equal((await post(`${hold}prepare`, batch, UTS_AUTHORITY_SCOPE, 'o11y')).status, 403);
assert.equal((await post(UTS_ACCOUNT_IMPORT_PATH, snapshot, UTS_ACCOUNT_IMPORT_SCOPE)).status, 200);
const prepared = await post(`${hold}prepare`, batch);
assert.equal(prepared.status, 200);
const accepted = AuthorityHoldStateSchema.parse(prepared.payload);
assert.equal(accepted.outcome, 'prepared');
const reference = { intent_id: batch.intent_id, subject, batch_digest: accepted.batch_digest };
assert.equal((await post(UTS_ACCOUNT_IMPORT_PATH, snapshot, UTS_ACCOUNT_IMPORT_SCOPE)).status, 503);
assert.equal((await post(`${hold}commit`, reference)).status, 409);
assert.equal((await post(emailPath, second)).status, 503);
assert.equal(
  (await post(emailPath, { ...email, primary_email: 'different@example.test' })).status,
  400
);
assert.equal((await post(emailPath, email)).status, 200);
assert.equal((await post(`${hold}abort`, reference)).status, 409);
assert.equal((await post(emailPath, email)).status, 200);
assert.deepEqual(AuthorityHoldStateSchema.parse((await post(`${hold}status`, reference)).payload), {
  ...accepted,
  applied_count: 1,
});
assert.equal((await post(emailPath, second)).status, 200);
assert.equal((await post(UTS_ACCOUNT_IMPORT_PATH, snapshot, UTS_ACCOUNT_IMPORT_SCOPE)).status, 503);
const committed = await post(`${hold}commit`, reference);
assert.equal(committed.status, 200);
assert.deepEqual(AuthorityHoldStateSchema.parse(committed.payload), {
  ...accepted,
  outcome: 'committed',
  applied_count: 2,
});
assert.deepEqual(await post(`${hold}prepare`, batch), committed);
assert.deepEqual(await post(`${hold}commit`, reference), committed);
assert.equal((await post(UTS_ACCOUNT_IMPORT_PATH, snapshot, UTS_ACCOUNT_IMPORT_SCOPE)).status, 200);
assert.equal(
  (await post(emailPath, { ...second, operation_id: randomUUID(), source_version: 11 })).status,
  503
);
console.log(
  'PASS exact authority hold preparation, receipt ordering, replay, and admission release over HTTP'
);

const mailboxSubject = `authority-hold-e2e:${randomUUID()}`;
const mailbox = `${randomUUID()}@example.test`;
const mailboxSnapshot: AccountImportRequest = {
  ...snapshot,
  app_user_id: mailboxSubject,
  primary_email: mailbox,
  verified_identities: [
    {
      provider: 'email',
      provider_subject: mailbox,
      verified_email: mailbox,
      workos_connection_id: null,
      linked_at: '2025-01-02T03:04:05Z',
    },
  ],
};
const mailboxChange = { ...email, operation_id: randomUUID(), subject: mailboxSubject };
const mailboxBatch = {
  ...batch,
  intent_id: randomUUID(),
  subject: mailboxSubject,
  effects: [{ kind: 'email', body: mailboxChange }],
} satisfies AuthorityHoldPrepare;
assert.equal(
  (await post(UTS_ACCOUNT_IMPORT_PATH, mailboxSnapshot, UTS_ACCOUNT_IMPORT_SCOPE)).status,
  200
);
const preparedMailbox = await post(`${hold}prepare`, mailboxBatch);
assert.equal(preparedMailbox.status, 200);
const mailboxHold = AuthorityHoldStateSchema.parse(preparedMailbox.payload);
assert.equal(mailboxHold.outcome, 'prepared');
const mailboxRef = {
  intent_id: mailboxBatch.intent_id,
  subject: mailboxSubject,
  batch_digest: mailboxHold.batch_digest,
};
const recovery = {
  status: 409,
  retryAfter: null,
  payload: {
    outcome: 'refused',
    error: 'credential_recovery_required',
    operation_id: mailboxChange.operation_id,
  },
};
let mailboxReceipt = await post(emailPath, mailboxChange);
for (
  let attempt = 0;
  mailboxReceipt.status === 503 && mailboxReceipt.retryAfter === '2' && attempt < 6;
  attempt += 1
) {
  await delay(2000);
  mailboxReceipt = await post(emailPath, mailboxChange);
}
assert.deepEqual(mailboxReceipt, recovery);
assert.deepEqual(await post(emailPath, mailboxChange), recovery);
const resolvedMailbox = await post(`${hold}commit`, mailboxRef);
assert.equal(resolvedMailbox.status, 200);
assert.deepEqual(AuthorityHoldStateSchema.parse(resolvedMailbox.payload), {
  ...mailboxHold,
  outcome: 'committed',
  applied_count: 1,
});
console.log('PASS held verified mailbox recovery receipt and replay over HTTP');
