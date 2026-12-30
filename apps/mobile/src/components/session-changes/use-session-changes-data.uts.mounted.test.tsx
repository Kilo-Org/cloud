import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesData } from '@/components/session-changes/use-session-changes-data';
import { SessionDiffReauthorizationRequiredError } from '@/lib/session-ingest-diff-errors';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// A signed-in app holds `session-ingest:sessions.diff`, so the change view reads Session Ingest
// itself and never runs the Web procedure. The session read still runs to tell a personal
// session from one with a Cloud Agent.
const requests = vi.hoisted(() => ({
  getWithRuntimeState: vi.fn(),
  fetchDiff: vi.fn(),
  webDiff: vi.fn(),
}));
const auth = vi.hoisted(() => ({ utsUserId: 'fixture-user' as string | undefined }));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: auth.utsUserId, signInWithUts: vi.fn(() => Promise.resolve()) }),
}));

vi.mock('@/lib/session-ingest-diff', () => ({
  personalSessionDiffQuery: (userId: string | undefined, sessionId: string) => ({
    queryKey: ['session-changes', 'session-ingest-diff', userId, sessionId],
    queryFn: (context?: { signal?: AbortSignal }) => requests.fetchDiff(sessionId, context?.signal),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {},
  useTRPC: () => ({
    cliSessionsV2: {
      getWithRuntimeState: {
        queryOptions: () => ({
          queryKey: ['cliSessionsV2', 'getWithRuntimeState'],
          queryFn: () => requests.getWithRuntimeState(),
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

type HookSnapshot = {
  readOnly: boolean;
  legacyFiles: unknown[] | null;
  legacyDiffQuery: { isSuccess: boolean; isError: boolean; data: unknown };
  legacyReauthorizationRequired: boolean;
};

type InitialScope = {
  initialCloudAgentSessionId?: string | null;
  initialReadOnly?: boolean;
};

function Probe({
  holder,
  initialScope,
}: {
  holder: { current: HookSnapshot | null };
  initialScope?: InitialScope;
}) {
  holder.current = useSessionChangesData('ses-1', initialScope);
  return null;
}

const FILE = { file: 'src/a.ts', additions: 2, deletions: 1, status: 'modified', patch: '@@' };

const unmounts: (() => void)[] = [];

async function renderChanges(
  initialScope?: InitialScope
): Promise<{ current: HookSnapshot | null }> {
  const holder: { current: HookSnapshot | null } = { current: null };
  const rendered = await renderWithProviders(createElement(Probe, { holder, initialScope }));
  unmounts.push(rendered.unmount);
  return holder;
}

afterEach(() => {
  while (unmounts.length > 0) {
    unmounts.pop()?.();
  }
});

beforeEach(() => {
  auth.utsUserId = 'fixture-user';
  requests.getWithRuntimeState.mockReset();
  requests.getWithRuntimeState.mockResolvedValue({
    cloud_agent_session_id: null,
    organization_id: null,
    runtimeState: null,
  });
  requests.fetchDiff.mockReset();
  requests.webDiff.mockReset();
});

describe('the change view of a personal session', () => {
  it('reads the personal diff from Session Ingest and never runs the Web procedure', async () => {
    requests.fetchDiff.mockResolvedValue({ kind: 'files', files: [FILE] });

    const holder = await renderChanges();
    await waitFor(() => holder.current?.legacyFiles !== null);
    const value = holder.current;
    if (value === null) {
      throw new Error('probe did not render');
    }

    expect(requests.fetchDiff.mock.calls[0]?.[0]).toBe('ses-1');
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

    const holder = await renderChanges();
    await waitFor(() => holder.current?.legacyDiffQuery.isSuccess === true);
    const value = holder.current;
    if (value === null) {
      throw new Error('probe did not render');
    }

    expect(value.legacyDiffQuery.data).toEqual({ kind: 'too_large' });
    expect(value.legacyFiles).toBeNull();
    expect(requests.webDiff).not.toHaveBeenCalled();
  });

  it('reports an unpublished diff as unavailable, not as a failure', async () => {
    requests.fetchDiff.mockResolvedValue({ kind: 'unavailable' });

    const holder = await renderChanges();
    await waitFor(() => holder.current?.legacyDiffQuery.isSuccess === true);

    expect(holder.current?.legacyDiffQuery.data).toEqual({ kind: 'unavailable' });
    expect(requests.webDiff).not.toHaveBeenCalled();
  });

  it('marks a grant that lacks the diff scope as needing a new authorization', async () => {
    requests.fetchDiff.mockRejectedValue(new SessionDiffReauthorizationRequiredError());

    const holder = await renderChanges();
    await waitFor(() => holder.current?.legacyDiffQuery.isError === true);

    expect(holder.current?.legacyReauthorizationRequired).toBe(true);
    expect(requests.fetchDiff).toHaveBeenCalledTimes(1);
  });

  it('starts the direct diff while session metadata is pending for a hinted read-only session', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.fetchDiff.mockResolvedValue({ kind: 'files', files: [FILE] });

    const holder = await renderChanges({ initialReadOnly: true });
    // Metadata is still pending, yet the diff starts beside it.
    await waitFor(() => requests.fetchDiff.mock.calls.length === 1);
    expect(requests.fetchDiff.mock.calls[0]?.[0]).toBe('ses-1');
    expect(holder.current?.readOnly).toBe(false);

    metadata.resolve({
      cloud_agent_session_id: null,
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.legacyFiles !== null);
    expect(holder.current?.readOnly).toBe(true);
    expect(requests.fetchDiff).toHaveBeenCalledTimes(1);
  });

  it('cancels the direct speculative diff when settled metadata has a Cloud Agent', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    const captured: { signal: AbortSignal | undefined } = { signal: undefined };
    requests.fetchDiff.mockImplementation((_sessionId?: string, nextSignal?: AbortSignal) => {
      captured.signal = nextSignal;
      return new Promise(() => undefined);
    });

    await renderChanges({ initialReadOnly: true });
    await waitFor(() => requests.fetchDiff.mock.calls.length === 1);
    expect(captured.signal?.aborted).toBe(false);

    metadata.resolve({
      cloud_agent_session_id: 'ca-1',
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => captured.signal?.aborted === true);
  });

  it('does not start the diff while metadata is pending without the hint', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.fetchDiff.mockResolvedValue({ kind: 'files', files: [FILE] });

    await renderChanges();
    await Promise.resolve();
    expect(requests.fetchDiff).not.toHaveBeenCalled();

    metadata.resolve({
      cloud_agent_session_id: null,
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => requests.fetchDiff.mock.calls.length === 1);
    expect(requests.fetchDiff).toHaveBeenCalledTimes(1);
  });

  it('keeps the Web read for a build without a UTS identity', async () => {
    auth.utsUserId = undefined;
    requests.webDiff.mockResolvedValue({ kind: 'files', files: [FILE] });

    const holder = await renderChanges();
    await waitFor(() => holder.current?.legacyDiffQuery.isSuccess === true);

    expect(requests.webDiff).toHaveBeenCalledTimes(1);
    expect(requests.fetchDiff).not.toHaveBeenCalled();
  });
});
