import { UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/uts-contracts';
import { createUtsCredentialRecoveryOperator } from './credential-recovery-operator';

const ISSUER = 'https://uts.example.test';
const SUBJECT = 'user-1';
const OPERATION = '00000000-0000-4000-8000-000000000001';

function operatorWith(fetchImpl: typeof fetch, mintServiceToken = async () => 'sts-web-token') {
  return createUtsCredentialRecoveryOperator({ issuer: ISSUER, mintServiceToken, fetchImpl });
}

function fetchImplFor(response: Response) {
  return jest.fn(async () => response) as unknown as typeof fetch;
}

test('sends both credentials and the exact request body', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = jest.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json({ subject: SUBJECT, replayed: false });
  }) as unknown as typeof fetch;

  const result = await operatorWith(fetchImpl).clearCredentialRecovery({
    subject: SUBJECT,
    sourceVersion: 7,
    operationId: OPERATION,
    staffAccessToken: 'staff-uts-token',
  });

  expect(result).toEqual({
    outcome: 'cleared',
    answer: { subject: SUBJECT, replayed: false },
  });
  const [call] = calls;
  expect(call?.url).toBe(`${ISSUER}/internal/recovery/clear`);
  expect(call?.init.headers).toMatchObject({
    authorization: 'Bearer sts-web-token',
    [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer staff-uts-token',
    'content-type': 'application/json',
  });
  expect(typeof call?.init.body).toBe('string');
  expect(JSON.parse(typeof call?.init.body === 'string' ? call.init.body : '')).toEqual({
    subject: SUBJECT,
    source_version: 7,
    operation_id: OPERATION,
  });
});

test('preserves the block floor retry_after_seconds instead of falling back to the default', async () => {
  const fetchImpl = fetchImplFor(
    Response.json({ error: 'block_too_recent', retry_after_seconds: 42 }, { status: 409 })
  );

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'block_too_recent', retryAfterSeconds: 42 });
});

test('uses the 60-second floor when the refusal names no wait', async () => {
  const fetchImpl = fetchImplFor(Response.json({ error: 'block_too_recent' }, { status: 409 }));

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'block_too_recent', retryAfterSeconds: 60 });
});

test('answers a named refusal with its status', async () => {
  const fetchImpl = fetchImplFor(Response.json({ error: 'stale_version' }, { status: 409 }));

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'refused', error: 'stale_version', httpStatus: 409 });
});

test('answers a 503 with its error code as unavailable, never the floor', async () => {
  const fetchImpl = fetchImplFor(
    Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
  );

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'unavailable', error: 'temporarily_unavailable' });
});

test('keeps a non-refusal status with an error code as unavailable', async () => {
  const fetchImpl = fetchImplFor(Response.json({ error: 'internal_error' }, { status: 500 }));

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'unavailable', error: 'internal_error' });
});

test('maps a malformed refusal body to the refused fallback', async () => {
  const fetchImpl = fetchImplFor(Response.json({ error: 'Bad Code!' }, { status: 400 }));

  await expect(
    operatorWith(fetchImpl).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'refused', error: 'refused', httpStatus: 400 });
});

test('answers a failed mint and a transport failure as unavailable without a false clear', async () => {
  const fetchImpl = fetchImplFor(Response.json({ subject: SUBJECT, replayed: false }));
  await expect(
    operatorWith(fetchImpl, async () => {
      throw new Error('STS mint failed');
    }).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'unavailable', error: 'mint' });
  expect(fetchImpl).not.toHaveBeenCalled();

  await expect(
    operatorWith(
      jest.fn(async () => {
        throw new Error('connection reset');
      }) as unknown as typeof fetch
    ).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'unavailable', error: 'transport' });
});

test('answers a malformed or mismatched success as unavailable', async () => {
  await expect(
    operatorWith(
      fetchImplFor(Response.json({ subject: 'other', replayed: false }))
    ).clearCredentialRecovery({
      subject: SUBJECT,
      sourceVersion: 7,
      operationId: OPERATION,
      staffAccessToken: 'staff-uts-token',
    })
  ).resolves.toEqual({ outcome: 'unavailable', error: 'unconfirmed' });
});
