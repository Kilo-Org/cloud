const mockFindUserById = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: (...args: unknown[]) => mockFindUserById(...args),
}));

jest.mock('@kilocode/web-shared/lib/user/domain-gates', () => ({
  isUserBlacklistedByDomain: jest.fn(async () => false),
}));

jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: jest.fn(() => false),
}));

jest.mock('@kilocode/worker-utils/organization-membership', () => ({
  hasEffectiveOrganizationAccess: jest.fn(async () => true),
}));

jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  admitsInteractiveOrganizationCredential: jest.fn(),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import { getGatewayUserFromAuth, type GatewayBearer } from './gateway-bearer';

const ORG = '11111111-1111-4111-8111-111111111111';
const SUBJECT = 'gateway-sso-user';

const admits = jest.mocked(admitsInteractiveOrganizationCredential);

function organizationHeaders(organizationId = ORG): Headers {
  return new Headers({ [ORGANIZATION_ID_HEADER]: organizationId });
}

function interactiveBearer(amr: readonly string[] | undefined = undefined): GatewayBearer {
  return {
    kind: 'uts',
    subject: SUBJECT,
    boundOrganizationId: ORG,
    interactiveSso: { amr },
  };
}

beforeEach(() => {
  admits.mockReset();
  mockFindUserById.mockReset().mockResolvedValue({
    id: SUBJECT,
    google_user_email: 'gateway-sso@example.test',
    is_bot: false,
    blocked_at: null,
    blocked_reason: null,
  });
});

describe('gateway interactive organization SSO', () => {
  test('refuses an interactive token the organization policy does not admit', async () => {
    admits.mockResolvedValue(false);

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer());

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(403);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'access_denied',
    });
    expect(admits).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG,
      amr: undefined,
    });
  });

  test('admits an interactive token the organization policy admits', async () => {
    admits.mockResolvedValue(true);

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer(['sso']));

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth.authFailedResponse).toBeNull();
    expect(admits).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG,
      amr: ['sso'],
    });
  });

  test('keeps a policy read failure retryable', async () => {
    admits.mockRejectedValue(new Error('database unavailable'));

    const auth = await getGatewayUserFromAuth(organizationHeaders(), interactiveBearer());

    expect(auth.user).toBeNull();
    expect(auth.authFailedResponse?.status).toBe(503);
    await expect(auth.authFailedResponse?.json()).resolves.toEqual({
      success: false,
      error: 'temporarily_unavailable',
    });
  });

  test('admits a cloud-agent-next delegation for an SSO-required organization', async () => {
    // The shape `decideGatewayUtsAccess` returns for a renewable runtime delegation: it carries an
    // actor and no `amr`, so the bearer is not an interactive user token and never consults SSO.
    admits.mockResolvedValue(false);

    const auth = await getGatewayUserFromAuth(organizationHeaders(), {
      kind: 'uts',
      subject: SUBJECT,
      boundOrganizationId: ORG,
    });

    expect(auth.user?.id).toBe(SUBJECT);
    expect(auth.authFailedResponse).toBeNull();
    expect(admits).not.toHaveBeenCalled();
  });
});
