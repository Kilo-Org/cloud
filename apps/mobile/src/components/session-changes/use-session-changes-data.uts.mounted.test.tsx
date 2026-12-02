import { QueryClient } from '@tanstack/react-query';
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCClient } from '@trpc/client';
import { createElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

import { useSessionChangesData } from '@/components/session-changes/use-session-changes-data';
import { createMobileUtsTrpcLink } from '@/lib/auth/uts-trpc';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const fetchFixture = vi.hoisted(() => vi.fn());
const webDiff = vi.hoisted(() => ({ reads: 0 }));
const path = 'http://localhost:8821/api/session/ses-1/diff';
const issuer = vi.hoisted(() => ({ usesUts: true }));
vi.mock('@/lib/auth/token-issuer', () => ({
  get MOBILE_USES_UTS() {
    return issuer.usesUts;
  },
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('@/lib/client-metadata', () => ({ buildClientMetadataHeaders: () => ({}) }));
vi.mock('@/lib/auth/uts-session-ingest', () => ({
  mobileSessionIngestDiffCredential: () =>
    Promise.resolve({
      origin: 'http://localhost:8821',
      token: 'fixture-diff',
    }),
}));
vi.mock('expo/fetch', () => ({ fetch: fetchFixture }));
vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => {
    const trpc = createTRPCClient<MobileRouter>({ links: [createMobileUtsTrpcLink()] });
    return {
      cliSessionsV2: {
        get: {
          queryOptions: (input: { session_id: string }) => ({
            queryKey: ['cliSessionsV2', 'get', input],
            queryFn: () =>
              issuer.usesUts
                ? trpc.cliSessionsV2.get.query(input)
                : Promise.resolve({ cloud_agent_session_id: null, organization_id: null }),
            ...(issuer.usesUts
              ? {}
              : { initialData: { cloud_agent_session_id: null, organization_id: null } }),
          }),
        },
        getSessionDiff: {
          queryOptions: (input: { session_id: string }) => ({
            queryKey: ['cliSessionsV2', 'diff', input],
            queryFn: () => {
              webDiff.reads += 1;
              return Promise.resolve({ kind: 'files', files: [{ ...file, file: 'old-web-diff.ts' }] });
            },
          }),
        },
      },
    };
  },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const file = { file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '@@' };

async function renderChanges(awaitData = true) {
  const outcome: { kind: string | undefined; paths: string[] | undefined } = {
    kind: undefined,
    paths: undefined,
  };
  function Probe() {
    const data = useSessionChangesData('ses-1');
    outcome.kind = data.legacyDiffQuery.data?.kind;
    outcome.paths = data.legacyFiles?.map(entry => entry.path);
    return null;
  }
  const rendered = await renderWithProviders(createElement(Probe), {
    queryClient: new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 0 } } }),
  });
  await waitFor(() => outcome.kind !== undefined || !awaitData);
  rendered.unmount();
  return outcome;
}

beforeEach(() => {
  issuer.usesUts = true;
  webDiff.reads = 0;
  fetchFixture.mockReset();
});

it('loads a personal diff from a cold cache without a Web procedure', async () => {
  fetchFixture.mockResolvedValueOnce(
    Response.json({
      success: true,
      kiloSessionId: 'ses-1',
      diff: { kind: 'value', files: [file] },
    })
  );
  expect(await renderChanges()).toEqual({ kind: 'files', paths: ['src/a.ts'] });
  expect(fetchFixture.mock.calls.map(([url]) => url)).toEqual([path]);
});

it('leaves a legacy issuer without any session-diff action', async () => {
  issuer.usesUts = false;
  fetchFixture.mockResolvedValueOnce(
    Response.json({
      success: true,
      kiloSessionId: 'ses-1',
      diff: { kind: 'value', files: [file] },
    })
  );
  expect(await renderChanges()).toEqual({ kind: 'files', paths: ['src/a.ts'] });
  expect(fetchFixture.mock.calls.map(([url]) => url)).toEqual([path]);
  const outcome = await renderChanges(false);
  await expect(waitFor(() => outcome.kind !== undefined)).rejects.toThrow();
});

it('renders a managed diff 404 as unavailable without retrying', async () => {
  fetchFixture.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  expect(await renderChanges()).toMatchObject({ kind: 'unavailable' });
  expect(fetchFixture.mock.calls.map(([url]) => url)).toEqual([path]);
});

it.each([
  ['HTTP failure', () => Response.json({}, { status: 503 })],
  [
    'pending publication',
    () =>
      Response.json({ success: true, kiloSessionId: 'ses-1', diff: { kind: 'retryable_failure' } }),
  ],
] as const)('retries a temporary diff failure (%s)', async (_name, firstResponse) => {
  fetchFixture.mockResolvedValueOnce(firstResponse()).mockResolvedValueOnce(
    Response.json({
      success: true,
      kiloSessionId: 'ses-1',
      diff: { kind: 'value', files: [file] },
    })
  );
  expect(await renderChanges()).toEqual({ kind: 'files', paths: ['src/a.ts'] });
  expect(fetchFixture.mock.calls.map(([url]) => url)).toEqual([path, path]);
});
