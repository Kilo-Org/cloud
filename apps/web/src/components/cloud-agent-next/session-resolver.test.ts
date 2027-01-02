import { createWebSessionResolver } from './session-resolver';
import type { KiloSessionId } from '@kilocode/cloud-agent-sdk';
import { QueryClient } from '@tanstack/react-query';
import { createTRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { activeSessionsForResolution } from './active-sessions-query';

const kiloSessionId = 'ses_12345678901234567890123456' as KiloSessionId;
const cloudAgentSessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
const organizationId = '3f1c7a58-6a5d-4b0f-9c1e-5e9f0b2a7d41';

function fixture() {
  const readCachedCloudSessionId = jest.fn<string | null, [KiloSessionId]>(() => null);
  const readCachedActiveSessions = jest.fn((): { id: string }[] => []);
  const getSession = jest.fn(async () => ({ cloud_agent_session_id: null as string | null }));
  const listActiveSessions = jest.fn(async () => ({ sessions: [] as { id: string }[] }));
  const resolve = createWebSessionResolver({
    readCachedCloudSessionId,
    readCachedActiveSessions,
    getSession,
    listActiveSessions,
  });
  return {
    resolve,
    readCachedCloudSessionId,
    readCachedActiveSessions,
    getSession,
    listActiveSessions,
  };
}

describe('web session resolution', () => {
  it('opens a known Cloud chat without redundant identity or CLI-presence requests', async () => {
    const f = fixture();
    f.readCachedCloudSessionId.mockReturnValue(cloudAgentSessionId);
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({
      type: 'cloud-agent',
      kiloSessionId,
      cloudAgentSessionId,
    });
    expect(f.getSession).not.toHaveBeenCalled();
    expect(f.listActiveSessions).not.toHaveBeenCalled();
  });

  it('resolves an unknown Cloud chat without consulting CLI presence', async () => {
    const f = fixture();
    f.getSession.mockResolvedValue({ cloud_agent_session_id: cloudAgentSessionId });
    await expect(f.resolve(kiloSessionId)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId,
    });
    expect(f.listActiveSessions).not.toHaveBeenCalled();
  });

  it('uses cached live CLI presence without waiting for the database', async () => {
    const f = fixture();
    f.readCachedActiveSessions.mockReturnValue([{ id: kiloSessionId }]);
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({ type: 'remote', kiloSessionId });
    expect(f.getSession).not.toHaveBeenCalled();
    expect(f.listActiveSessions).not.toHaveBeenCalled();
  });

  it('still discovers a live CLI session when it is not cached', async () => {
    const f = fixture();
    f.listActiveSessions.mockResolvedValue({ sessions: [{ id: kiloSessionId }] });
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({ type: 'remote', kiloSessionId });
  });

  it.each([
    {
      scenario: 'unresolved organization',
      organizationId,
      tenant: undefined,
      transport: 'read-only',
      listed: false,
    },
    {
      scenario: 'confirmed legacy organization',
      organizationId,
      tenant: organizationId,
      transport: 'remote',
      listed: true,
    },
    {
      scenario: 'personal',
      organizationId: undefined,
      tenant: undefined,
      transport: 'remote',
      listed: true,
    },
  ] as const)(
    'resolves an uncached stored CLI session without widening its scope ($scenario)',
    async ({ organizationId, tenant, transport, listed }) => {
      const requests: { path: string; input: unknown }[] = [];
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const client = createTRPCClient<RootRouter>({
        links: [
          () =>
            ({ op }) =>
              observable(observer => {
                requests.push({ path: op.path, input: op.input });
                const data =
                  op.path === 'cliSessionsV2.get'
                    ? { cloud_agent_session_id: null }
                    : { sessions: [{ id: kiloSessionId }] };
                observer.next({ result: { data } });
                observer.complete();
              }),
        ],
      });
      const trpc = createTRPCOptionsProxy<RootRouter>({ client, queryClient });
      const resolve = createWebSessionResolver({
        readCachedCloudSessionId: () => null,
        getSession: id => client.cliSessionsV2.get.query({ session_id: id }),
        ...activeSessionsForResolution(trpc, queryClient, organizationId, () => tenant),
      });
      try {
        await expect(resolve(kiloSessionId)).resolves.toEqual({ type: transport, kiloSessionId });
        expect(requests).toEqual([
          { path: 'cliSessionsV2.get', input: { session_id: kiloSessionId } },
          ...(listed
            ? [
                {
                  path: 'activeSessions.list',
                  input: tenant ? { organizationId: tenant } : undefined,
                },
              ]
            : []),
        ]);
      } finally {
        queryClient.clear();
      }
    }
  );

  it('does not treat an empty cached identity as a cloud transport', async () => {
    const f = fixture();
    f.readCachedCloudSessionId.mockReturnValue('');
    f.getSession.mockResolvedValue({ cloud_agent_session_id: cloudAgentSessionId });
    await expect(f.resolve(kiloSessionId)).resolves.toMatchObject({
      type: 'cloud-agent',
      cloudAgentSessionId,
    });
    expect(f.getSession).toHaveBeenCalledWith(kiloSessionId);
  });

  it('keeps stored history available during presence or identity lookup outages', async () => {
    const f = fixture();
    f.getSession.mockRejectedValue(new Error('offline'));
    f.listActiveSessions.mockRejectedValue(new Error('offline'));
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({ type: 'read-only', kiloSessionId });
  });

  it('accepts a legacy stored cloud agent session id', async () => {
    const f = fixture();
    const legacyId = 'agent_00000000-0000-4000-8000-000000000001';
    f.readCachedCloudSessionId.mockReturnValue(legacyId);
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({
      type: 'cloud-agent',
      kiloSessionId,
      cloudAgentSessionId: legacyId,
    });
  });

  it('rejects a stored cloud agent session id over the 256-character bound', async () => {
    const f = fixture();
    f.readCachedCloudSessionId.mockReturnValue('x'.repeat(257));
    await expect(f.resolve(kiloSessionId)).resolves.toEqual({ type: 'read-only', kiloSessionId });
  });
});
