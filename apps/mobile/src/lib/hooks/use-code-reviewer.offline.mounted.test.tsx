/* eslint-disable max-lines -- mounted offline, observer-isolation, and account-boundary tests share one tRPC transport and React Query harness */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { onlineManager } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';

import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { setSignOutActive } from '@/lib/auth/sign-out-state';
import { type ConfigPatch, type ReviewConfigData } from '@/lib/code-reviewer-config';
import { AccountChangedError } from '@/lib/hooks/account-save-chain';
import {
  clearReviewConfigSaveSenders,
  REVIEW_CONFIG_SAVE_DEBOUNCE_MS,
} from '@/lib/hooks/review-config-save-senders';
import {
  useReviewConfig,
  useReviewConfigQueryKey,
  useSaveReviewConfig,
  useToggleReviewer,
} from '@/lib/hooks/use-code-reviewer';
import { trpcClient, TRPCProvider } from '@/lib/trpc';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

const transport = vi.hoisted(() =>
  vi.fn<(input: RequestInfo | URL | string, init?: RequestInit) => Promise<Response>>()
);
const toastError = vi.hoisted(() => vi.fn());

// vi.mock factories are hoisted above static imports, so they import lazily.
vi.mock('@/lib/trpc', async () => {
  const { createTRPCContext } = await import('@trpc/tanstack-react-query');
  const { createTRPCClient, httpLink } = await import('@trpc/client');
  return {
    ...createTRPCContext<MobileRouter>(),
    trpcClient: createTRPCClient<MobileRouter>({
      links: [httpLink({ url: 'https://gate.test/api/trpc', fetch: transport })],
    }),
  };
});
// The mutation's error toast and the permissions hook's router both reach
// modules this node environment cannot load.
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: toastError, warning: vi.fn() },
}));
// The reviewer permission hook now observes the shared memberships read, whose
// owner gates it on the auth token; this suite exercises offline writes, not the
// role read.
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ hasSession: true, token: 'token' }),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  useFocusEffect: vi.fn(),
  router: { back: vi.fn() },
}));
// The role read reaches the organization query chain and the Expo runtime this
// node environment cannot load. This suite exercises the transport, not the
// refusal copy, so a member reader (no plan step) is the stub it needs.
vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => false,
  useBillingAction: () => undefined,
}));

const CONFIG = {
  gateThreshold: 'warning',
  reviewStyle: 'balanced',
  focusAreas: ['security'],
  isEnabled: false,
};
const CONFIG_SUCCESS = { success: true, webhookSync: null };

const WRITE_PROCEDURES: Record<string, true> = {
  'personalReviewAgent.patchReviewConfig': true,
  'personalReviewAgent.toggleReviewAgent': true,
  'organizations.reviewAgent.patchReviewConfig': true,
  'organizations.reviewAgent.toggleReviewAgent': true,
};

function procedureOf(input: RequestInfo | URL): string {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  return url.pathname.replace('/api/trpc/', '');
}

function callsTo(procedure: string): number {
  return transport.mock.calls.filter(([input]) => procedureOf(input as RequestInfo) === procedure)
    .length;
}

type Probe = {
  save: ((patch: ConfigPatch) => Promise<unknown>) | null;
  saveMutate: ((patch: ConfigPatch) => void) | null;
  toggle: ((vars: { isEnabled: boolean }) => Promise<unknown>) | null;
  loaded: boolean;
  key: unknown[];
};

/** The gate/style save and the platform toggle share one config query. */
function ConfigProbe({ holder }: { holder: Probe }) {
  const { data } = useReviewConfig('personal', 'github');
  const saveHook = useSaveReviewConfig('personal', 'github');
  holder.save = saveHook.mutateAsync;
  holder.saveMutate = saveHook.mutate;
  holder.toggle = useToggleReviewer('personal', 'github').mutateAsync;
  holder.loaded = data !== undefined;
  holder.key = useReviewConfigQueryKey('personal', 'github');
  return null;
}

type ScopedSaveSnapshot = {
  scope: string;
  setScope: ((nextScope: string) => void) | null;
  save: ReturnType<typeof useSaveReviewConfig> | null;
  toggle: ReturnType<typeof useToggleReviewer> | null;
  key: unknown[];
};

/** Shares one mounted MutationObserver across scope/account re-renders. */
function ScopedReviewerProbe({
  initialScope,
  snapshot,
}: {
  initialScope: string;
  snapshot: ScopedSaveSnapshot;
}) {
  const [scope, setScope] = useState(initialScope);
  snapshot.scope = scope;
  snapshot.setScope = setScope;
  snapshot.save = useSaveReviewConfig(scope, 'github');
  snapshot.toggle = useToggleReviewer(scope, 'github');
  snapshot.key = useReviewConfigQueryKey(scope, 'github');
  return null;
}

const queryClientRef: { current: ReturnType<typeof createTestQueryClient> | null } = {
  current: null,
};

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = queryClientRef.current;
  if (!queryClient) {
    throw new Error('wrapper rendered before the test client was installed');
  }
  return (
    <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
      {children}
    </TRPCProvider>
  );
}

async function mountConfig() {
  const queryClient = createTestQueryClient();
  queryClientRef.current = queryClient;
  const holder: Probe = {
    save: null,
    saveMutate: null,
    toggle: null,
    loaded: false,
    key: [],
  };
  const view = await renderWithProviders(<ConfigProbe holder={holder} />, {
    queryClient,
    wrapper,
  });
  await waitFor(() => holder.loaded);
  return { view, queryClient, holder };
}

function respondWith(options: { failWrites?: Error } = {}) {
  transport.mockImplementation(async input => {
    await Promise.resolve();
    const procedure = procedureOf(input);
    if (options.failWrites && WRITE_PROCEDURES[procedure] === true) {
      throw options.failWrites;
    }
    return Response.json({
      result: { data: WRITE_PROCEDURES[procedure] === true ? CONFIG_SUCCESS : CONFIG },
    });
  });
}

describe('code reviewer config writes while the device is offline', () => {
  beforeEach(() => {
    queryClientRef.current = null;
    transport.mockReset();
    toastError.mockReset();
    onlineManager.setOnline(true);
  });

  afterEach(() => {
    clearReviewConfigSaveSenders();
    setSignOutActive(false);
    vi.useRealTimers();
    onlineManager.setOnline(true);
  });

  it('sends the threshold save instead of pausing it until the connection returns', async () => {
    respondWith();
    const { view, queryClient, holder } = await mountConfig();

    // NetInfo has committed offline, which pauses a default `networkMode:
    // 'online'` mutation forever: no request, and `mutateAsync` never settles,
    // so the screen keeps every row busy with no failure surface.
    onlineManager.setOnline(false);
    await act(async () => {
      await holder.save?.({ gateThreshold: 'critical' });
    });

    expect(callsTo('personalReviewAgent.patchReviewConfig')).toBe(1);
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.gateThreshold).toBe('critical');
    view.unmount();
    onlineManager.setOnline(true);
  });

  it('restores the previous threshold and rejects when the offline save fails', async () => {
    respondWith({ failWrites: new TypeError('Network request failed') });
    const { view, queryClient, holder } = await mountConfig();

    onlineManager.setOnline(false);
    let failure: unknown = null;
    await act(async () => {
      await holder.save?.({ gateThreshold: 'critical' }).catch((error: unknown) => {
        failure = error;
      });
    });

    // The rejection is what the option screen turns into its inline Retry, and
    // the cache is back on the value the server still holds.
    expect(String(failure)).toContain('Network request failed');
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.gateThreshold).toBe('warning');
    expect(toastError).toHaveBeenCalledTimes(1);
    view.unmount();
    onlineManager.setOnline(true);
  });

  it('sends the reviewer toggle instead of pausing it until the connection returns', async () => {
    respondWith();
    const { view, queryClient, holder } = await mountConfig();

    onlineManager.setOnline(false);
    await act(async () => {
      await holder.toggle?.({ isEnabled: true });
    });

    expect(callsTo('personalReviewAgent.toggleReviewAgent')).toBe(1);
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.isEnabled).toBe(true);
    view.unmount();
    onlineManager.setOnline(true);
  });

  it('restores the reviewer switch and rejects when the offline toggle fails', async () => {
    respondWith({ failWrites: new TypeError('Network request failed') });
    const { view, queryClient, holder } = await mountConfig();

    onlineManager.setOnline(false);
    let failure: unknown = null;
    await act(async () => {
      await holder.toggle?.({ isEnabled: true }).catch((error: unknown) => {
        failure = error;
      });
    });

    expect(String(failure)).toContain('Network request failed');
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.isEnabled).toBe(false);
    expect(toastError).toHaveBeenCalledTimes(1);
    view.unmount();
    onlineManager.setOnline(true);
  });

  it('never sends a queued save once the account changed', async () => {
    respondWith();
    const { view, holder } = await mountConfig();
    const firstResponse = Promise.withResolvers<undefined>();
    transport.mockImplementation(async input => {
      if (procedureOf(input) !== 'personalReviewAgent.patchReviewConfig') {
        return Response.json({ result: { data: CONFIG } });
      }
      await firstResponse.promise;
      return Response.json({ result: { data: CONFIG_SUCCESS } });
    });

    await act(async () => {
      const saves = Promise.allSettled([
        holder.save?.({ gateThreshold: 'critical' }),
        holder.save?.({ gateThreshold: 'critical' }),
      ]);
      await vi.waitFor(() => {
        expect(callsTo('personalReviewAgent.patchReviewConfig')).toBe(1);
      });
      bumpAuthEpoch();
      firstResponse.resolve(undefined);
      const [, queued] = await saves;
      expect(queued.status).toBe('rejected');
    });

    expect(callsTo('personalReviewAgent.patchReviewConfig')).toBe(1);
    expect(toastError).not.toHaveBeenCalled();
    view.unmount();
  });

  it('isolates a delayed save from a real MutationObserver after switching to another scope', async () => {
    const scopeA = '00000000-0000-4000-8000-000000000001';
    const scopeB = '00000000-0000-4000-8000-000000000002';
    const scopeBGate = Promise.withResolvers<undefined>();
    const sentPatches: { organizationId?: string; focusAreas?: string[]; reviewStyle?: string }[] =
      [];

    transport.mockImplementation(async (input, init) => {
      const procedure = procedureOf(input);
      if (procedure === 'organizations.reviewAgent.patchReviewConfig') {
        const body = (await new Response(init?.body).json()) as {
          organizationId?: string;
          focusAreas?: string[];
          reviewStyle?: string;
        };
        sentPatches.push(body);
        if (body.organizationId === scopeB) {
          await scopeBGate.promise;
        }
        return Response.json({ result: { data: CONFIG_SUCCESS } });
      }
      return Response.json({ result: { data: CONFIG } });
    });

    vi.useFakeTimers();
    const queryClient = createTestQueryClient();
    queryClientRef.current = queryClient;
    const snapshot: ScopedSaveSnapshot = {
      scope: scopeA,
      setScope: null,
      save: null,
      toggle: null,
      key: [],
    };
    const view = await renderWithProviders(
      <ScopedReviewerProbe initialScope={scopeA} snapshot={snapshot} />,
      { queryClient, wrapper }
    );
    queryClient.setQueryData(snapshot.key, CONFIG);

    // Arm a debounced save in scope A, then re-render the same mounted hook
    // (same React Query MutationObserver) for scope B.
    act(() => {
      snapshot.save?.mutate({ focusAreas: ['security', 'bugs'] });
    });
    await act(async () => {
      snapshot.setScope?.(scopeB);
      await Promise.resolve();
    });
    queryClient.setQueryData(snapshot.key, CONFIG);

    const onScopeBSuccess = vi.fn<() => void>();
    const onScopeBSettled = vi.fn<() => void>();
    let pendingB: Promise<unknown> | undefined = undefined;
    await act(async () => {
      pendingB = snapshot.save?.mutateAsync(
        { reviewStyle: 'strict' },
        { onSuccess: onScopeBSuccess, onSettled: onScopeBSettled }
      );
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(snapshot.save?.isPending).toBe(true);
    expect(snapshot.save?.status).toBe('pending');
    expect(snapshot.save?.variables).toEqual({ reviewStyle: 'strict' });

    // Scope A's trailing timer fires while scope B's mutateAsync is still pending.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    });

    expect(sentPatches).toContainEqual(
      expect.objectContaining({
        organizationId: scopeA,
        focusAreas: ['security', 'bugs'],
      })
    );
    // Scope B's mounted MutationObserver must stay attached to B, never replaced by A.
    expect(snapshot.save?.isPending).toBe(true);
    expect(snapshot.save?.status).toBe('pending');
    expect(snapshot.save?.variables).toEqual({ reviewStyle: 'strict' });

    await act(async () => {
      scopeBGate.resolve(undefined);
      await pendingB;
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(onScopeBSuccess).toHaveBeenCalledTimes(1);
    expect(onScopeBSettled).toHaveBeenCalledTimes(1);
    expect(snapshot.save?.isPending).toBe(false);
    expect(snapshot.save?.status).toBe('success');
    expect(snapshot.save?.variables).toEqual({ reviewStyle: 'strict' });
    view.unmount();
  });

  it('refuses a stale mounted toggle callback after an epoch bump and observer rebind', async () => {
    const scopeA = '00000000-0000-4000-8000-000000000001';
    const scopeB = '00000000-0000-4000-8000-000000000002';
    respondWith();

    const queryClient = createTestQueryClient();
    queryClientRef.current = queryClient;
    const snapshot: ScopedSaveSnapshot = {
      scope: scopeA,
      setScope: null,
      save: null,
      toggle: null,
      key: [],
    };
    const view = await renderWithProviders(
      <ScopedReviewerProbe initialScope={scopeA} snapshot={snapshot} />,
      { queryClient, wrapper }
    );
    const staleToggle = snapshot.toggle;

    bumpAuthEpoch();
    await act(async () => {
      snapshot.setScope?.(scopeB);
      await Promise.resolve();
    });
    queryClient.setQueryData(snapshot.key, CONFIG);

    let rejection: unknown = null;
    await act(async () => {
      staleToggle?.mutate({ isEnabled: true });
      try {
        await staleToggle?.mutateAsync({ isEnabled: true });
      } catch (error) {
        rejection = error;
      }
    });

    expect(rejection).toBeInstanceOf(AccountChangedError);
    expect(callsTo('organizations.reviewAgent.toggleReviewAgent')).toBe(0);
    expect(snapshot.toggle?.status).toBe('idle');
    expect(queryClient.getQueryData<ReviewConfigData>(snapshot.key)?.isEnabled).toBe(false);
    view.unmount();
  });

  it('rolls back a failed offline toggle even when an unrelated config save is armed in flight', async () => {
    const toggleGate = Promise.withResolvers<undefined>();
    transport.mockImplementation(async input => {
      const procedure = procedureOf(input);
      if (procedure === 'personalReviewAgent.toggleReviewAgent') {
        await toggleGate.promise;
        throw new TypeError('Network request failed');
      }
      if (procedure === 'personalReviewAgent.patchReviewConfig') {
        throw new TypeError('Network request failed');
      }
      if (!onlineManager.isOnline()) {
        throw new TypeError('Network request failed');
      }
      return Response.json({ result: { data: CONFIG } });
    });

    const { view, queryClient, holder } = await mountConfig();
    vi.useFakeTimers();
    onlineManager.setOnline(false);

    let toggleFailure: unknown = null;
    let pendingToggle: Promise<unknown> | undefined = undefined;
    await act(async () => {
      pendingToggle = (async () => {
        try {
          await holder.toggle?.({ isEnabled: true });
        } catch (error) {
          toggleFailure = error;
        }
      })();
      await Promise.resolve();
    });
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.isEnabled).toBe(true);

    act(() => {
      holder.saveMutate?.({ reviewStyle: 'strict' });
    });
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.reviewStyle).toBe('strict');

    await act(async () => {
      toggleGate.resolve(undefined);
      await pendingToggle;
    });
    expect(String(toggleFailure)).toContain('Network request failed');
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.isEnabled).toBe(false);
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.reviewStyle).toBe('strict');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REVIEW_CONFIG_SAVE_DEBOUNCE_MS);
    });
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.isEnabled).toBe(false);
    expect(queryClient.getQueryData<ReviewConfigData>(holder.key)?.reviewStyle).toBe('balanced');
    view.unmount();
  });
});
