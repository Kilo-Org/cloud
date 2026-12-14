import jwt from 'jsonwebtoken';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { mintCodeReviewWorkflowToken, mintRetryWorkflowToken } from './workflow-token';

const issuance = { enabled: true };
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  isResourceTokenIssuanceEnabled: () => issuance.enabled,
}));

beforeEach(() => {
  issuance.enabled = true;
});

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';

function decodeClaims(token: string): jwt.JwtPayload {
  const claims = jwt.decode(token);
  if (typeof claims !== 'object' || claims === null) {
    throw new Error('expected JWT claims');
  }
  return claims;
}

test('mints a one-hour token with the dispatch claim set for an organization', async () => {
  const user = await insertTestUser({ api_token_pepper: 'pepper-1' });

  const claims = decodeClaims(
    await mintCodeReviewWorkflowToken(user, {
      type: 'org',
      id: ORGANIZATION_ID,
      userId: user.id,
    })
  );

  expect(claims).toMatchObject({
    aud: 'cloud-agent-next',
    kiloUserId: user.id,
    organizationId: ORGANIZATION_ID,
    tokenSource: 'code-review',
    botId: 'reviewer',
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
  expect((claims.exp ?? 0) - (claims.iat ?? 0)).toBe(3600);
});

test('mints a personal token without an organization claim', async () => {
  const user = await insertTestUser({ api_token_pepper: 'pepper-2' });

  const claims = decodeClaims(
    await mintCodeReviewWorkflowToken(user, { type: 'user', id: user.id, userId: user.id })
  );

  expect(claims.organizationId).toBeUndefined();
  expect(claims.tokenSource).toBe('code-review');
});

test('mints the retry token for the owner user the review belongs to', async () => {
  const botUser = await insertTestUser({ api_token_pepper: 'pepper-3' });

  const token = await mintRetryWorkflowToken('review-1', {
    type: 'org',
    id: ORGANIZATION_ID,
    userId: botUser.id,
  });
  if (token === null) throw new Error('expected a retry token');

  const claims = decodeClaims(token);

  expect(claims.kiloUserId).toBe(botUser.id);
  expect(claims.organizationId).toBe(ORGANIZATION_ID);
});

test('returns null when the owner user no longer exists', async () => {
  await expect(
    mintRetryWorkflowToken('review-1', {
      type: 'user',
      id: 'deleted-user',
      userId: 'deleted-user',
    })
  ).resolves.toBeNull();
});

test('returns null when the token cannot be minted', async () => {
  // An empty pepper is refused by the signer, so the retry must not get a token.
  const user = await insertTestUser({ api_token_pepper: '' });

  await expect(
    mintRetryWorkflowToken('review-1', { type: 'user', id: user.id, userId: user.id })
  ).resolves.toBeNull();
});
