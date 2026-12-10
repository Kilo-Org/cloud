import { STS_SECRET_CRUD_APPROVE_PATH } from '@kilocode/sts-contracts';

const mockMintAccountToken = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: async () => ({ utsBrowserSession: { handle: 'handle-1' } }),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  browserSessionSetup: () => ({
    client: { mintAccountToken: (...args: unknown[]) => mockMintAccountToken(...args) },
  }),
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  localStsIssuer: () => 'http://localhost:8830',
  stsServiceToken: async () => 'workload-token',
  stsServiceTokenFrom: async () => 'workload-token',
}));

import {
  StsConfirmationExpiredError,
  StsStaffStepUpRequiredError,
  callStsSecretCrud,
} from './sts-secret-crud-client';

const approve = (approval: boolean) =>
  callStsSecretCrud(
    STS_SECRET_CRUD_APPROVE_PATH,
    { requestId: 'request-1', approvalNonce: 'nonce-1' },
    { approval, confirmationCode: approval ? 'code-1' : undefined }
  );

describe('callStsSecretCrud staff token mint failures', () => {
  beforeEach(() => mockMintAccountToken.mockReset());

  test('an approval mint refused on a live session means the confirmation expired', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(true)).rejects.toBeInstanceOf(StsConfirmationExpiredError);
  });

  test('a base-scope mint refused on a live session still asks for re-authentication', async () => {
    mockMintAccountToken.mockResolvedValue({
      kind: 'failed',
      error: 'insufficient_user_authentication',
    });
    await expect(approve(false)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
  });

  test('an ended session asks for re-authentication, even on an approval', async () => {
    mockMintAccountToken.mockResolvedValue({ kind: 'invalid_session' });
    await expect(approve(true)).rejects.toBeInstanceOf(StsStaffStepUpRequiredError);
  });
});
