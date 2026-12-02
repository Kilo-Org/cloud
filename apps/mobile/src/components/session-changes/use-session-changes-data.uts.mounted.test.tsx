import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesData } from '@/components/session-changes/use-session-changes-data';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// A build whose sign-in asks for `session-ingest:sessions.diff` has no Web credential for the
// diff, so the change view reads Session Ingest itself and never runs the Web procedure.
const requests = vi.hoisted(() => ({
  getSession: vi.fn(),
  fetchDiff: vi.fn(),
  webDiff: vi.fn(),
}));

vi.mock('@/lib/auth/token-issuer', () => ({ MOBILE_USES_UTS: true }));

vi.mock('@/lib/session-ingest-diff', () => ({ fetchPersonalSessionDiff: requests.fetchDiff }));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({
    cliSessionsV2: {
      get: {
        queryOptions: () => ({
          queryKey: ['cliSessionsV2', 'get'],
          queryFn: () => Promise.resolve({ cloud_agent_session_id: null, organization_id: null }),
        }),
      },
      getSessionDiff: {
        queryOptions: () => ({
          queryKey: ['cliSessionsV2', 'diff'],
          queryFn: () => requests.webDiff(),
        }),
      },
    },
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

type HookResult = ReturnType<typeof useSessionChangesData>;

function Probe({ holder }: { holder: { current: HookResult | null } }) {
  holder.current = useSessionChangesData('ses-1');
  return null;
}

const FILE = { file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '@@' };

beforeEach(() => {
  requests.getSession.mockReset();
  requests.fetchDiff.mockReset();
  requests.webDiff.mockReset();
});

describe('the change view of a UTS build', () => {
  it('reads the personal diff from Session Ingest and never runs the Web procedure', async () => {
    requests.fetchDiff.mockResolvedValue({ kind: 'files', files: [FILE] });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(createElement(Probe, { holder }));
    await waitFor(() => holder.current !== null && holder.current.legacyFiles !== null);
    const value = holder.current;
    if (value === null) {
      throw new Error('probe did not render');
    }

    expect(requests.fetchDiff).toHaveBeenCalledExactlyOnceWith('ses-1', expect.anything());
    expect(requests.webDiff).not.toHaveBeenCalled();
    expect(value.legacyFiles).toEqual([
      {
        path: 'src/a.ts',
        previousPath: null,
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@',
        patchMissing: false,
      },
    ]);
  });

  it('keeps the oversized answer as the typed result rather than a failure', async () => {
    requests.fetchDiff.mockResolvedValue({ kind: 'too_large' });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(createElement(Probe, { holder }));
    await waitFor(() => holder.current?.legacyDiffQuery.isSuccess === true);
    const value = holder.current;
    if (value === null) {
      throw new Error('probe did not render');
    }

    expect(value.legacyDiffQuery.data).toEqual({ kind: 'too_large' });
    expect(value.legacyFiles).toBeNull();
    expect(requests.webDiff).not.toHaveBeenCalled();
  });
});
