jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  assertSignedOrganizationScope: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => ({
  activateClaudeBillingGrant: jest.fn(),
}));
jest.mock('@/lib/claude-billing/pending', () => ({
  consumeClaudeBillingPending: jest.fn(),
}));
jest.mock('@/lib/integrations/validate-return-path', () => ({
  validateReturnPath: jest.fn(),
}));
jest.mock('@/lib/claude-billing/protocol', () => {
  class ClaudeBillingExchangeError extends Error {
    constructor(readonly oauthError: string | null) {
      super('Claude billing exchange failed');
    }
  }
  return {
    ClaudeBillingExchangeError,
    exchangeClaudeBillingCode: jest.fn(),
  };
});
jest.mock('@/lib/claude-billing/access', () => ({
  canManageClaudeBillingOrganization: jest.fn(),
}));
jest.mock('@/lib/claude-billing/sso', () => ({
  claudeBillingSsoContext: jest.fn(() => ({})),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import { activateClaudeBillingGrant } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { consumeClaudeBillingPending } from '@/lib/claude-billing/pending';
import { validateReturnPath } from '@/lib/integrations/validate-return-path';
import { exchangeClaudeBillingCode } from '@/lib/claude-billing/protocol';
import { canManageClaudeBillingOrganization } from '@/lib/claude-billing/access';
import {
  claudeBillingPayerStateCacheGeneration,
  readClaudeBillingPayerStateCache,
  resetClaudeBillingPayerStateCacheForTest,
  writeClaudeBillingPayerStateCache,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-cache';
import { GET } from './route';

const USER_ID = '034489e8-19e0-4479-9d69-2edad719e847';

function callback() {
  return GET(
    new NextRequest('https://example.test/claude/billing/callback?state=expected&code=one-use-code')
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  resetClaudeBillingPayerStateCacheForTest();
  jest.mocked(db.transaction).mockImplementation(async work => {
    const tx = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => [{ id: 'connection' }],
          }),
        }),
      }),
      delete: () => ({
        where: async () => undefined,
      }),
    };
    return await work(tx as never);
  });
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
    user: { id: USER_ID },
    authFailedResponse: null,
  } as never);
  jest.mocked(consumeClaudeBillingPending).mockResolvedValue({
    kiloUserId: USER_ID,
    owner: { kind: 'personal', kiloUserId: USER_ID },
    returnPath: '/byok',
    state: 'expected',
    codeVerifier: 'verifier',
    userProfileId: 'uprof_owner',
    connectionVersion: '2026-01-01T00:00:00.000Z',
  });
  jest.mocked(validateReturnPath).mockImplementation(path => path);
  jest.mocked(exchangeClaudeBillingCode).mockResolvedValue('ocon_new');
  jest.mocked(activateClaudeBillingGrant).mockResolvedValue(undefined);
  jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(true);
});

describe('GET /claude/billing/callback', () => {
  it('clears cached payer state for every grantee that shares the updated connection', async () => {
    const generation = claudeBillingPayerStateCacheGeneration();
    writeClaudeBillingPayerStateCache(`user:${USER_ID}`, null, generation);
    writeClaudeBillingPayerStateCache('user:other-grantee', null, generation);

    const response = await callback();

    expect(response.headers.get('location')).toContain('claude_billing=connected');
    expect(readClaudeBillingPayerStateCache(`user:${USER_ID}`)).toBeUndefined();
    expect(readClaudeBillingPayerStateCache('user:other-grantee')).toBeUndefined();
  });
});
