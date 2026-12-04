import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, onTestFinished, vi } from 'vitest';
import { type PersonalSessionDiff } from '@/lib/session-ingest-diff';
import { waitFor } from '@/test/render-with-providers';
import { act, TestRenderer } from '@/test/renderer';
import {
  diffStoreRead,
  flush,
  mount,
  press,
  SessionDiffRetryableError,
  text,
} from './native-remote-test-utils';
import { nativeRemoteFixture, readySession, summary } from './native-remote.test-helpers';
import { PersonalSessionChangesAction } from './personal-session-changes-action';

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

it('offers Changes when the open session later publishes a readable diff', async () => {
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({ kind: 'files', files: [] });
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client, undefined, vi.fn<(id: string) => void>());
  await press(renderer, 'ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  await act(() => {
    fixture.publishSession('ses-first', {
      ...readySession,
      session: {
        id: 'ses-first',
        origin: { directory: '/sample' },
        time: { created: 1, updated: 2 },
      },
    });
  });
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
  expect(diffStoreRead).toHaveBeenCalledTimes(2);
  expect(diffStoreRead).toHaveBeenNthCalledWith(2, 'ses-first');
});

it('rechecks the selected diff when the session inventory is refreshed', async () => {
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'files', files: [] })
    .mockResolvedValueOnce({ kind: 'unavailable' });
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client, undefined, vi.fn<(id: string) => void>());
  await press(renderer, 'ses-first');
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
  await press(renderer, 'common.refresh');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await waitFor(() => diffStoreRead.mock.calls.length === 2);
  expect(diffStoreRead).toHaveBeenNthCalledWith(2, 'ses-first');
});

it('keeps Changes hidden on reselect until the current read settles', async () => {
  const currentRead = Promise.withResolvers<PersonalSessionDiff>();
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'files', files: [] })
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockImplementationOnce(() => currentRead.promise);
  const fixture = nativeRemoteFixture();
  fixture.api.listSessions.mockResolvedValue({
    items: [summary, { ...summary, sessionID: 'ses-second' }],
    cursor: null,
  });
  const renderer = await mount(fixture.client, undefined, vi.fn<(id: string) => void>());
  await press(renderer, 'ses-second');
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
  await press(renderer, 'ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await press(renderer, 'ses-second');
  expect(diffStoreRead).toHaveBeenCalledTimes(3);
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(async () => {
    currentRead.resolve({ kind: 'unavailable' });
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
});

it('does not validate a live update from a read started before it', async () => {
  const staleRead = Promise.withResolvers<PersonalSessionDiff>();
  const freshRead = Promise.withResolvers<PersonalSessionDiff>();
  diffStoreRead
    .mockReset()
    .mockImplementationOnce(() => staleRead.promise)
    .mockImplementationOnce(() => freshRead.promise);
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client, undefined, vi.fn<(id: string) => void>());
  await press(renderer, 'ses-first');
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(() => {
    fixture.publishSession('ses-first', {
      ...readySession,
      session: {
        id: 'ses-first',
        origin: { directory: '/sample' },
        time: { created: 1, updated: 2 },
      },
    });
  });
  await waitFor(() => diffStoreRead.mock.calls.length === 2);
  await act(async () => {
    staleRead.resolve({ kind: 'files', files: [] });
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(async () => {
    freshRead.resolve({ kind: 'files', files: [] });
    await flush();
  });
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
});

it('keeps Changes hidden through a rapid reselect of a previously readable session', async () => {
  const pendingB = Promise.withResolvers<PersonalSessionDiff>();
  const freshA = Promise.withResolvers<PersonalSessionDiff>();
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'files', files: [] })
    .mockImplementationOnce(() => pendingB.promise)
    .mockImplementationOnce(() => freshA.promise);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const action = (sessionId: string) => (
    <QueryClientProvider client={queryClient}>
      <PersonalSessionChangesAction
        sessionId={sessionId}
        onViewChanges={vi.fn<(id: string) => void>()}
      />
    </QueryClientProvider>
  );
  const mounted = Promise.withResolvers<TestRenderer.ReactTestRenderer>();
  await act(async () => {
    mounted.resolve(TestRenderer.create(action('ses-a')));
    await flush();
  });
  const renderer = await mounted.promise;
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
  await act(async () => {
    renderer.update(action('ses-b'));
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(async () => {
    renderer.update(action('ses-a'));
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await waitFor(() => diffStoreRead.mock.calls.length === 3);
  expect(diffStoreRead).toHaveBeenNthCalledWith(3, 'ses-a');
  await act(async () => {
    pendingB.resolve({ kind: 'files', files: [] });
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(async () => {
    freshA.resolve({ kind: 'unavailable' });
    await flush();
  });
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  act(() => {
    renderer.unmount();
  });
});

function directAction(queryClient: QueryClient, revalidationKey: string) {
  return (
    <QueryClientProvider client={queryClient}>
      <PersonalSessionChangesAction
        sessionId="ses-first"
        revalidationKey={revalidationKey}
        onViewChanges={vi.fn<(id: string) => void>()}
      />
    </QueryClientProvider>
  );
}

function installRetryFakeTimers() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function advanceTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function mountRetryAction() {
  installRetryFakeTimers();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 2 } } });
  const mounted = Promise.withResolvers<TestRenderer.ReactTestRenderer>();
  await act(async () => {
    mounted.resolve(TestRenderer.create(directAction(queryClient, 'frame-1')));
    await vi.advanceTimersByTimeAsync(0);
  });
  const renderer = await mounted.promise;
  onTestFinished(() => {
    act(() => {
      renderer.unmount();
    });
  });
  return { renderer, queryClient };
}

it('offers Changes when ingest lands after the last live update read was unavailable', async () => {
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({ kind: 'files', files: [] });
  const { renderer, queryClient } = await mountRetryAction();
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await act(async () => {
    renderer.update(directAction(queryClient, 'frame-2'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(diffStoreRead).toHaveBeenCalledTimes(2);
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await advanceTimers(999);
  expect(diffStoreRead).toHaveBeenCalledTimes(2);
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await advanceTimers(1);
  expect(diffStoreRead).toHaveBeenCalledTimes(3);
  expect(diffStoreRead).toHaveBeenNthCalledWith(3, 'ses-first');
  expect(text(renderer.root)).toContain('agentChat.sessionChanges.viewChanges');
});

it.each(['unavailable', 'pending'] as const)(
  'bounds retries while the diff read is %s',
  async result => {
    diffStoreRead.mockReset();
    if (result === 'unavailable') {
      diffStoreRead.mockResolvedValue({ kind: 'unavailable' });
    } else {
      diffStoreRead.mockRejectedValue(new SessionDiffRetryableError());
    }
    const { renderer } = await mountRetryAction();
    expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
    await advanceTimers(15_000);
    expect(diffStoreRead).toHaveBeenCalledTimes(5);
    expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
    await advanceTimers(60_000);
    expect(diffStoreRead).toHaveBeenCalledTimes(5);
  }
);

it('offers Changes when a pending diff publication completes without another live update', async () => {
  diffStoreRead
    .mockReset()
    .mockRejectedValueOnce(new SessionDiffRetryableError())
    .mockRejectedValueOnce(new SessionDiffRetryableError())
    .mockRejectedValueOnce(new SessionDiffRetryableError())
    .mockResolvedValueOnce({ kind: 'files', files: [] });
  const { renderer } = await mountRetryAction();
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await advanceTimers(6_999);
  expect(diffStoreRead).toHaveBeenCalledTimes(3);
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  await advanceTimers(1);
  expect(diffStoreRead).toHaveBeenCalledTimes(4);
  expect(diffStoreRead).toHaveBeenNthCalledWith(4, 'ses-first');
  expect(text(renderer.root)).toContain('agentChat.sessionChanges.viewChanges');
});

it('keeps Changes hidden without retrying a terminal diff read failure', async () => {
  diffStoreRead.mockReset().mockRejectedValue(new Error('Session diff read failed: invalid_data'));
  const { renderer } = await mountRetryAction();
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  await advanceTimers(60_000);
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
});
