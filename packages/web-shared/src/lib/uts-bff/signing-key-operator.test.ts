import { UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/uts-contracts';
import * as authorityError from './authority-error';
import { classifyAuthorityRefusal, utsAuthorityErrorCode, utsErrorCodeOr } from './authority-error';
import { createUtsSigningKeyOperator } from './signing-key-operator';

jest.mock('./authority-error', () => {
  const actual = jest.requireActual<typeof authorityError>('./authority-error');
  return { ...actual, readAuthorityRefusal: jest.fn(actual.readAuthorityRefusal) };
});

const KID = `uts-token-03-${'A'.repeat(43)}`;
const ISSUER = 'https://uts.example.test';
const REVOKE_UNTIL = 4_102_444_800_000;

test('the shared authority grammar keeps only stable lowercase snake_case codes', () => {
  expect(utsAuthorityErrorCode({ error: 'staff_required' })).toBe('staff_required');
  expect(utsAuthorityErrorCode({ error: 'Bad Code!' })).toBeNull();
  expect(utsAuthorityErrorCode({ error: 'a'.repeat(65) })).toBeNull();
  expect(utsAuthorityErrorCode({ error: 7 })).toBeNull();
  expect(utsErrorCodeOr('temporarily_unavailable', 'unrecognized')).toBe('temporarily_unavailable');
  expect(utsErrorCodeOr('Bad Code!', 'unrecognized')).toBe('unrecognized');
  expect(utsErrorCodeOr(null, 'unrecognized')).toBe('unrecognized');
});

test('the shared refusal classifier honors each route refusal status set', () => {
  const signingKeyStatuses = new Set([400, 401, 403, 404]);
  const recoveryStatuses = new Set([400, 401, 403, 404, 409]);
  const body = { error: 'stale_version' };

  expect(classifyAuthorityRefusal(409, signingKeyStatuses, body)).toEqual({ refused: false });
  expect(classifyAuthorityRefusal(409, recoveryStatuses, body)).toEqual({
    refused: true,
    error: 'stale_version',
  });
  expect(classifyAuthorityRefusal(503, signingKeyStatuses, body)).toEqual({ refused: false });
  expect(classifyAuthorityRefusal(403, signingKeyStatuses, { error: 'Bad Code!' })).toEqual({
    refused: true,
    error: 'refused',
  });
});

function operatorWith(fetchImpl: typeof fetch, mintServiceToken = async () => 'sts-web-token') {
  return createUtsSigningKeyOperator({ issuer: ISSUER, mintServiceToken, fetchImpl });
}

test('sends both credentials and only the kid, and answers the confirmed removal', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = jest.fn(async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json({ kid: KID, signer: 3, revokeUntil: REVOKE_UNTIL });
  }) as unknown as typeof fetch;

  const result = await operatorWith(fetchImpl).revokeKid({
    kid: KID,
    staffAccessToken: 'staff-uts-token',
  });

  expect(result).toEqual({
    outcome: 'revoked',
    answer: { kid: KID, signer: 3, revokeUntil: REVOKE_UNTIL },
  });
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url).toBe(`${ISSUER}/internal/keys/revoke-kid`);
  expect(call?.init.method).toBe('POST');
  expect(call?.init.headers).toMatchObject({
    authorization: 'Bearer sts-web-token',
    [UTS_STAFF_AUTHORIZATION_HEADER]: 'Bearer staff-uts-token',
    'content-type': 'application/json',
  });
  const body: unknown = call?.init.body;
  if (typeof body !== 'string') throw new Error('expected a JSON string body');
  expect(JSON.parse(body)).toEqual({ kid: KID });
});

test('answers a 403 refusal with its exact error code', async () => {
  const fetchImpl = jest.fn(async () =>
    Response.json({ error: 'staff_required' }, { status: 403 })
  ) as unknown as typeof fetch;
  const classify = authorityError.readAuthorityRefusal as jest.MockedFunction<
    typeof authorityError.readAuthorityRefusal
  >;
  classify.mockClear();

  await expect(
    operatorWith(fetchImpl).revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'refused', error: 'staff_required', httpStatus: 403 });
  expect(classify).toHaveBeenCalledWith(expect.any(Response), new Set([400, 401, 403, 404]));
});

test('keeps a 409 outside the signing-key refusal set as unavailable', async () => {
  const fetchImpl = jest.fn(async () =>
    Response.json({ error: 'stale_version' }, { status: 409 })
  ) as unknown as typeof fetch;

  await expect(
    operatorWith(fetchImpl).revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'unavailable' });
});

test('maps a malformed refusal body to the refused fallback', async () => {
  const fetchImpl = jest.fn(async () =>
    Response.json({ error: 'Not A Code' }, { status: 403 })
  ) as unknown as typeof fetch;

  await expect(
    operatorWith(fetchImpl).revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'refused', error: 'refused', httpStatus: 403 });
});

test.each([
  [
    'a 503 answer',
    async () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }),
  ],
  [
    'a network failure',
    async () => {
      throw new Error('connection reset');
    },
  ],
  ['a malformed success', async () => Response.json({ kid: KID })],
  [
    'a success for another kid',
    async () =>
      Response.json({
        kid: `uts-token-04-${'B'.repeat(43)}`,
        signer: 4,
        revokeUntil: REVOKE_UNTIL,
      }),
  ],
])('answers %s as unavailable, never as a revocation', async (_name, respond) => {
  const fetchImpl = jest.fn(respond) as unknown as typeof fetch;

  await expect(
    operatorWith(fetchImpl).revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'unavailable' });
});

test('answers a failed STS mint as unavailable without calling UTS', async () => {
  const fetchImpl = jest.fn(async () => Response.json({})) as unknown as typeof fetch;
  const operator = operatorWith(fetchImpl, async () => {
    throw new Error('STS mint failed');
  });

  await expect(
    operator.revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'unavailable' });
  expect(fetchImpl).not.toHaveBeenCalled();
});
