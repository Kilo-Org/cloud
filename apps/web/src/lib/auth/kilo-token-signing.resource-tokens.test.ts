import jwt from 'jsonwebtoken';
import type { User } from '@kilocode/db/schema';
import { generateCloudAgentWorkflowToken } from './kilo-token-signing';

it.each([
  [300, 300],
  [7200, 3600],
  [5 * 365 * 24 * 60 * 60, 3600],
] as const)(
  'bounds the Cloud Agent workflow token lifetime to one hour (%s -> %s)',
  async (requestedExpiresIn, expectedLifetime) => {
    const user = { id: 'oauth/cloud-bounded', api_token_pepper: 'cloud-bounded-pepper' } as User;
    const cloud = jwt.decode(
      await generateCloudAgentWorkflowToken(user, {
        organizationId: 'organization-id',
        tokenSource: 'reviewer',
        expiresIn: requestedExpiresIn,
      })
    ) as jwt.JwtPayload;
    expect(cloud.aud).toBe('cloud-agent-next');
    expect(cloud.tokenPurpose).toBe('internal-service');
    expect(cloud.organizationId).toBe('organization-id');
    expect(cloud.exp! - cloud.iat!).toBe(expectedLifetime);
  }
);

it.each([0, -60])('rejects a nonpositive Cloud Agent workflow lifetime: %s', async expiresIn => {
  const user = { id: 'oauth/cloud-nonpositive', api_token_pepper: 'nonpositive-pepper' } as User;
  await expect(
    generateCloudAgentWorkflowToken(user, { tokenSource: 'reviewer', expiresIn })
  ).rejects.toThrow('Workflow control token expiry must be positive');
});
