import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { bitbucket_code_review_grants, platform_integrations } from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { revokeBitbucketCodeReviewGrants } from './code-review-grant';

const mockStsServiceTokenFrom = jest.fn();
const mockWebStsDeployment = jest.fn();
const mockServingEnvironment = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: jest.fn(),
  decodeBrowserSessionCookie: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  isBrowserSessionBindingCurrent: () => true,
  utsBrowserSessionServingEnvironment: (...args: unknown[]) => mockServingEnvironment(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/web-session-revocation', () => ({
  readWebSessionPepper: jest.fn(),
}));
jest.mock('@/lib/internal-api-auth', () => ({
  webStsDeployment: (...args: unknown[]) => mockWebStsDeployment(...args),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: (...args: unknown[]) => mockStsServiceTokenFrom(...args),
}));

const workspaceUuid = 'a07d5c40-2d2d-4e79-a812-6a47824a77d6';

async function enrollGrant() {
  const manager = await insertTestUser();
  const organization = await createTestOrganization('Code Reviewer revoke', manager.id, 0);
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: organization.id,
      owned_by_user_id: null,
      created_by_user_id: manager.id,
      platform: 'bitbucket',
      integration_type: 'workspace_access_token',
      platform_account_id: workspaceUuid,
      platform_account_login: 'acme',
      integration_status: 'active',
    })
    .returning({ id: platform_integrations.id });
  const grantId = crypto.randomUUID();
  await db.insert(bitbucket_code_review_grants).values({
    grant_id: grantId,
    organization_id: organization.id,
    platform_integration_id: integration.id,
    workspace_uuid: workspaceUuid,
    kilo_user_id: manager.id,
  });
  return { grantId, organizationId: organization.id };
}

async function revokedAt(grantId: string) {
  const [row] = await db
    .select({ revokedAt: bitbucket_code_review_grants.revoked_at })
    .from(bitbucket_code_review_grants)
    .where(eq(bitbucket_code_review_grants.grant_id, grantId));
  return row?.revokedAt ?? null;
}

beforeEach(() => {
  mockServingEnvironment.mockReturnValue('development');
  mockWebStsDeployment.mockResolvedValue({
    environment: 'development',
    issuer: LOCAL_STS_ISSUER,
    origin: 'http://127.0.0.1:3000',
  });
  mockStsServiceTokenFrom.mockResolvedValue('fixture-sts-workflow-mint-token');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

it('retires the enrolled grant with the STS workflow-mint token at the exact grant and org', async () => {
  const { grantId, organizationId } = await enrollGrant();
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 204 }));

  await revokeBitbucketCodeReviewGrants(organizationId);

  expect(mockStsServiceTokenFrom).toHaveBeenCalledWith(LOCAL_STS_ISSUER, {
    audience: 'uts',
    scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [revokeUrl, init] = fetchMock.mock.calls[0]!;
  expect(String(revokeUrl)).toEqual(
    new URL(UTS_BITBUCKET_CODE_REVIEW_GRANT_REVOKE_PATH, UTS_ENDPOINTS.development.issuer).href
  );
  expect(init).toEqual(
    expect.objectContaining({
      method: 'POST',
      headers: {
        Authorization: 'Bearer fixture-sts-workflow-mint-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ grant_id: grantId, org: organizationId }),
      cache: 'no-store',
      redirect: 'error',
    })
  );
  expect(await revokedAt(grantId)).toEqual(expect.any(String));
});

it.each([200, 403, 500])(
  'keeps the binding retryable and throws when UTS answers %i instead of 204',
  async status => {
    const { grantId, organizationId } = await enrollGrant();
    jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status }));

    await expect(revokeBitbucketCodeReviewGrants(organizationId)).rejects.toThrow(
      'Bitbucket Code Reviewer authorization unavailable'
    );
    expect(await revokedAt(grantId)).toBeNull();
  }
);

it('throws and sends nothing when the deployment has no UTS connection', async () => {
  const { grantId, organizationId } = await enrollGrant();
  mockWebStsDeployment.mockResolvedValue(null);
  const fetchMock = jest.spyOn(globalThis, 'fetch');

  await expect(revokeBitbucketCodeReviewGrants(organizationId)).rejects.toThrow(
    'Bitbucket Code Reviewer authorization unavailable'
  );
  expect(fetchMock).not.toHaveBeenCalled();
  expect(await revokedAt(grantId)).toBeNull();
});
