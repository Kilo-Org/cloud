/**
 * Mounts the real `UtsSessionProvider` under the real TanStack `QueryClientProvider` in a
 * linkedom document, and drives the window-focus path TanStack itself subscribes.
 *
 * The behaviour under test comes from the pinned implementations, not from this harness:
 * `@tanstack/query-core` 5.104.3 `FocusManager`'s default setup adds one `visibilitychange`
 * listener to `window` (it adds no `focus` listener and nothing on `document`), and
 * `QueryClient.mount()` — which `QueryClientProvider` calls from an effect — is what subscribes
 * it. `QueryCache.onFocus` then asks each observer `shouldFetchOnWindowFocus`, whose stale gate is
 * `Query.isStaleByTime(dataUpdatedAt, staleTime)`. `UtsSessionProvider` sets no `staleTime`, so
 * the app's 60 s default is the gate: a focus before 60 s cannot fetch. `refetchOnWindowFocus` is
 * unset, which the implementation treats as enabled (`value !== false`).
 *
 * Linkedom's `dispatchEvent` notifies listeners registered on the dispatch target only, so a
 * synthetic `visibilitychange` dispatched at `document` never reaches the `window` listener; the
 * second test therefore dispatches at `window`, where the pinned listener actually lives.
 *
 * A peer tab's sign-out reaches the provider as a `storage` event on `window`; the browser sets
 * `storageArea` to `localStorage`, which linkedom lacks, so the synthetic event leaves it null.
 */
import { afterEach, describe, expect, jest, test } from '@jest/globals';
import React, { act, createElement, useState } from 'react';
import {
  QueryClient,
  QueryClientProvider,
  environmentManager,
  focusManager,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { Root } from 'react-dom/client';
import { useBrowserSessionMode } from '@/lib/auth/browser-sign-out';
import { useUser } from '@/hooks/useUser';
import { UtsSessionProvider, useBrowserViewer, useUtsBrowserStatus } from './UtsSessionProvider';
import { installLinkedom } from '@/tests/setup/installLinkedom';

const START = new Date('2026-11-28T12:00:00.000Z');
const SESSION_PATH = '/api/auth/uts/session/viewer';
const KILO_PASS_STATE_KEY = [
  ['kiloPass', 'getState'],
  { input: undefined, type: 'query' },
] as const;
const KILO_PASS_HISTORY_KEY = [
  ['kiloPass', 'getCreditHistory'],
  { input: {}, type: 'query' },
] as const;
const ORGANIZATION_KILO_PASS_KEY = [
  ['organizations', 'kiloPass', 'usage'],
  { input: undefined, type: 'query' },
] as const;

function viewerAnswer(email = 'person@example.com', id = 'u1'): Response {
  return Response.json({ id, google_user_name: 'Person', google_user_email: email });
}

function signedInAnswer(expires = '2026-12-27T00:00:00.000Z'): Response {
  return new Response(
    JSON.stringify({
      status: 'signed_in',
      family: 'uts',
      expires,
      isNewUser: false,
    }),
    { status: 200 }
  );
}

function signedInWithViewerAnswer(
  email = 'person@example.com',
  expires = '2026-12-27T00:00:00.000Z',
  id = 'u1'
): Response {
  return Response.json({
    status: 'signed_in',
    family: 'uts',
    expires,
    isNewUser: false,
    user: { id, google_user_name: 'Person', google_user_email: email },
  });
}

function unavailableAnswer(): Response {
  return new Response(JSON.stringify({ status: 'unavailable' }), { status: 503 });
}

function endedAnswer(): Response {
  return new Response(JSON.stringify({ status: 'ended' }), { status: 401 });
}

/** NextAuth's own sign-out message, which the UTS sign-out writes too. */
const PEER_SIGN_OUT = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

function makeWebhookTriggerKey(
  viewerId: string,
  viewerSession: string | null,
  identityReset: number
) {
  return [
    ['webhookTriggers', 'list'],
    {
      input: { organizationId: undefined, withEditability: true },
      type: 'query',
      webhookTriggerScope: { viewerId, viewerSession, identityReset },
    },
  ] as const;
}

function SessionProbe() {
  const viewer = useBrowserViewer();
  const mode = useBrowserSessionMode();
  const uts = useUtsBrowserStatus();
  return createElement(
    'p',
    {
      'data-testid': 'probe',
      'data-status': viewer.status,
      'data-mode': mode,
      'data-reset': String(uts?.identityReset ?? 0),
    },
    viewer.email ?? 'no identity'
  );
}

function DeferredUserProbe({ gate }: { gate: { open?: () => void } }) {
  const [shown, setShown] = useState(false);
  gate.open = () => setShown(true);
  return shown ? createElement(UserProbe) : null;
}

function ProfileScopeProbe({ seedReplacement }: { seedReplacement?: boolean }) {
  const uts = useUtsBrowserStatus();
  const viewer = uts?.viewerUser?.id ?? null;
  const reset = uts?.identityReset ?? 0;
  const queryClient = useQueryClient();
  const queryKey = React.useMemo(
    () =>
      [
        ['agentProfiles', 'vars'],
        { input: { profileId: 'profile-1' }, type: 'query' },
        { viewer, reset },
      ] as const,
    [viewer, reset]
  );
  useQuery({ queryKey, queryFn: async () => ['fetched'], enabled: false });
  React.useEffect(() => {
    if (seedReplacement && viewer === 'u2') {
      queryClient.setQueryData(queryKey, ['replacement']);
    }
  }, [queryClient, queryKey, seedReplacement, viewer]);
  return null;
}

function ProfileDataProbe() {
  const uts = useUtsBrowserStatus();
  const viewer = uts?.viewerUser?.id ?? null;
  const reset = uts?.identityReset ?? 0;
  const queryKey = React.useMemo(
    () =>
      [
        ['agentProfiles', 'vars'],
        { input: { profileId: 'profile-1' }, type: 'query' },
        { viewer, reset },
      ] as const,
    [viewer, reset]
  );
  const query = useQuery({ queryKey, queryFn: async () => ['fetched'], enabled: false });
  return createElement(
    'p',
    {
      'data-testid': 'profile-data',
      'data-viewer': viewer ?? '',
      'data-reset': String(reset),
    },
    query.data === undefined ? 'no data' : JSON.stringify(query.data)
  );
}

function WebhookTriggerProbe({
  seedReplacementViewerId,
  seedReplacementSession,
}: {
  seedReplacementViewerId?: string;
  seedReplacementSession?: string;
}) {
  const uts = useUtsBrowserStatus();
  const viewerId = uts?.viewerUser?.id ?? '';
  const viewerSession = uts?.viewerSession ?? null;
  const identityReset = uts?.identityReset ?? 0;
  const queryClient = useQueryClient();
  const queryKey = React.useMemo(
    () => makeWebhookTriggerKey(viewerId, viewerSession, identityReset),
    [viewerId, viewerSession, identityReset]
  );
  React.useEffect(() => {
    if (
      seedReplacementViewerId !== undefined &&
      viewerId === seedReplacementViewerId &&
      (seedReplacementSession === undefined || viewerSession === seedReplacementSession)
    ) {
      queryClient.setQueryData(queryKey, [{ triggerId: 'replacement' }]);
    }
  }, [
    queryClient,
    queryKey,
    seedReplacementViewerId,
    seedReplacementSession,
    viewerId,
    viewerSession,
  ]);
  const query = useQuery({ queryKey, queryFn: async () => ['fetched'], enabled: false });
  return createElement(
    'p',
    {
      'data-testid': 'webhook-triggers',
      'data-viewer': viewerId,
      'data-reset': String(identityReset),
      'data-session': viewerSession ?? '',
    },
    query.data === undefined ? 'no data' : JSON.stringify(query.data)
  );
}

function UserProbe() {
  const { data, isLoading } = useUser();
  return createElement(
    'p',
    {
      'data-testid': 'user',
      'data-state': data === undefined ? 'undefined' : data === null ? 'null' : 'user',
      'data-loading': String(isLoading),
    },
    data?.google_user_email ?? 'no user'
  );
}

type TestDom = {
  window: typeof globalThis;
  document: Document;
  container: HTMLElement;
  restore: () => void;
};

function installDom(): TestDom {
  const { window, document, container, cleanup } = installLinkedom({
    html: '<html><body><div id="root"></div></body></html>',
    globals: {
      // The web Jest harness compiles TSX with SWC's classic runtime, so components
      // (including UtsSessionProvider's JSX) resolve this global, as other tests do.
      React,
    },
  });
  // TanStack's focus fallback reads `document.visibilityState`; linkedom has no
  // Visibility API, so pin a visible document instead of relying on `undefined`.
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  // React DOM reads this property to decide whether modern input events are available,
  // so it is cleared before `react-dom/client` is loaded (see the linkedom test skill).
  document.oninput = null;
  // React DOM's development build reads `window.location.protocol` when the linkedom
  // navigator identifies as Chrome, so provide a location before importing it.
  Object.defineProperty(window, 'location', {
    value: { href: 'https://example.test/', protocol: 'https:' },
    configurable: true,
    writable: true,
  });
  return {
    window,
    document,
    container,
    restore: cleanup,
  };
}

describe('UtsSessionProvider revalidation', () => {
  let dom: TestDom | undefined;
  let root: Root | undefined;
  let client: QueryClient | undefined;
  let mockFetch: jest.SpiedFunction<typeof fetch> | undefined;
  let requested: string[] = [];
  let readViewer: () => Response | Promise<Response>;
  const isServerAtImport = environmentManager.isServer();

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    root = undefined;
    client?.clear();
    client = undefined;
    focusManager.setFocused(undefined);
    environmentManager.setIsServer(() => isServerAtImport);
    mockFetch?.mockRestore();
    mockFetch = undefined;
    jest.useRealTimers();
    dom?.restore();
    dom = undefined;
  });

  function answerInOrder(...answers: Array<() => Response | Promise<Response>>) {
    requested = [];
    readViewer = viewerAnswer;
    mockFetch = jest.spyOn(globalThis, 'fetch');
    mockFetch.mockImplementation(async input => {
      if (input === '/api/user') return readViewer();
      requested.push(String(input));
      const answer = answers[Math.min(requested.length, answers.length) - 1];
      if (!answer) throw new Error('No stubbed answer');
      return answer();
    });
  }

  function probe() {
    if (!dom) throw new Error('Install the DOM before reading the probe');
    const node = dom.container.querySelector('[data-testid="probe"]');
    if (!node) throw new Error('Probe is missing');
    return { status: node.getAttribute('data-status') ?? '', text: node.textContent ?? '' };
  }

  function userProbe() {
    if (!dom) throw new Error('Install the DOM before reading the user probe');
    const node = dom.container.querySelector('[data-testid="user"]');
    if (!node) throw new Error('User probe is missing');
    return {
      state: node.getAttribute('data-state') ?? '',
      loading: node.getAttribute('data-loading') ?? '',
      text: node.textContent ?? '',
    };
  }

  function profileProbe() {
    if (!dom) throw new Error('Install the DOM before reading the profile probe');
    const node = dom.container.querySelector('[data-testid="profile-data"]');
    if (!node) throw new Error('Profile probe is missing');
    return {
      viewer: node.getAttribute('data-viewer') ?? '',
      reset: node.getAttribute('data-reset') ?? '',
      text: node.textContent ?? '',
    };
  }
  function webhookProbe() {
    if (!dom) throw new Error('Install the DOM before reading the webhook probe');
    const node = dom.container.querySelector('[data-testid="webhook-triggers"]');
    if (!node) throw new Error('Webhook probe is missing');
    return {
      viewer: node.getAttribute('data-viewer') ?? '',
      reset: node.getAttribute('data-reset') ?? '',
      text: node.textContent ?? '',
    };
  }

  /** Query notifications use `setTimeout(0)`, so flushing advances the fake clock by a few ms. */
  async function flush() {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
  }

  /** Query notifications use `setTimeout(0)`, so flushing advances the fake clock by a few ms. */
  async function settle(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (predicate()) return;
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5);
      });
    }
    throw new Error(`Did not reach ${what}`);
  }

  async function render(
    extra?: React.ReactNode,
    seed?: { id: string; google_user_name: string; google_user_email: string }
  ) {
    if (!dom) throw new Error('Install the DOM before mounting');
    // A static import would evaluate `react-dom/client` before the linkedom globals above
    // exist, so the DOM must be installed first and the module loaded here.
    const { createRoot } = await import('react-dom/client');
    const queryClient = new QueryClient({
      // Same option as the app's client (apps/web/src/components/Providers.tsx):
      // `staleTime: 60 * 1000`. `UtsSessionProvider` sets none of its own.
      defaultOptions: { queries: { staleTime: 60 * 1000 } },
    });
    if (seed !== undefined) queryClient.setQueryData(['user'], seed);
    client = queryClient;
    root = createRoot(dom.container);
    const content = extra
      ? createElement(React.Fragment, null, createElement(SessionProbe), extra)
      : createElement(SessionProbe);
    const child = createElement(UtsSessionProvider, null, content);
    await act(async () => {
      root?.render(createElement(QueryClientProvider, { client: queryClient }, child));
    });
  }

  async function mount(extra?: React.ReactNode) {
    await render(extra);
    await settle(() => probe().status === 'authenticated', 'the first session answer');
    await settle(() => probe().text === 'person@example.com', 'the first viewer answer');
  }

  test('a signed-in answer with a bundled user resolves both viewers in one request', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    requested = [];
    const userRequests: string[] = [];
    mockFetch = jest.spyOn(globalThis, 'fetch');
    mockFetch.mockImplementation(async input => {
      const url = String(input);
      if (url === '/api/user') {
        userRequests.push(url);
        return viewerAnswer();
      }
      requested.push(url);
      return signedInWithViewerAnswer();
    });
    await render(createElement(UserProbe));
    await settle(() => probe().status === 'authenticated', 'the signed-in answer');
    await settle(() => probe().text === 'person@example.com', 'the bundled viewer');
    await settle(() => userProbe().text === 'person@example.com', 'the bare user');

    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });
    expect(requested).toEqual([SESSION_PATH]);
    expect(userRequests).toEqual([]);
  });

  test('a signed-in answer without a user falls back to the account request', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    let viewerReads = 0;
    answerInOrder(signedInAnswer);
    readViewer = () => {
      viewerReads += 1;
      return viewerAnswer();
    };
    await render(createElement(UserProbe));
    await settle(() => probe().status === 'authenticated', 'the signed-in answer');
    await settle(() => probe().text === 'person@example.com', 'the viewer answer');
    await settle(() => userProbe().text === 'person@example.com', 'the bare user');

    expect(requested).toEqual([SESSION_PATH]);
    expect(viewerReads).toBe(1);
  });

  test('a seeded page stays visible until the signed-in viewer read answers', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const viewerRead = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer);
    readViewer = () => viewerRead.promise;
    await render(createElement(UserProbe), {
      id: 'seed-id',
      google_user_name: 'Seed',
      google_user_email: 'seed@example.com',
    });
    await settle(() => probe().status === 'authenticated', 'the signed-in session answer');

    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'seed@example.com',
    });
    expect(client?.getQueryData(['user'])).toMatchObject({ id: 'seed-id' });

    await act(async () => {
      viewerRead.resolve(viewerAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => userProbe().text === 'person@example.com', 'the viewer answer');
    expect(userProbe()).toMatchObject({ state: 'user', loading: 'false' });
  });

  test('retains the resolved viewer while a stale check and the next viewer read are in flight', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const staleCheck = Promise.withResolvers<Response>();
    const nextViewer = Promise.withResolvers<Response>();
    let viewerReads = 0;
    answerInOrder(signedInAnswer, () => staleCheck.promise);
    readViewer = () => {
      viewerReads += 1;
      return viewerReads === 1 ? viewerAnswer() : nextViewer.promise;
    };
    await mount(createElement(UserProbe));
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => requested.length === 2, 'the stale focus refetch');
    await flush();
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });

    await act(async () => {
      staleCheck.resolve(signedInAnswer());
      await jest.advanceTimersByTimeAsync(5);
    });
    await settle(() => viewerReads === 2, 'the next viewer request');
    await flush();
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });

    await act(async () => {
      nextViewer.resolve(viewerAnswer('next@example.com'));
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().text === 'next@example.com', 'the next viewer answer');
    expect(probe()).toEqual({ status: 'authenticated', text: 'next@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'next@example.com',
    });
  });

  test('a newly mounted user consumer keeps the retained viewer during revalidation', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const staleCheck = Promise.withResolvers<Response>();
    const gate: { open?: () => void } = {};
    answerInOrder(signedInAnswer, () => staleCheck.promise);
    await mount(createElement(DeferredUserProbe, { gate }));
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => requested.length === 2, 'the stale focus refetch');
    await flush();
    await act(async () => {
      gate.open?.();
    });

    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });
  });

  test('does not retain the previous identity across a different signed-in session', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const nextViewer = Promise.withResolvers<Response>();
    let viewerReads = 0;
    answerInOrder(signedInAnswer, () => signedInAnswer('2026-12-28T00:00:00.000Z'));
    readViewer = () => {
      viewerReads += 1;
      return viewerReads === 1 ? viewerAnswer() : nextViewer.promise;
    };
    await mount(createElement(UserProbe));
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => viewerReads === 2, 'the next session viewer request');
    await flush();

    expect(probe()).toEqual({ status: 'authenticated', text: 'no identity' });
    expect(userProbe()).toMatchObject({ state: 'undefined', loading: 'true', text: 'no user' });

    await act(async () => {
      nextViewer.resolve(viewerAnswer('other@example.com'));
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().text === 'other@example.com', 'the new account viewer answer');
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'other@example.com',
    });
  });

  test('a fresh focus does not fetch; a stale focus keeps status but withholds viewer data on 503', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(signedInAnswer, unavailableAnswer);
    await mount(createElement(UserProbe));

    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });
    expect(requested).toEqual([SESSION_PATH]);
    expect(dom.document.querySelector('[role="status"]')).toBeNull();

    // Inside the app's 60 s freshness the stale gate rejects the focus before any fetch.
    await act(async () => {
      jest.advanceTimersByTime(30_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(requested).toEqual([SESSION_PATH]);
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
    expect(userProbe()).toMatchObject({
      state: 'user',
      loading: 'false',
      text: 'person@example.com',
    });

    // Past freshness the same real focus path fetches again without declaring a sign-out.
    await act(async () => {
      jest.advanceTimersByTime(31_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => requested.length === 2, 'the stale focus refetch');
    await settle(
      () => dom?.document.querySelector('[role="status"]') != null,
      'the unavailable banner'
    );

    // The provider only reads status and viewer data; it never signs the page out itself.
    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);
    const banner = dom.document.querySelector('[role="status"]');
    expect(banner?.textContent).toContain(
      "We couldn't check your sign-in. Nothing was signed out."
    );
    expect(banner?.querySelector('button')?.textContent).toBe('Try again');
    expect(probe()).toEqual({ status: 'authenticated', text: 'no identity' });
    expect(userProbe()).toMatchObject({ state: 'undefined', loading: 'true', text: 'no user' });
  });

  test('a real visibilitychange dispatched on window refetches once past freshness', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(signedInAnswer, signedInAnswer);
    await mount();

    expect(requested).toEqual([SESSION_PATH]);
    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    // Linkedom requires its own `Event` (its `dispatchEvent` assigns `eventPhase`, which the
    // Node global `Event` rejects), and the pinned FocusManager listener is on `window`.
    await act(async () => {
      dom?.window.dispatchEvent(new dom.window.Event('visibilitychange'));
    });
    await settle(() => requested.length === 2, 'the visibilitychange refetch');

    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);
    await settle(() => probe().text === 'person@example.com', 'the refreshed viewer answer');
    expect(probe()).toEqual({ status: 'authenticated', text: 'person@example.com' });
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
  });

  function dispatchStorage(key: string | null, newValue: string | null) {
    if (!dom) throw new Error('Install the DOM before dispatching');
    const event = new dom.window.Event('storage');
    Object.assign(event, { key, newValue, storageArea: null });
    dom.window.dispatchEvent(event);
  }

  function dispatchPageShow(persisted: boolean) {
    if (!dom) throw new Error('Install the DOM before dispatching');
    const event = new dom.window.Event('pageshow');
    Object.assign(event, { persisted });
    dom.window.dispatchEvent(event);
  }

  test("a peer tab's sign-out checks at once inside freshness and signs the page out", async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(signedInAnswer, endedAnswer);
    await mount();

    // One second in, the answer is fresh: neither focus nor a timer would check yet.
    await act(async () => {
      jest.advanceTimersByTime(1_000);
    });
    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    await settle(() => probe().status === 'unauthenticated', 'the signed-out answer');

    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);
    expect(probe()).toEqual({ status: 'unauthenticated', text: 'no identity' });
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
  });

  test('a peer sign-out invalidates cached sidebar access queries', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const peerCheck = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer, () => peerCheck.promise);
    await mount();
    const keys = [
      ['userExports', 'uiAccess', 'u1', 'person@example.com'],
      ['kfactory', 'uiAccess', 'u1', 'person@example.com'],
    ] as const;
    for (const key of keys) {
      client?.setQueryData(key, { enabled: true, email: 'person@example.com' });
    }
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    // The storage handler itself must invalidate while the refetched check is still in flight;
    // waiting for the signed-out render would also pass via the signed-out effect.
    expect(probe().status).toBe('authenticated');
    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);
    expect(client?.getQueryData(webhookTriggerKey)).toBeUndefined();
    for (const key of keys) {
      expect(client?.getQueryState(key)?.isInvalidated).toBe(true);
    }

    await act(async () => {
      peerCheck.resolve(endedAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().status === 'unauthenticated', 'the signed-out answer');

    for (const key of keys) {
      expect(client?.getQueryState(key)?.isInvalidated).toBe(true);
    }
    expect(client?.getQueryData(deviceKey)).toBeUndefined();
  });

  test('a back-forward cache restore drops cached device lists while no card is mounted', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(signedInAnswer);
    await mount();
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    const profileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    client?.setQueryData(profileKey, []);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });
    client?.setQueryData(ORGANIZATION_KILO_PASS_KEY, { usage: 1 });

    await act(async () => {
      dispatchPageShow(false);
    });
    expect(client?.getQueryData(deviceKey)).toEqual({ status: 'empty' });
    expect(client?.getQueryData(webhookTriggerKey)).toEqual([{ triggerId: 'trigger-1' }]);
    expect(client?.getQueryData(profileKey)).toEqual([]);
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toEqual({ subscription: null });

    await act(async () => {
      dispatchPageShow(true);
    });
    expect(client?.getQueryData(deviceKey)).toBeUndefined();
    expect(client?.getQueryData(webhookTriggerKey)).toBeUndefined();
    expect(client?.getQueryData(profileKey)).toBeUndefined();
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toBeUndefined();
    expect(client?.getQueryData(ORGANIZATION_KILO_PASS_KEY)).toEqual({ usage: 1 });
    expect(dom.document.querySelector('[data-testid="probe"]')?.getAttribute('data-reset')).toBe(
      '1'
    );
    expect(requested).toEqual([SESSION_PATH]);
  });

  test('a back-forward cache restore clears a mounted profile observer and re-keys it', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(() =>
      signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1')
    );
    await mount(createElement(ProfileDataProbe));
    const profileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    client?.setQueryData(profileKey, ['previous']);
    await settle(
      () => profileProbe().text.includes('previous'),
      'the restored profile observation'
    );
    expect(profileProbe()).toMatchObject({ viewer: 'u1', reset: '0', text: '["previous"]' });

    await act(async () => {
      dispatchPageShow(true);
    });
    await flush();

    expect(profileProbe()).toMatchObject({ viewer: 'u1', reset: '1', text: 'no data' });
    expect(client?.getQueryData(profileKey)).toBeUndefined();
    expect(requested).toEqual([SESSION_PATH]);
  });

  test('a back-forward cache restore clears a mounted webhook trigger observer and re-keys it', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(() =>
      signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1')
    );
    await mount(createElement(WebhookTriggerProbe));
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    await settle(
      () => webhookProbe().text.includes('trigger-1'),
      'the restored webhook trigger observation'
    );
    expect(webhookProbe()).toMatchObject({ viewer: 'u1', reset: '0' });

    await act(async () => {
      dispatchPageShow(true);
    });
    await flush();

    expect(webhookProbe()).toMatchObject({ viewer: 'u1', reset: '1', text: 'no data' });
    expect(client?.getQueryData(webhookTriggerKey)).toBeUndefined();
    expect(requested).toEqual([SESSION_PATH]);
  });

  test('a replacement after an unresolved initial session clears session caches', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const oldViewer = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer, () =>
      signedInWithViewerAnswer('other@example.com', '2026-12-28T00:00:00.000Z', 'u2')
    );
    readViewer = () => oldViewer.promise;
    await render();
    await settle(() => probe().status === 'authenticated', 'the initial signed-in answer');
    expect(probe().text).toBe('no identity');

    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    const oldProfileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    const nullProfileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: null, reset: 0 },
    ] as const;
    const unscopedProfileKey = [
      ['agentProfiles', 'list'],
      { input: { organizationId: undefined }, type: 'query' },
    ] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    client?.setQueryData(oldProfileKey, ['previous']);
    client?.setQueryData(nullProfileKey, ['previous-null']);
    client?.setQueryData(unscopedProfileKey, ['previous-legacy']);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().text === 'other@example.com', 'the replacement viewer answer');
    await flush();

    expect(client?.getQueryData(deviceKey)).toBeUndefined();
    expect(client?.getQueryData(oldProfileKey)).toBeUndefined();
    expect(client?.getQueryData(nullProfileKey)).toBeUndefined();
    expect(client?.getQueryData(unscopedProfileKey)).toBeUndefined();
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toBeUndefined();

    await act(async () => {
      oldViewer.resolve(viewerAnswer('old@example.com'));
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(probe().text).toBe('other@example.com');
  });

  test('a viewer-less replacement resolving to the same viewer bumps the profile reset', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1'),
      () => signedInAnswer('2026-12-28T00:00:00.000Z')
    );
    await mount(createElement(ProfileDataProbe));
    const oldProfileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    client?.setQueryData(oldProfileKey, ['previous']);
    await flush();

    const nextViewer = Promise.withResolvers<Response>();
    readViewer = () => nextViewer.promise;
    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().text === 'no identity', 'the viewer-less replacement');
    await flush();
    expect(client?.getQueryData(oldProfileKey)).toBeUndefined();

    client?.setQueryData(oldProfileKey, ['pending-same-viewer']);
    await act(async () => {
      nextViewer.resolve(viewerAnswer('person@example.com', 'u1'));
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().text === 'person@example.com', 'the same-viewer answer');
    await settle(() => profileProbe().reset === '1', 'the same-viewer reset');

    expect(client?.getQueryData(oldProfileKey)).toBeUndefined();
    expect(profileProbe()).toMatchObject({ viewer: 'u1', reset: '1', text: 'no data' });
  });

  test('a viewer-less replacement resolving to another viewer keeps its profile queries', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1'),
      () => signedInAnswer('2026-12-28T00:00:00.000Z')
    );
    await mount(createElement(ProfileDataProbe));
    const oldProfileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    const replacementKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u2', reset: 0 },
    ] as const;
    client?.setQueryData(oldProfileKey, ['previous']);
    await flush();

    const nextViewer = Promise.withResolvers<Response>();
    readViewer = () => nextViewer.promise;
    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().text === 'no identity', 'the viewer-less replacement');
    await flush();
    expect(client?.getQueryData(oldProfileKey)).toBeUndefined();
    client?.setQueryData(replacementKey, ['replacement']);

    await act(async () => {
      nextViewer.resolve(viewerAnswer('other@example.com', 'u2'));
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().text === 'other@example.com', 'the replacement viewer answer');
    await flush();

    expect(client?.getQueryData(replacementKey)).toEqual(['replacement']);
    expect(profileProbe()).toMatchObject({ viewer: 'u2', reset: '0' });
  });

  test('ending the session drops cached device lists without a storage event', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(signedInAnswer, endedAnswer);
    await mount();
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    const profileKey = [
      ['agentProfiles', 'list'],
      { input: { organizationId: undefined }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    const unscopedProfileKey = [
      ['agentProfiles', 'list'],
      { input: { organizationId: undefined }, type: 'query' },
    ] as const;
    const nullViewerProfileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: null, reset: 0 },
    ] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    client?.setQueryData(profileKey, []);
    client?.setQueryData(unscopedProfileKey, []);
    client?.setQueryData(nullViewerProfileKey, []);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().status === 'unauthenticated', 'the ended session answer');
    expect(client?.getQueryData(deviceKey)).toBeUndefined();
    expect(client?.getQueryData(webhookTriggerKey)).toBeUndefined();
    expect(client?.getQueryData(profileKey)).toBeUndefined();
    expect(client?.getQueryData(unscopedProfileKey)).toBeUndefined();
    expect(client?.getQueryData(nullViewerProfileKey)).toBeUndefined();
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toBeUndefined();
  });

  test('initial session resolution preserves a hydrated device list', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const firstCheck = Promise.withResolvers<Response>();
    answerInOrder(() => firstCheck.promise);
    await render();
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });

    await act(async () => {
      firstCheck.resolve(signedInAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().status === 'authenticated', 'the first session answer');
    await settle(() => probe().text === 'person@example.com', 'the first viewer answer');

    expect(client?.getQueryData(deviceKey)).toEqual({ status: 'empty' });
    expect(client?.getQueryData(webhookTriggerKey)).toEqual([{ triggerId: 'trigger-1' }]);
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toEqual({ subscription: null });
  });

  test('a transient unavailable session check preserves a cached device list until it recovers', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    environmentManager.setIsServer(() => false);
    answerInOrder(signedInAnswer, unavailableAnswer, signedInAnswer);
    await mount();
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => requested.length === 2, 'the stale focus refetch');
    await settle(
      () =>
        (client?.getQueryData(['browser-session']) as { check?: { kind?: string } } | undefined)
          ?.check?.kind === 'unavailable',
      'the unavailable session answer'
    );
    await flush();
    expect(client?.getQueryData(deviceKey)).toEqual({ status: 'empty' });
    expect(client?.getQueryData(webhookTriggerKey)).toEqual([{ triggerId: 'trigger-1' }]);
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toEqual({ subscription: null });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_100);
    });
    await settle(() => requested.length === 3, 'the recovered session check');
    await settle(() => probe().text === 'person@example.com', 'the recovered viewer answer');
    await flush();
    expect(client?.getQueryData(deviceKey)).toEqual({ status: 'empty' });
    expect(client?.getQueryData(webhookTriggerKey)).toEqual([{ triggerId: 'trigger-1' }]);
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toEqual({ subscription: null });
  });

  test('replacing an established signed-in session drops cached device lists', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInAnswer('2026-12-27T00:00:00.000Z'),
      () => signedInAnswer('2026-12-28T00:00:00.000Z')
    );
    await mount();
    const deviceKey = ['uts-signed-in-devices', 'session-reference'] as const;
    const profileKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    client?.setQueryData(deviceKey, { status: 'empty' });
    const webhookTriggerKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    client?.setQueryData(webhookTriggerKey, [{ triggerId: 'trigger-1' }]);
    client?.setQueryData(profileKey, []);
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(
      () =>
        (
          client?.getQueryData(['browser-session']) as
            | { check?: { kind?: string; signedIn?: { expires?: string } } }
            | undefined
        )?.check?.signedIn?.expires === '2026-12-28T00:00:00.000Z',
      'the replaced session answer'
    );
    await settle(
      () =>
        dom?.document.querySelector('[data-testid="probe"]')?.getAttribute('data-reset') === '1',
      'the replaced viewer reset'
    );
    await flush();

    expect(client?.getQueryData(deviceKey)).toBeUndefined();
    expect(client?.getQueryData(webhookTriggerKey)).toBeUndefined();
    expect(client?.getQueryData(profileKey)).toBeUndefined();
    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toBeUndefined();
    expect(dom.document.querySelector('[data-testid="probe"]')?.getAttribute('data-reset')).toBe(
      '1'
    );
  });

  test('a different-viewer session replacement keeps replacement profile queries from the same commit', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1'),
      () => signedInWithViewerAnswer('other@example.com', '2026-12-28T00:00:00.000Z', 'u2')
    );
    await mount(createElement(ProfileScopeProbe, { seedReplacement: true }));
    const previousKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    const replacementKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u2', reset: 0 },
    ] as const;
    client?.setQueryData(previousKey, ['previous']);

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().text === 'other@example.com', 'the replacement viewer answer');
    await flush();

    expect(client?.getQueryData(previousKey)).toBeUndefined();
    expect(client?.getQueryData(replacementKey)).toEqual(['replacement']);
    expect(dom.document.querySelector('[data-testid="probe"]')?.getAttribute('data-reset')).toBe(
      '0'
    );
  });

  test('a different-viewer session replacement keeps replacement webhook trigger queries from the same commit', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1'),
      () => signedInWithViewerAnswer('other@example.com', '2026-12-28T00:00:00.000Z', 'u2')
    );
    await mount(createElement(WebhookTriggerProbe, { seedReplacementViewerId: 'u2' }));
    const previousKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    const replacementKey = makeWebhookTriggerKey('u2', 'uts:2026-12-28T00:00:00.000Z', 0);
    client?.setQueryData(previousKey, [{ triggerId: 'previous' }]);

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => probe().text === 'other@example.com', 'the replacement viewer answer');
    await settle(
      () => webhookProbe().text.includes('replacement'),
      'the replacement webhook trigger seed'
    );
    await flush();

    expect(client?.getQueryData(previousKey)).toBeUndefined();
    expect(client?.getQueryData(replacementKey)).toEqual([{ triggerId: 'replacement' }]);
    expect(webhookProbe()).toMatchObject({ viewer: 'u2', reset: '0' });
  });

  test('a same-viewer session replacement drops webhook trigger queries from the previous reset', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    answerInOrder(
      () => signedInWithViewerAnswer('person@example.com', '2026-12-27T00:00:00.000Z', 'u1'),
      () => signedInWithViewerAnswer('person@example.com', '2026-12-28T00:00:00.000Z', 'u1')
    );
    await mount(
      createElement(WebhookTriggerProbe, {
        seedReplacementViewerId: 'u1',
        seedReplacementSession: 'uts:2026-12-28T00:00:00.000Z',
      })
    );
    const previousKey = makeWebhookTriggerKey('u1', 'uts:2026-12-27T00:00:00.000Z', 0);
    const staleReplacementKey = makeWebhookTriggerKey('u1', 'uts:2026-12-28T00:00:00.000Z', 0);
    client?.setQueryData(previousKey, [{ triggerId: 'previous' }]);

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(
      () =>
        dom?.document.querySelector('[data-testid="probe"]')?.getAttribute('data-reset') === '1',
      'the same-viewer reset'
    );
    await flush();

    expect(client?.getQueryData(previousKey)).toBeUndefined();
    expect(client?.getQueryData(staleReplacementKey)).toBeUndefined();
    expect(webhookProbe()).toMatchObject({
      viewer: 'u1',
      reset: '1',
      text: JSON.stringify([{ triggerId: 'replacement' }]),
    });
  });

  test('a peer sign-out clears cached cloud agent profile queries', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const peerCheck = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer, () => peerCheck.promise);
    await mount();
    const legacyKey = [
      ['agentProfiles', 'list'],
      { input: { organizationId: undefined }, type: 'query' },
    ] as const;
    const viewerKey = [
      ['agentProfiles', 'vars'],
      { input: { profileId: 'profile-1' }, type: 'query' },
      { viewer: 'u1', reset: 0 },
    ] as const;
    const otherKey = [['cloudAgentSettings', 'get'], { input: {}, type: 'query' }] as const;
    client?.setQueryData(legacyKey, { profiles: ['legacy'] });
    client?.setQueryData(viewerKey, [{ key: 'TOKEN', value: 'non-secret', isSecret: false }]);
    client?.setQueryData(otherKey, { organizationId: null });

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });

    expect(client?.getQueryData(legacyKey)).toBeUndefined();
    expect(client?.getQueryData(viewerKey)).toBeUndefined();
    expect(client?.getQueryData(otherKey)).toEqual({ organizationId: null });

    await act(async () => {
      peerCheck.resolve(endedAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().status === 'unauthenticated', 'the peer sign-out answer');
  });

  test('a peer sign-out cancels and removes personal Kilo Pass queries', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const peerCheck = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer, () => peerCheck.promise);
    await mount();
    const late = Promise.withResolvers<{ entries: string[] }>();
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const inFlight = client!
      .fetchQuery({
        queryKey: KILO_PASS_HISTORY_KEY,
        queryFn: () => {
          markStarted();
          return late.promise;
        },
      })
      .catch(error => error);
    await act(async () => {
      await started;
    });
    expect(client?.getQueryState(KILO_PASS_HISTORY_KEY)?.fetchStatus).toBe('fetching');
    client?.setQueryData(KILO_PASS_STATE_KEY, { subscription: null });
    client?.setQueryData(ORGANIZATION_KILO_PASS_KEY, { usage: 1 });

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });

    expect(client?.getQueryData(KILO_PASS_STATE_KEY)).toBeUndefined();
    expect(client?.getQueryData(ORGANIZATION_KILO_PASS_KEY)).toEqual({ usage: 1 });
    late.resolve({ entries: ['previous-account'] });
    await act(async () => {
      await inFlight;
    });
    await flush();
    expect(client?.getQueryData(KILO_PASS_HISTORY_KEY)).toBeUndefined();

    await act(async () => {
      peerCheck.resolve(endedAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    await settle(() => probe().status === 'unauthenticated', 'the signed-out peer answer');
  });

  test('a peer sign-out checks at once even before the first answer', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const mountAnswer = Promise.withResolvers<Response>();
    answerInOrder(() => mountAnswer.promise, endedAnswer);
    await render();
    await settle(() => requested.length === 1, 'the mount request');

    // The first check is still in flight and the query has no data yet.
    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    await settle(() => probe().status === 'unauthenticated', 'the peer check to sign out');
    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);

    // The replaced mount check settles afterwards with a stale signed-in answer. The stub never
    // reads `init.signal`, so only the query layer can discard that reply.
    await act(async () => {
      mountAnswer.resolve(signedInAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(probe()).toEqual({ status: 'unauthenticated', text: 'no identity' });
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
  });

  test('a peer sign-out replaces a stale check already in flight and wins', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const staleCheck = Promise.withResolvers<Response>();
    answerInOrder(signedInAnswer, () => staleCheck.promise, endedAnswer);
    await mount();

    await act(async () => {
      jest.advanceTimersByTime(61_000);
    });
    await act(async () => {
      focusManager.setFocused(false);
    });
    await act(async () => {
      focusManager.setFocused(true);
    });
    await settle(() => requested.length === 2, 'the stale focus refetch');

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    await settle(() => probe().status === 'unauthenticated', 'the peer check to sign out');
    expect(requested).toHaveLength(3);

    await act(async () => {
      staleCheck.resolve(signedInAnswer());
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(probe()).toEqual({ status: 'unauthenticated', text: 'no identity' });
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
  });

  test('bare useUser consumers share the viewer query and clear immediately on peer sign-out', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const peerCheck = Promise.withResolvers<Response>();
    let viewerReads = 0;
    answerInOrder(signedInAnswer, () => peerCheck.promise);
    readViewer = () => {
      viewerReads += 1;
      return viewerAnswer();
    };
    await render(createElement(UserProbe));
    await settle(() => probe().status === 'authenticated', 'the first session answer');
    await settle(() => userProbe().text === 'person@example.com', 'the shared viewer answer');

    expect(viewerReads).toBe(1);
    expect(userProbe()).toMatchObject({ state: 'user', loading: 'false' });

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(probe()).toEqual({ status: 'authenticated', text: 'no identity' });
    expect(userProbe()).toMatchObject({ state: 'undefined', loading: 'true', text: 'no user' });

    await act(async () => {
      peerCheck.resolve(endedAnswer());
    });
    await settle(() => probe().status === 'unauthenticated', 'the peer sign-out answer');
    expect(probe()).toEqual({ status: 'unauthenticated', text: 'no identity' });
    expect(userProbe()).toMatchObject({ state: 'null', loading: 'false', text: 'no user' });
    expect(viewerReads).toBe(1);
  });

  test('a late viewer response cannot publish after a newer status check', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const oldViewer = Promise.withResolvers<Response>();
    let viewerReads = 0;
    answerInOrder(signedInAnswer, signedInAnswer);
    readViewer = () => (++viewerReads === 1 ? oldViewer.promise : viewerAnswer('new@example.com'));
    await render();
    await settle(() => viewerReads === 1, 'the old viewer request');

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
    });
    await settle(() => probe().text === 'new@example.com', 'the new viewer answer');
    await act(async () => {
      oldViewer.resolve(viewerAnswer('old@example.com'));
      await jest.advanceTimersByTimeAsync(25);
    });

    expect(probe()).toEqual({ status: 'authenticated', text: 'new@example.com' });
  });

  test('a failed viewer read offers a retry instead of waiting forever', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    environmentManager.setIsServer(() => false);
    answerInOrder(signedInAnswer);
    let viewerAvailable = false;
    readViewer = () => (viewerAvailable ? viewerAnswer() : new Response('{}', { status: 500 }));
    await render();
    await settle(() => probe().status === 'authenticated', 'the session answer');
    // The query layer retries the failed read on its own before it settles as an error.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10_000);
    });
    await settle(
      () => dom?.document.querySelector('[role="status"]') != null,
      'the unavailable viewer banner'
    );

    const banner = dom.document.querySelector('[role="status"]');
    expect(banner?.textContent).toContain("We couldn't load your account. Nothing was signed out.");
    expect(probe()).toEqual({ status: 'authenticated', text: 'no identity' });
    expect(requested).toEqual([SESSION_PATH]);

    viewerAvailable = true;
    await act(async () => {
      banner?.querySelector('button')?.click();
    });
    await settle(() => probe().text === 'person@example.com', 'the retried viewer answer');
    expect(dom.document.querySelector('[role="status"]')).toBeNull();
    // The retry reads the account again; it never repeats or ends the session check.
    expect(requested).toEqual([SESSION_PATH]);
  });

  test('a null viewer answer (401/403) rechecks session status on retry instead of looping 401s', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    environmentManager.setIsServer(() => false);
    answerInOrder(
      signedInAnswer,
      () => new Response(JSON.stringify({ status: 'ended' }), { status: 401 })
    );
    readViewer = () => new Response('{}', { status: 401 });
    await render();
    await settle(
      () => dom?.document.querySelector('[role="status"]') != null,
      'the unavailable viewer banner'
    );

    const banner = dom.document.querySelector('[role="status"]');
    expect(requested).toEqual([SESSION_PATH]);

    await act(async () => {
      banner?.querySelector('button')?.click();
    });
    await settle(() => probe().status === 'unauthenticated', 'the session recheck answer');
    expect(requested).toEqual([SESSION_PATH, SESSION_PATH]);
  });

  test('other storage writes check nothing, and an unmounted provider stops listening', async () => {
    jest.useFakeTimers({ now: START });
    dom = installDom();
    const added = jest.spyOn(dom.window, 'addEventListener');
    const removed = jest.spyOn(dom.window, 'removeEventListener');
    answerInOrder(signedInAnswer, signedInAnswer);
    await mount();

    await act(async () => {
      dispatchStorage('nextauth.message', '{"event":"session","data":{"trigger":"getSession"}}');
      dispatchStorage('kilo.other', PEER_SIGN_OUT);
      dispatchStorage(null, null);
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(requested).toEqual([SESSION_PATH]);

    const storageListeners = added.mock.calls
      .filter(([type]) => type === 'storage')
      .map(([, listener]) => listener);
    expect(storageListeners.length).toBeGreaterThan(0);
    await act(async () => {
      root?.unmount();
    });
    root = undefined;
    for (const listener of storageListeners) {
      expect(removed).toHaveBeenCalledWith('storage', listener);
    }

    await act(async () => {
      dispatchStorage('nextauth.message', PEER_SIGN_OUT);
      await jest.advanceTimersByTimeAsync(25);
    });
    expect(requested).toEqual([SESSION_PATH]);
  });
});
