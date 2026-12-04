import { describe, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';

const shared = { enabled: true, family: '' };
const originalEnv = process.env;
beforeEach(() => {
  process.env = { ...originalEnv, NEXTAUTH_SECRET: 'service-control-test-secret' };
  shared.enabled = true;
  shared.family = '';
});
afterEach(() => {
  process.env = originalEnv;
});
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isResourceTokenIssuanceEnabled: (family: string) =>
    shared.enabled && (!shared.family || shared.family === family),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));

import {
  generateCloudAgentWorkflowToken,
  generateWorkflowGatewayToken,
} from '@/lib/auth/kilo-token-signing';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('workflow service control tokens', () => {
  test('uses bounded modern gateway workflow owner claims', async () => {
    const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
    const token = await generateWorkflowGatewayToken(user, {
      organizationId: 'organization-id',
      tokenSource: 'reviewer',
    });
    const claims = jwt.verify(token, 'service-control-test-secret') as jwt.JwtPayload;

    expect(claims).toMatchObject({
      aud: 'kilo-gateway',
      kiloUserId: user.id,
      apiTokenPepper: 'workflow-pepper',
      organizationId: 'organization-id',
      tokenSource: 'reviewer',
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
    });
    expect(claims).not.toHaveProperty('runtimeAdmission');
    expect(claims.exp! - claims.iat!).toBe(60 * 60);
  });

  test('uses bounded modern automation admission', async () => {
    const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
    const token = await generateCloudAgentWorkflowToken(user, {
      expiresIn: 300,
      tokenSource: 'reviewer',
      botId: 'reviewer',
    });
    const claims = jwt.verify(token, 'service-control-test-secret') as jwt.JwtPayload;
    expect(claims).toMatchObject({
      aud: 'cloud-agent-next',
      tokenPurpose: 'internal-service',
      credentialExchange: false,
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: user.id,
        authorizationPepper: 'workflow-pepper',
      },
    });
    expect(claims.exp! - claims.iat!).toBe(300);
  });

  test('caps modern workflow admission to one hour', async () => {
    const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
    const token = await generateCloudAgentWorkflowToken(user, {
      expiresIn: 5 * 365 * 24 * 60 * 60,
      tokenSource: 'reviewer',
    });
    const claims = jwt.decode(token) as jwt.JwtPayload;

    expect(claims.exp! - claims.iat!).toBe(60 * 60);
  });

  test.each([undefined, ''])(
    'rejects an absent or empty authorization pepper: %s',
    async api_token_pepper => {
      const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
      const authorizationUser = defineTestUser({ api_token_pepper });

      await expect(
        generateCloudAgentWorkflowToken(user, {
          expiresIn: 300,
          tokenSource: 'reviewer',
          authorizationUser,
        })
      ).rejects.toThrow('current authorization pepper');
    }
  );

  test('preserves the legacy workflow token shape when shared issuance is disabled', async () => {
    shared.enabled = false;
    const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
    const token = await generateCloudAgentWorkflowToken(user, {
      expiresIn: 300,
      tokenSource: 'reviewer',
      botId: 'reviewer',
    });
    const claims = jwt.verify(token, 'service-control-test-secret') as jwt.JwtPayload;
    expect(claims).toMatchObject({
      kiloUserId: user.id,
      tokenSource: 'reviewer',
      botId: 'reviewer',
    });
    expect(claims).not.toHaveProperty('tokenPurpose');
    expect(claims.exp! - claims.iat!).toBe(300);
  });
});

test.each(['cloud-agent-next', 'workflow-gateway'])(
  'only enables the selected workflow family %s',
  async family => {
    shared.family = family;
    const user = defineTestUser({ api_token_pepper: 'workflow-pepper' });
    const cloud = jwt.decode(
      await generateCloudAgentWorkflowToken(user, {
        expiresIn: 300,
        tokenSource: 'reviewer',
      })
    ) as jwt.JwtPayload;
    const gateway = jwt.decode(
      await generateWorkflowGatewayToken(user, {
        tokenSource: 'reviewer',
      })
    ) as jwt.JwtPayload;
    expect(cloud.tokenPurpose).toBe(family === 'cloud-agent-next' ? 'internal-service' : undefined);
    expect(gateway.tokenPurpose).toBe(
      family === 'workflow-gateway' ? 'delegated-workload' : undefined
    );
    expect(cloud.exp! - cloud.iat!).toBe(300);
    if (family === 'cloud-agent-next') expect(gateway).not.toHaveProperty('aud');
  }
);

test.each([undefined, ''])(
  'rejects absent or empty workflow user peppers: %s',
  async api_token_pepper => {
    const user = defineTestUser({ api_token_pepper });
    await expect(generateWorkflowGatewayToken(user, { tokenSource: 'reviewer' })).rejects.toThrow(
      'current user pepper'
    );
    await expect(
      generateCloudAgentWorkflowToken(user, { tokenSource: 'reviewer', expiresIn: 300 })
    ).rejects.toThrow('current user pepper');
  }
);
