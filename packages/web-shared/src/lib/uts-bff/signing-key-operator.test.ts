import { UTS_STAFF_AUTHORIZATION_HEADER } from '@kilocode/uts-contracts';
import { createUtsSigningKeyOperator } from './signing-key-operator';

const KID = `uts-token-03-${'A'.repeat(43)}`;
const ISSUER = 'https://uts.example.test';
const REVOKE_UNTIL = 4_102_444_800_000;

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

  await expect(
    operatorWith(fetchImpl).revokeKid({ kid: KID, staffAccessToken: 'staff-uts-token' })
  ).resolves.toEqual({ outcome: 'refused', error: 'staff_required', httpStatus: 403 });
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
