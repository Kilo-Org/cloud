import type { User } from '@kilocode/db/schema';
import { createCloudAgentControlToken } from './request-control-token';

const mockIssue = jest.fn();
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockIssue(...args),
}));

beforeEach(() => {
  mockIssue.mockReset().mockResolvedValue({ token: 'test-control-token' });
});

it('coalesces concurrent calls only within the same request and authenticated user', async () => {
  const user = { id: 'oauth/user' } as User;
  const headers = new Headers();
  const first = createCloudAgentControlToken(user, headers);
  expect(createCloudAgentControlToken(user, headers)).toBe(first);
  await expect(first).resolves.toBe('test-control-token');
  await createCloudAgentControlToken(user, new Headers());
  await createCloudAgentControlToken({ ...user, id: 'other' }, headers);
  expect(mockIssue).toHaveBeenCalledTimes(3);
});

it('does not cache without request headers, or cache a failure', async () => {
  const user = { id: 'oauth/user' } as User;
  const headers = new Headers();
  mockIssue.mockRejectedValueOnce(new Error('temporarily unavailable'));
  await expect(createCloudAgentControlToken(user, headers)).rejects.toThrow(
    'temporarily unavailable'
  );
  await createCloudAgentControlToken(user, headers);
  await createCloudAgentControlToken(user);
  await createCloudAgentControlToken(user);
  expect(mockIssue).toHaveBeenCalledTimes(4);
});

it('isolates organizations and token sources while canonicalizing organization case', async () => {
  const user = { id: 'oauth/user' } as User;
  const headers = new Headers();
  const first = createCloudAgentControlToken(user, headers, {
    organizationId: 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D',
    tokenSource: 'cloud-agent',
  });
  expect(
    createCloudAgentControlToken(user, headers, {
      organizationId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      tokenSource: 'cloud-agent',
    })
  ).toBe(first);
  await createCloudAgentControlToken(user, headers, {
    organizationId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    tokenSource: 'other-source',
  });
  await createCloudAgentControlToken(user, headers, {
    organizationId: '11111111-2222-4333-8444-555555555555',
    tokenSource: 'cloud-agent',
  });
  expect(mockIssue).toHaveBeenCalledTimes(3);
  expect(mockIssue.mock.calls.map(([, , options]) => options)).toEqual([
    {
      headers,
      organizationId: 'A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D',
      tokenSource: 'cloud-agent',
    },
    {
      headers,
      organizationId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
      tokenSource: 'other-source',
    },
    {
      headers,
      organizationId: '11111111-2222-4333-8444-555555555555',
      tokenSource: 'cloud-agent',
    },
  ]);
});

it('defaults token source and omits an empty organization', async () => {
  const user = { id: 'oauth/user' } as User;
  const headers = new Headers();
  await createCloudAgentControlToken(user, headers, { organizationId: '' });
  expect(mockIssue).toHaveBeenLastCalledWith(user, 'cloud-agent-next', {
    headers,
    tokenSource: 'cloud-agent',
  });
});
