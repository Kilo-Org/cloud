import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { expect, it, vi } from 'vitest';

import { currentAuthEpoch } from './auth-epoch';
import { createMobileUtsTrpcLink } from './uts-trpc';

const deps = vi.hoisted(() => ({
  fetch: vi.fn(),
  mobileAccessToken: vi.fn(),
}));
vi.mock('./uts-session', () => ({ mobileAccessToken: deps.mobileAccessToken }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));

it('mints canonical org-bound tokens on unbatched single requests and never batches them with personal or other-org calls', async () => {
  const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockImplementation(async (input: string) => {
    await Promise.resolve();
    const isBatch = input.includes('?batch=1');
    return Response.json(isBatch ? [{ result: { data: {} } }] : { result: { data: {} } });
  });
  deps.mobileAccessToken.mockImplementation(async (...args: unknown[]) => {
    await Promise.resolve();
    const options = args[3] as { organizationId?: string } | undefined;
    return options?.organizationId ? `org-token-${options.organizationId}` : 'personal-token';
  });
  const epoch = currentAuthEpoch();
  const context = { mobileAuthEpoch: epoch };

  await Promise.all([
    client.cloudAgentNext.getSession.query({ cloudAgentSessionId: 'session-p' }, { context }),
    client.organizations.cloudAgentNext.getSandboxSelectionOptions.query(
      { organizationId: orgA.toUpperCase() },
      { context }
    ),
    client.organizations.cloudAgentNext.getSandboxSelectionOptions.query(
      { organizationId: orgB },
      { context }
    ),
    client.organizations.cloudAgentNext.getSessionMessagesPage.query(
      {
        organizationId: orgA.toUpperCase(),
        sessionId: 'session-1',
        kiloSessionId: 'kilo-1',
      },
      { context }
    ),
    client.organizations.cloudAgentNext.getSessionToolPartDetail.query(
      {
        organizationId: orgA,
        sessionId: 'session-1',
        kiloSessionId: 'kilo-1',
        messageId: 'msg-1',
        partId: 'part-1',
      },
      { context }
    ),
    client.organizations.reviewAgent.saveReviewConfig.mutate(
      {
        organizationId: orgA.toUpperCase(),
        reviewStyle: 'balanced',
        focusAreas: [],
        modelSlug: 'anthropic/claude-sonnet-4',
        sandboxAllocation: 'aws-ec2-8g',
      },
      { context }
    ),
    client.organizations.reviewAgent.patchReviewConfig.mutate(
      {
        organizationId: orgA,
        platform: 'github',
        sandboxAllocation: 'aws-ec2-8g',
      },
      { context }
    ),
  ]);

  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.read',
    'http://localhost:3000',
    epoch
  );
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.read',
    'http://localhost:3000',
    epoch,
    { organizationId: orgA }
  );
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.sessions.read',
    'http://localhost:3000',
    epoch,
    { organizationId: orgB }
  );
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:cloud-agent.org-session-history.hydrate',
    'http://localhost:3000',
    epoch,
    { organizationId: orgA }
  );
  expect(deps.mobileAccessToken).toHaveBeenCalledWith(
    'kilo-api:code-reviews.write',
    'http://localhost:3000',
    epoch,
    { organizationId: orgA }
  );

  expect(deps.fetch).toHaveBeenCalledTimes(7);
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.getSandboxSelectionOptions',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgA}` }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.getSandboxSelectionOptions',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgB}` }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.getSessionMessagesPage',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgA}` }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.getSessionToolPartDetail',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgA}` }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.reviewAgent.saveReviewConfig',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgA}` }),
    })
  );
  expect(deps.fetch).toHaveBeenCalledWith(
    'http://localhost:3000/api/trpc/organizations.reviewAgent.patchReviewConfig',
    expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ Authorization: `Bearer org-token-${orgA}` }),
    })
  );
});

it('fails closed with invalid_request when an org-bound procedure receives a non-UUID organizationId', async () => {
  const client = createTRPCClient<MobileRouter>({
    links: [createMobileUtsTrpcLink(deps.fetch, new Set())],
  });
  deps.fetch.mockClear();
  deps.mobileAccessToken.mockClear();
  const epoch = currentAuthEpoch();

  await expect(
    client.organizations.cloudAgentNext.getSandboxSelectionOptions.query(
      { organizationId: 'not-a-uuid' },
      { context: { mobileAuthEpoch: epoch } }
    )
  ).rejects.toThrow();

  expect(deps.mobileAccessToken).not.toHaveBeenCalled();
  expect(deps.fetch).not.toHaveBeenCalled();
});
