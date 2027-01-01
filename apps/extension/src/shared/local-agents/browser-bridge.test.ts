/* eslint-disable eslint/max-statements, max-lines, max-lines-per-function, max-expects, require-await, typescript/require-await, typescript-eslint/consistent-type-definitions -- one fake runtime serves every protocol branch, and its recorders read as one table */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  AGENT_TAB_OUTSIDE_GROUP_ERROR,
  SENSITIVE_REASON,
  UNSERVED_BROWSER_TOOL_NAMES,
  createStepTokenStore,
  dropTargetSchema,
  hashStepTokenArguments,
} from '../browser-agent-checks';
import type { StepTokenIssue, StepTokenStore } from '../browser-agent-checks';
import { TAB_BUSY_ERROR, TAB_TAKEN_ERROR } from '../browser-caller';
import type { BrowserCaller } from '../browser-caller';
import { BROWSER_TOOL_CONTRACT } from '../browser-tool-contract';
import type { BrowserToolRunInput, BrowserToolRunOutcome } from '../browser-runtime';
import type { BrowserShareTabResult, BrowserTabGroupSessionSummary } from '../browser-tab-groups';
import { BROWSER_TOOL_CONTRACT_SHA } from './envelope';
import { createRuntimeBrowserBridge } from './browser-bridge';
import type { LocalAgentBrowserBridge, LocalAgentBrowserRuntime } from './browser-bridge';
import { LOCAL_AGENT_ERROR_CODES } from './jsonrpc';

const CONTROLLER = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const HANDLE = '11111111-2222-4333-8444-555555555555';
const SECOND_HANDLE = '99999999-8888-4777-8666-555555555555';

type FakeRuntime = {
  readonly closed: string[];
  readonly disposed: string[];
  readonly disposedTabs: number[];
  readonly opened: { controllerId: string; sessionHandle: string; title: string }[];
  readonly ownTabs: { sessionHandle: string }[];
  readonly released: string[];
  readonly releasedTabs: { caller: string; tabId: number }[];
  readonly run: BrowserToolRunInput[];
  readonly runtime: LocalAgentBrowserRuntime;
  readonly sessions: Map<string, { ended: boolean; tabs: number[] }>;
};

const callerKey = (caller: BrowserCaller): string =>
  caller.kind === 'agent' ? `${caller.controllerId}:${caller.sessionHandle}` : caller.kind;

const createFakeRuntime = (
  options: {
    readonly outcome?: ((input: BrowserToolRunInput) => BrowserToolRunOutcome) | undefined;
    /** Settles when the sessions an earlier service worker stored are back; already settled by default. */
    readonly restored?: Promise<void> | undefined;
    readonly share?: BrowserShareTabResult | undefined;
    /** What `tabInfo` reports; the default is a tab that finished its navigation. */
    readonly tabInfo?: { readonly title: string; readonly url: string } | undefined;
  } = {}
): FakeRuntime => {
  const sessions = new Map<string, { ended: boolean; tabs: number[] }>();
  const opened: { controllerId: string; sessionHandle: string; title: string }[] = [];
  const closed: string[] = [];
  const disposed: string[] = [];
  const released: string[] = [];
  const releasedTabs: { caller: string; tabId: number }[] = [];
  const run: BrowserToolRunInput[] = [];
  const ownTabs: { sessionHandle: string }[] = [];
  const disposedTabs: number[] = [];

  const summaries = (): BrowserTabGroupSessionSummary[] =>
    [...sessions.entries()].map(([sessionHandle, session]) => ({
      ended: session.ended,
      sessionHandle,
      tabs: [...session.tabs],
      title: 'Work',
    }));

  const runtime: LocalAgentBrowserRuntime = {
    adoptEnded: async ({ sessionHandle }) => {
      const adopted = [...sessions.entries()].find(([, session]) => session.ended);

      if (adopted === undefined) {
        return { kind: 'none' };
      }

      const [endedHandle, state] = adopted;
      const existing = sessions.get(sessionHandle);

      sessions.delete(endedHandle);
      sessions.set(sessionHandle, {
        ended: false,
        tabs: [...(existing?.tabs ?? []), ...state.tabs],
      });

      return { groupId: 3, kind: 'adopted' };
    },
    closeSession: async ({ sessionHandle }) => {
      const session = sessions.get(sessionHandle);

      if (session !== undefined) {
        session.ended = true;
      }

      closed.push(sessionHandle);
    },
    disposeCaller: (caller: BrowserCaller) => {
      disposed.push(callerKey(caller));

      return 1;
    },
    disposeTab: async (tabId: number) => {
      disposedTabs.push(tabId);

      for (const session of sessions.values()) {
        session.tabs = session.tabs.filter(id => id !== tabId);
      }
    },
    listSessions: () => summaries(),
    openSession: async input => {
      // Like the controller: reopening a handle revives it with the tabs it already had.
      const existing = sessions.get(input.sessionHandle);

      sessions.set(input.sessionHandle, { ended: false, tabs: [...(existing?.tabs ?? [])] });
      opened.push(input);

      return {};
    },
    openSessionTab: async input => {
      ownTabs.push(input);

      const tabId = 77;

      sessions.get(input.sessionHandle)?.tabs.push(tabId);

      return { groupId: 42, tabId, title: '', url: 'about:blank' };
    },
    releaseCaller: (caller: BrowserCaller) => {
      released.push(callerKey(caller));

      return 1;
    },
    releaseTab: ({ caller, tabId }) => {
      releasedTabs.push({ caller: callerKey(caller), tabId });
    },
    restoreSessions: () => options.restored ?? Promise.resolve(),
    runTool: async input => {
      run.push(input);

      return options.outcome?.(input) ?? { kind: 'result', result: { ok: true, value: 'ok' } };
    },
    shareActiveTab: async ({ sessionHandle }) => {
      const shared = options.share ?? { kind: 'shared', tabId: 5 };

      if (shared.kind === 'shared') {
        sessions.get(sessionHandle)?.tabs.push(shared.tabId);
      }

      return shared;
    },
    tabInfo: async () =>
      options.tabInfo ?? { title: 'Started', url: 'https://app.example.com/next' },
  };

  return {
    closed,
    disposed,
    disposedTabs,
    opened,
    ownTabs,
    released,
    releasedTabs,
    run,
    runtime,
    sessions,
  };
};

/**
 * A fake runtime's download outcome over a real token store: the first call
 * issues a token bound to the call it names, and only a repeat carrying that
 * exact token is answered as the approved run — so redemption is what the
 * caller's assertion is about, not a canned second answer.
 */
const approvalOutcome =
  (tokens: StepTokenStore, binding: StepTokenIssue) =>
  (input: BrowserToolRunInput): BrowserToolRunOutcome => {
    const [presented] = input.agent?.sensitive ?? [];

    if (presented !== undefined && tokens.take(presented, [binding]).ok) {
      return {
        kind: 'result',
        result: { ok: true, value: 'report.txt: The file was downloaded.' },
      };
    }

    return {
      afterAction: true,
      items: [{ class: 'sensitive', origin: binding.origin, reason: binding.reason }],
      kind: 'needs_permission',
      result: { ok: true, value: '' },
      stepToken: tokens.issue(binding),
    };
  };

const openAndShare = async (bridge: LocalAgentBrowserBridge, sessionHandle = HANDLE) => {
  await bridge.openSession({ controllerId: CONTROLLER, sessionHandle, title: 'Work' });
  await bridge.shareActiveTab({ controllerId: CONTROLLER, sessionHandle });
};

const sessionOf = (fake: FakeRuntime, sessionHandle = HANDLE) => {
  const session = fake.sessions.get(sessionHandle);

  if (session === undefined) {
    throw new Error('missing fake session');
  }

  return session;
};

const refusalSchema = z.object({
  code: z.number(),
  data: z.record(z.string(), z.unknown()).optional(),
  message: z.string(),
});

/** The protocol error a bridge call rejected with, parsed so the test reads a checked shape. */
const rejectionOf = async (
  call: Promise<unknown>
): Promise<z.infer<typeof refusalSchema> | undefined> => {
  try {
    await call;

    return undefined;
  } catch (error) {
    const parsed = refusalSchema.safeParse(error);

    return parsed.success ? parsed.data : undefined;
  }
};

const navigateParams = (sessionHandle = HANDLE) => ({
  arguments: { url: 'https://app.example.com/next' },
  authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
  name: 'browser_navigate',
  sessionHandle,
});

const snapshotParams = (sessionHandle = HANDLE) => ({
  arguments: {},
  authorized: [{ class: 'read', origin: 'https://app.example.com' }],
  name: 'browser_snapshot',
  sessionHandle,
});

describe('local agent browser bridge', () => {
  it('opens a session, runs the call on its group tab, and releases the lease', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });
    await bridge.shareActiveTab({ controllerId: CONTROLLER, sessionHandle: HANDLE });

    const result = await bridge.callTool(CONTROLLER, snapshotParams());

    expect(fake.opened).toStrictEqual([
      { controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' },
    ]);
    expect(fake.run).toHaveLength(1);
    expect(fake.run[0]).toMatchObject({
      arguments: {},
      caller: { controllerId: CONTROLLER, kind: 'agent', sessionHandle: HANDLE },
      tabId: 5,
      toolName: 'browser_snapshot',
    });
    expect(fake.run[0]?.agent).toStrictEqual({
      authorized: [{ class: 'read', origin: 'https://app.example.com' }],
    });
    expect(result).toStrictEqual({ content: [{ text: 'ok', type: 'text' }] });
    // Turn end: only this call's tab is released, so the session's other tabs keep their leases.
    expect(fake.releasedTabs).toStrictEqual([{ caller: `${CONTROLLER}:${HANDLE}`, tabId: 5 }]);
    expect(fake.released).toStrictEqual([]);
  });

  it('keeps the session lease while another of its calls on the tab still runs', async () => {
    const fake = createFakeRuntime();
    const pending: (() => void)[] = [];
    const runtime: LocalAgentBrowserRuntime = {
      ...fake.runtime,
      runTool: async input => {
        const { promise, resolve } = Promise.withResolvers<void>();

        pending.push(resolve);
        await promise;

        return fake.runtime.runTool(input);
      },
    };
    const bridge = createRuntimeBrowserBridge({ runtime: () => runtime });

    await openAndShare(bridge);

    // A model step with two tool calls: the CLI sends both at once on the session's tab.
    const first = bridge.callTool(CONTROLLER, snapshotParams());
    const second = bridge.callTool(CONTROLLER, snapshotParams());

    await vi.waitFor(() => {
      expect(pending).toHaveLength(2);
    });
    pending[0]?.();
    await first;

    // The second call still runs on the tab: the lease must not be free for another caller yet.
    expect(fake.releasedTabs).toStrictEqual([]);

    pending[1]?.();
    await second;
    expect(fake.releasedTabs).toStrictEqual([{ caller: `${CONTROLLER}:${HANDLE}`, tabId: 5 }]);
  });

  it('prefers the browser\u2019s active tab when the session owns it', async () => {
    const fake = createFakeRuntime({ share: { kind: 'shared', tabId: 5 } });
    const bridge = createRuntimeBrowserBridge({
      activeTabId: async () => 9,
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    fake.sessions.get(HANDLE)?.tabs.push(9);
    await bridge.callTool(CONTROLLER, snapshotParams());

    expect(fake.run[0]?.tabId).toBe(9);
  });

  it('falls back to the newest group tab when the active tab is outside the session', async () => {
    const fake = createFakeRuntime({ share: { kind: 'shared', tabId: 5 } });
    const bridge = createRuntimeBrowserBridge({
      activeTabId: async () => 7,
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    fake.sessions.get(HANDLE)?.tabs.push(8);
    await bridge.callTool(CONTROLLER, snapshotParams());

    expect(fake.run[0]?.tabId).toBe(8);
  });

  it('targets a single-tab session without reading the active tab', async () => {
    const fake = createFakeRuntime();
    const activeTabId = vi.fn(async () => 9);
    const bridge = createRuntimeBrowserBridge({ activeTabId, runtime: () => fake.runtime });

    await openAndShare(bridge);
    await bridge.callTool(CONTROLLER, snapshotParams());

    expect(activeTabId).not.toHaveBeenCalled();
    expect(fake.run[0]?.tabId).toBe(5);
  });

  it.each([
    { label: 'zero', params: navigateParams(), tabs: [] },
    { label: 'one', params: snapshotParams(), tabs: [5] },
    { label: 'many', params: snapshotParams(), tabs: [5, 9] },
  ])(
    'scans the runtime session list before and after a tool call with $label tabs',
    async ({ params, tabs }) => {
      const fake = createFakeRuntime();
      const bridge = createRuntimeBrowserBridge({
        activeTabId: async () => 9,
        runtime: () => fake.runtime,
      });

      await openAndShare(bridge);
      sessionOf(fake).tabs = [...tabs];
      const listSessions = vi.spyOn(fake.runtime, 'listSessions');

      await bridge.callTool(CONTROLLER, params);

      expect(listSessions.mock.calls).toStrictEqual([[], []]);
    }
  );

  it('blocks a tool that cannot start a tab when the session has none', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const blocked = await rejectionOf(bridge.callTool(CONTROLLER, snapshotParams()));

    expect(blocked).toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.blocked });
    expect(blocked?.message).toBe('This session has no tab yet. Navigate to a page first.');
    expect(fake.run).toStrictEqual([]);
    expect(fake.ownTabs).toStrictEqual([]);
  });

  it('opens one inactive tab for a navigate on an empty session and keeps the user\u2019s tab', async () => {
    const fake = createFakeRuntime();
    const activeTabId = vi.fn(async () => 5);
    const bridge = createRuntimeBrowserBridge({ activeTabId, runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const result = await bridge.callTool(CONTROLLER, navigateParams());

    // The tab opens blank and grouped, and the call navigates it.
    // A tab opened at the destination would let Chrome start a download before the gate ran.
    expect(fake.ownTabs).toStrictEqual([{ sessionHandle: HANDLE }]);
    expect(fake.run).toHaveLength(1);
    expect(fake.run[0]).toMatchObject({
      arguments: { url: 'https://app.example.com/next' },
      caller: { sessionHandle: HANDLE },
      tabId: 77,
      toolName: 'browser_navigate',
    });
    expect(result).toStrictEqual({ content: [{ text: 'ok', type: 'text' }] });
    // A tab the agent opens for itself is not a share: the user's active tab is never even read.
    expect(activeTabId).not.toHaveBeenCalled();
    expect(fake.disposedTabs).toStrictEqual([]);
  });

  it('refuses a first navigate to a URL no grant can name and opens nothing', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const blocked = await rejectionOf(
      bridge.callTool(CONTROLLER, {
        ...navigateParams(),
        arguments: { url: 'data:text/html,<h1>off-grant</h1>' },
        authorized: [],
      })
    );

    expect(blocked).toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.blocked });
    // No grant can cover a page the debugger could not attach to, so no tab is left behind.
    expect(fake.ownTabs).toStrictEqual([]);
    expect(fake.run).toStrictEqual([]);
  });

  it('opens no tab at all when the navigate is refused', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      bridge.callTool(CONTROLLER, {
        ...navigateParams(),
        authorized: [{ class: 'read', origin: 'https://app.example.com' }],
      })
    ).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.needsPermission,
      data: { items: [{ class: 'navigate', origin: 'https://app.example.com' }] },
    });
    // The gate decides before any tab exists, so a refusal leaves nothing behind.
    expect(fake.ownTabs).toStrictEqual([]);
    expect(fake.run).toStrictEqual([]);
  });

  it('refuses a first navigate with no URL rather than opening a blank tab', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const blocked = await rejectionOf(
      bridge.callTool(CONTROLLER, { ...navigateParams(), arguments: {} })
    );

    expect(blocked).toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.blocked });
    expect(fake.ownTabs).toStrictEqual([]);
  });

  it('opens the tab browser_tabs new asks for on an empty session', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const result = await bridge.callTool(CONTROLLER, {
      arguments: { action: 'new', url: 'https://app.example.com/start' },
      authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
      name: 'browser_tabs',
      sessionHandle: HANDLE,
    });

    // The tab opens blank and grouped, and the requested url loads through the guarded navigate path.
    expect(fake.ownTabs).toStrictEqual([{ sessionHandle: HANDLE }]);
    expect(fake.run).toHaveLength(1);
    expect(fake.run[0]).toMatchObject({
      arguments: { url: 'https://app.example.com/start' },
      tabId: 77,
      toolName: 'browser_navigate',
    });
    expect(result).toStrictEqual({
      content: [
        {
          // The payload describes the tab after its navigation.
          text: JSON.stringify({
            selected: true,
            tabId: 77,
            title: 'Started',
            url: 'https://app.example.com/next',
          }),
          type: 'text',
        },
      ],
    });
  });

  it('runs browser_tabs new as a guarded navigate that still binds the tabs call', async () => {
    // The real store: the fake issues one token bound to the step the bridge names, and only a repeat carrying that
    // Exact token redeems it — so the assertion is about redemption, not about a canned outcome.
    const tokens = createStepTokenStore({});
    const binding = {
      argumentHash: hashStepTokenArguments({
        action: 'new',
        url: 'https://app.example.com/report.txt',
      }),
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.download,
      session: HANDLE,
      tabId: 77,
      toolName: 'browser_tabs',
    };
    const fake = createFakeRuntime({ outcome: approvalOutcome(tokens, binding) });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const params = {
      arguments: { action: 'new', url: 'https://app.example.com/report.txt' },
      authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
      name: 'browser_tabs',
      sessionHandle: HANDLE,
    };

    // The first call opens the session's tab and loads the url under the guard, which stops the download and asks.
    const guarded = await rejectionOf(bridge.callTool(CONTROLLER, params));

    expect(guarded).toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.needsPermission,
      data: { afterAction: true },
    });
    const token = z.string().parse(guarded?.data?.['stepToken']);

    expect(fake.run[0]).toMatchObject({
      arguments: { url: 'https://app.example.com/report.txt' },
      // The step the model made, not the navigate the transport ran for it.
      step: {
        arguments: { action: 'new', url: 'https://app.example.com/report.txt' },
        toolName: 'browser_tabs',
      },
      tabId: 77,
      toolName: 'browser_navigate',
    });

    // The CLI repeats the `browser_tabs` call it sent; the runtime finds the token and the tab that step opened.
    const approved = await bridge.callTool(CONTROLLER, {
      ...params,
      sensitive: [token],
    });

    expect(fake.ownTabs).toHaveLength(1);
    expect(fake.run).toHaveLength(2);
    expect(fake.run[1]).toMatchObject({
      agent: { sensitive: [token] },
      arguments: { action: 'new', url: 'https://app.example.com/report.txt' },
      // The repeat is the model's own call: the step names it, so the runtime keeps driving the tab it opened.
      step: {
        arguments: { action: 'new', url: 'https://app.example.com/report.txt' },
        toolName: 'browser_tabs',
      },
      tabId: 77,
      toolName: 'browser_tabs',
    });
    expect(approved).toStrictEqual({
      content: [{ text: 'report.txt: The file was downloaded.', type: 'text' }],
    });
    // The token was redeemed by the repeat: the same token cannot approve a second call.
    expect(tokens.take(token, [binding]).ok).toBe(false);
    expect(tokens.size()).toBe(0);
  });

  it('binds the model’s own step for browser_tabs new on a session that already has a tab', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    const url = 'https://app.example.com/report.txt';

    await bridge.callTool(CONTROLLER, {
      arguments: { action: 'new', url },
      authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
      name: 'browser_tabs',
      sessionHandle: HANDLE,
    });

    // The runtime runs this as the navigate on the tab it opens; the step is still the call the model made, so a
    // Refusal names `browser_tabs` and binds the arguments the model can send again.
    expect(fake.run[0]).toMatchObject({
      arguments: { action: 'new', url },
      step: { arguments: { action: 'new', url }, toolName: 'browser_tabs' },
      tabId: 5,
      toolName: 'browser_tabs',
    });
    // The runtime opens the tab it needs; the bridge never opens one behind its back.
    expect(fake.ownTabs).toStrictEqual([]);
  });

  it('reports the navigation that failed instead of a tab that never loaded', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        kind: 'result',
        result: { error: 'net::ERR_NAME_NOT_RESOLVED', ok: false },
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const result = await bridge.callTool(CONTROLLER, {
      arguments: { action: 'new', url: 'https://app.example.com/missing' },
      authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
      name: 'browser_tabs',
      sessionHandle: HANDLE,
    });

    // The tab exists, so `selected: true` would read as success; the model needs the load error it must act on.
    expect(result).toStrictEqual({
      content: [{ text: 'net::ERR_NAME_NOT_RESOLVED', type: 'text' }],
      isError: true,
    });
  });

  it('falls back to the opened url when the browser withholds it', async () => {
    const fake = createFakeRuntime({ tabInfo: { title: '', url: '' } });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const result = await bridge.callTool(CONTROLLER, {
      arguments: { action: 'new' },
      authorized: [],
      name: 'browser_tabs',
      sessionHandle: HANDLE,
    });

    // An `about:blank` tab reports no url without the `tabs` permission, which is not a tab at the empty url.
    expect(result).toStrictEqual({
      content: [
        {
          text: JSON.stringify({ selected: true, tabId: 77, title: '', url: 'about:blank' }),
          type: 'text',
        },
      ],
    });
  });

  it('refuses browser_tabs new without a navigate grant and opens nothing', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      bridge.callTool(CONTROLLER, {
        arguments: { action: 'new', url: 'https://pay.example.com/checkout' },
        authorized: [],
        name: 'browser_tabs',
        sessionHandle: HANDLE,
      })
    ).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.needsPermission,
      data: { items: [{ class: 'navigate', origin: 'https://pay.example.com' }] },
    });
    expect(fake.ownTabs).toStrictEqual([]);
  });

  it('refuses browser_tabs new at a URL no grant can name', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    const blocked = await rejectionOf(
      bridge.callTool(CONTROLLER, {
        arguments: { action: 'new', url: 'view-source:https://app.example.com/' },
        authorized: [{ class: 'navigate', origin: 'https://app.example.com' }],
        name: 'browser_tabs',
        sessionHandle: HANDLE,
      })
    );

    expect(blocked).toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.blocked });
    expect(fake.ownTabs).toStrictEqual([]);
  });

  it('answers session_lost for a handle no session holds, so the CLI may open a new one', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.sessionLost,
      message: 'This agent session is no longer open in the browser.',
    });
    expect(fake.run).toStrictEqual([]);
  });

  it('waits for the sessions an earlier service worker stored before it judges the handle', async () => {
    const restored = Promise.withResolvers<void>();
    const fake = createFakeRuntime({ restored: restored.promise });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });
    const call = bridge.callTool(CONTROLLER, snapshotParams());

    // The restarted worker reads storage.session; the session and its tab come back only then.
    await Promise.resolve();
    expect(fake.run).toStrictEqual([]);
    fake.sessions.set(HANDLE, { ended: false, tabs: [5] });
    restored.resolve();

    await expect(call).resolves.toMatchObject({ content: [{ text: 'ok', type: 'text' }] });
    expect(fake.run).toMatchObject([{ tabId: 5, toolName: 'browser_snapshot' }]);
  });

  it('maps needs_permission with its items and step token onto -32010', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        items: [
          { class: 'sensitive', origin: 'https://app.example.com', reason: 'typing a password' },
        ],
        kind: 'needs_permission',
        result: { error: 'needs permission', ok: false },
        step: { argumentsHash: 'hash:12', tool: 'browser_click' },
        stepToken: 'step-1',
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    const refusal = await rejectionOf(bridge.callTool(CONTROLLER, snapshotParams()));

    expect(refusal).toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.needsPermission,
      data: {
        items: [
          { class: 'sensitive', origin: 'https://app.example.com', reason: 'typing a password' },
        ],
        // The step the approval is for travels with the need, so the CLI binds its token to that call.
        step: { argumentsHash: 'hash:12', tool: 'browser_click' },
        stepToken: 'step-1',
      },
    });
    // A pre-action need carries no `afterAction`: the CLI may retry it.
    expect(refusal?.data?.['afterAction']).toBeUndefined();
  });

  it('marks a post-action refusal so the CLI never replays the action', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        afterAction: true,
        items: [
          { class: 'sensitive', origin: 'https://app.example.com', reason: 'downloading a file' },
        ],
        kind: 'needs_permission',
        result: { error: 'needs permission', ok: false },
        stepToken: 'step-download',
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.needsPermission,
      data: {
        afterAction: true,
        items: [
          { class: 'sensitive', origin: 'https://app.example.com', reason: 'downloading a file' },
        ],
        stepToken: 'step-download',
      },
    });
  });

  it('maps origin_changed onto -32012 with both origins', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        from: 'https://app.example.com',
        kind: 'origin_changed',
        result: { error: 'origin changed', ok: false },
        to: 'https://other.example.com',
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.originChanged,
      data: { from: 'https://app.example.com', to: 'https://other.example.com' },
    });
  });

  it('maps a busy tab, a taken tab and a refused group onto their codes', async () => {
    const withError = (error: string) => {
      const fake = createFakeRuntime({
        outcome: () => ({ kind: 'result', result: { error, ok: false } }),
      });

      return createRuntimeBrowserBridge({ runtime: () => fake.runtime });
    };

    const busy = withError(TAB_BUSY_ERROR);
    await openAndShare(busy);
    await expect(busy.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.tabBusy,
    });

    const taken = withError(TAB_TAKEN_ERROR);
    await openAndShare(taken);
    await expect(taken.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.tabTaken,
    });

    const outside = withError(AGENT_TAB_OUTSIDE_GROUP_ERROR);
    await openAndShare(outside);
    await expect(outside.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.blocked,
    });
  });

  it('maps a take-over thrown by the tab session before the tool ran onto tab_taken', async () => {
    const fake = createFakeRuntime({
      outcome: () => {
        throw new Error(TAB_TAKEN_ERROR);
      },
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.tabTaken,
      message: TAB_TAKEN_ERROR,
    });
    expect(fake.releasedTabs).toHaveLength(1);
  });

  it('answers Playwright code with unsupported_in_browser before the gate runs', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    const refusal = await rejectionOf(
      bridge.callTool(CONTROLLER, {
        arguments: { code: 'async (page) => page.title()' },
        authorized: [],
        name: 'browser_run_code_unsafe',
        sessionHandle: HANDLE,
      })
    );

    expect(refusal?.code).toBe(LOCAL_AGENT_ERROR_CODES.unsupportedInBrowser);
    expect(refusal?.message).toContain('browser_evaluate');
    expect(fake.run).toStrictEqual([]);
  });

  it.each(['kilo_browser_click', 'kilo_browser_evaluate', 'kilo_browser_take_screenshot'])(
    'runs no %s, a name the contract does not offer',
    async name => {
      const fake = createFakeRuntime();
      const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

      await openAndShare(bridge);

      await expect(
        bridge.callTool(CONTROLLER, { ...snapshotParams(), name })
      ).resolves.toStrictEqual({
        content: [{ text: `Unknown browser tool: ${name}.`, type: 'text' }],
        isError: true,
      });
      expect(fake.run).toStrictEqual([]);
    }
  );

  it('returns an ordinary tool failure as an error result, not a protocol error', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({ kind: 'result', result: { error: 'No element matches e99.', ok: false } }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).resolves.toStrictEqual({
      content: [{ text: 'No element matches e99.', type: 'text' }],
      isError: true,
    });
  });

  it('maps a tool this browser cannot run onto unsupported_in_browser', async () => {
    const error =
      'browser_drag is not available in Firefox: this browser exposes no debugger protocol.';
    const fake = createFakeRuntime({
      outcome: () => ({ kind: 'unsupported', result: { error, ok: false } }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.unsupportedInBrowser,
      message: error,
    });
  });

  it('carries the withheld frame origins in _meta', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        kind: 'result',
        result: { ok: true, value: 'snapshot' },
        withheldFrames: ['https://pay.example.com'],
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).resolves.toStrictEqual({
      _meta: { withheldFrames: ['https://pay.example.com'] },
      content: [{ text: 'snapshot', type: 'text' }],
    });
  });

  it('sends a screenshot as an image plus its text line', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        kind: 'result',
        result: {
          ok: true,
          value: {
            dataUrl: 'data:image/png;base64,aGVsbG8=',
            mediaType: 'image/png',
            text: 'Screenshot captured.',
          },
        },
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(
      bridge.callTool(CONTROLLER, { ...snapshotParams(), name: 'browser_take_screenshot' })
    ).resolves.toStrictEqual({
      content: [
        { data: 'aGVsbG8=', mimeType: 'image/png', type: 'image' },
        { text: 'Screenshot captured.', type: 'text' },
      ],
    });
  });

  it('keeps a page value shaped like a screenshot as text', async () => {
    const value = {
      dataUrl: 'data:text/html;base64,aGVsbG8=',
      mediaType: 'text/html',
      text: 'Screenshot captured.',
    };
    const fake = createFakeRuntime({
      outcome: () => ({ kind: 'result', result: { ok: true, value } }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(
      bridge.callTool(CONTROLLER, { ...snapshotParams(), name: 'browser_evaluate' })
    ).resolves.toStrictEqual({ content: [{ text: JSON.stringify(value), type: 'text' }] });

    const unknownFormat = await bridge.callTool(CONTROLLER, {
      ...snapshotParams(),
      name: 'browser_take_screenshot',
    });

    expect(JSON.stringify(unknownFormat)).not.toContain('text/html');
  });

  it('serializes an object value as the text the model reads', async () => {
    const fake = createFakeRuntime({
      outcome: () => ({
        kind: 'result',
        result: { ok: true, value: { selected: true, tabId: 5 } },
      }),
    });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).resolves.toStrictEqual({
      content: [{ text: '{"selected":true,"tabId":5}', type: 'text' }],
    });
  });

  it('ends the session on close and refuses the next call as session_lost', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: async () => false,
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    await bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });

    expect(fake.closed).toStrictEqual([HANDLE]);
    // The lease and the refs go with the session; the group keeps its tabs for adoption.
    expect(fake.disposed).toStrictEqual([`${CONTROLLER}:${HANDLE}`]);
    expect(fake.sessions.get(HANDLE)?.tabs).toStrictEqual([5]);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.sessionLost,
    });
  });

  it('serves a reopened session even when the stopped lookup remembers its handle', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: () => true,
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    await bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });
    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).resolves.toMatchObject({
      content: [{ type: 'text' }],
    });
  });

  it('ends every session on Stop all and answers user_stopped through an async lookup', async () => {
    const fake = createFakeRuntime();
    const stopped = new Set<string>();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: async sessionHandle => stopped.has(sessionHandle),
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge, HANDLE);
    await openAndShare(bridge, SECOND_HANDLE);
    stopped.add(HANDLE);
    stopped.add(SECOND_HANDLE);
    await bridge.endSessions([
      { controllerId: CONTROLLER, sessionHandle: HANDLE },
      { controllerId: CONTROLLER, sessionHandle: SECOND_HANDLE },
    ]);

    expect(fake.closed.toSorted()).toStrictEqual([HANDLE, SECOND_HANDLE].toSorted());
    expect(fake.disposed).toHaveLength(2);
    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.userStopped,
    });
  });

  it('answers user_stopped for a stopped handle through a synchronous lookup', async () => {
    const fake = createFakeRuntime();
    const stopped = new Set<string>();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: sessionHandle => stopped.has(sessionHandle),
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    await bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });
    stopped.add(HANDLE);

    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.userStopped,
    });
  });

  it('reports session_lost when a dropped controller ended the session', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: async () => false,
      runtime: () => fake.runtime,
    });

    await openAndShare(bridge);
    await bridge.endSessions([{ controllerId: CONTROLLER, sessionHandle: HANDLE }]);

    expect(fake.closed).toStrictEqual([HANDLE]);
    expect(fake.disposed).toStrictEqual([`${CONTROLLER}:${HANDLE}`]);
    await expect(bridge.callTool(CONTROLLER, snapshotParams())).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.sessionLost,
    });
  });

  it('reports session_lost for a call closed while it ran', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const fake = createFakeRuntime();
    const { runTool } = fake.runtime;
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: async () => false,
      runtime: () => ({
        ...fake.runtime,
        runTool: async input => {
          await promise;

          return runTool(input);
        },
      }),
    });

    await openAndShare(bridge);
    const call = bridge.callTool(CONTROLLER, snapshotParams());

    await bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });
    resolve();

    await expect(call).rejects.toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.sessionLost });
  });

  it('reports user_stopped for a call Stop all ended while it ran through the stopped lookup', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const fake = createFakeRuntime();
    const { runTool } = fake.runtime;
    const stopped = new Set<string>();
    const bridge = createRuntimeBrowserBridge({
      isSessionStopped: async sessionHandle => stopped.has(sessionHandle),
      runtime: () => ({
        ...fake.runtime,
        runTool: async input => {
          await promise;

          return runTool(input);
        },
      }),
    });

    await openAndShare(bridge);
    const call = bridge.callTool(CONTROLLER, snapshotParams());

    // Stop all writes the registry first, then ends the runtime session.
    stopped.add(HANDLE);
    await fake.runtime.closeSession({ sessionHandle: HANDLE });
    resolve();

    await expect(call).rejects.toMatchObject({ code: LOCAL_AGENT_ERROR_CODES.userStopped });
  });

  it.each([
    { code: LOCAL_AGENT_ERROR_CODES.userStopped, stoppedHandles: [HANDLE] },
    { code: LOCAL_AGENT_ERROR_CODES.sessionLost, stoppedHandles: [] },
  ])(
    'reports $code for an aborted TAB_TAKEN call while the runtime close is still pending',
    async ({ code, stoppedHandles }) => {
      const { promise: callStarted, resolve: startCall } = Promise.withResolvers<void>();
      const { promise: abortCall, resolve: releaseCall } = Promise.withResolvers<void>();
      const { promise: closeStarted, resolve: startClose } = Promise.withResolvers<void>();
      const { promise: finishClose, resolve: releaseClose } = Promise.withResolvers<void>();
      const fake = createFakeRuntime();
      const stopped = new Set<string>(stoppedHandles);
      const bridge = createRuntimeBrowserBridge({
        isSessionStopped: sessionHandle => stopped.has(sessionHandle),
        runtime: () => ({
          ...fake.runtime,
          closeSession: async input => {
            startClose();
            await finishClose;

            return fake.runtime.closeSession(input);
          },
          runTool: async () => {
            startCall();
            await abortCall;

            return { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };
          },
        }),
      });

      await openAndShare(bridge);
      const call = bridge.callTool(CONTROLLER, snapshotParams());
      await callStarted;

      const closing = bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });
      await closeStarted;
      releaseCall();

      await expect(call).rejects.toMatchObject({ code });

      releaseClose();
      await closing;
    }
  );

  it('lists the contract tools with their read-only flag', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });
    const list = await bridge.listTools();

    expect(list['contractSha']).toBe(BROWSER_TOOL_CONTRACT_SHA);
    expect(list['tools']).toContainEqual(
      expect.objectContaining({ name: 'browser_snapshot', readOnly: true })
    );
  });

  it('lists browser_drop with the non-empty path and target rules its handler enforces', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });
    const listed = z
      .object({
        contractSha: z.string(),
        tools: z.array(z.object({ inputSchema: z.unknown(), name: z.string() })),
      })
      .parse(await bridge.listTools());
    const drop = listed.tools.find(tool => tool.name === 'browser_drop');
    const publishedProperties = z
      .object({ properties: z.record(z.string(), z.unknown()) })
      .parse(drop?.inputSchema).properties;
    const publishedPaths = z
      .object({
        description: z.string(),
        items: z.record(z.string(), z.unknown()),
      })
      .parse(publishedProperties['paths']);
    const vendoredTarget = z
      .record(z.string(), z.unknown())
      .parse(
        z
          .object({ properties: z.record(z.string(), z.unknown()) })
          .parse(BROWSER_TOOL_CONTRACT.find(entry => entry.name === 'browser_drop')?.inputSchema)
          .properties['target']
      );
    // The rule the drop handlers apply, read from the schema they parse rather than copied from the producer.
    const targetRule = z
      .object({ minLength: z.number(), type: z.string() })
      .parse(z.toJSONSchema(dropTargetSchema, { io: 'input' }));

    // The listing a model reads states the rule the tool applies.
    expect(publishedPaths.items).toStrictEqual({ minLength: 1, type: 'string' });
    expect(publishedPaths.description).toContain('empty entry is not allowed');
    expect(publishedProperties['target']).toStrictEqual({ ...vendoredTarget, ...targetRule });
    // The vendored `target` wording is published unchanged beside the rule.
    expect(
      z.object({ description: z.string() }).parse(publishedProperties['target']).description
    ).toBe(vendoredTarget['description']);
    expect(targetRule).toStrictEqual({ minLength: 1, type: 'string' });
    // The contract itself stays verbatim, which is what keeps the handshake SHA valid.
    expect(
      z
        .object({ properties: z.record(z.string(), z.unknown()) })
        .parse(BROWSER_TOOL_CONTRACT.find(entry => entry.name === 'browser_drop')?.inputSchema)
        .properties['paths']
    ).toMatchObject({ items: { type: 'string' } });
    expect(listed.contractSha).toBe(BROWSER_TOOL_CONTRACT_SHA);
  });

  it('does not offer the one pinned tool no backend here can run', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });
    const listed = await bridge.listTools();
    const { tools } = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(listed);
    const names = tools.map(tool => tool.name);

    // The contract stays verbatim, so the handshake SHA still matches; only the offer is narrowed.
    // A caller that still sends the name is answered `unsupported_in_browser` (its own test).
    expect(names).not.toContain('browser_run_code_unsafe');
    expect(names).toHaveLength(BROWSER_TOOL_CONTRACT.length - 1);
    for (const name of UNSERVED_BROWSER_TOOL_NAMES) {
      expect(names).not.toContain(name);
    }
  });

  it('refuses a share when the browser has no active tab', async () => {
    const fake = createFakeRuntime({ share: { kind: 'no_tab' } });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      rejectionOf(bridge.shareActiveTab({ controllerId: CONTROLLER, sessionHandle: HANDLE }))
    ).resolves.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.blocked,
      message: 'The browser has no active tab to share.',
    });
  });

  it('refuses a share of a tab another agent session holds', async () => {
    const fake = createFakeRuntime({ share: { kind: 'held', tabId: 5 } });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      rejectionOf(bridge.shareActiveTab({ controllerId: CONTROLLER, sessionHandle: HANDLE }))
    ).resolves.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.blocked,
      message:
        'The active tab belongs to another agent session. Switch to another tab, then share again.',
    });
    expect(fake.sessions.get(HANDLE)?.tabs).toStrictEqual([]);
  });

  it('answers a share with the tab and its group', async () => {
    const fake = createFakeRuntime({ share: { groupId: 8, kind: 'shared', tabId: 5 } });
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      bridge.shareActiveTab({ controllerId: CONTROLLER, sessionHandle: HANDLE })
    ).resolves.toStrictEqual({ groupId: 8, tabId: 5 });
  });

  it('tells the caller when there is no ended group to adopt', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await bridge.openSession({ controllerId: CONTROLLER, sessionHandle: HANDLE, title: 'Work' });

    await expect(
      bridge.adopt({ controllerId: CONTROLLER, sessionHandle: HANDLE })
    ).resolves.toStrictEqual({ kind: 'none' });
  });

  it('lets a fresh session adopt an ended group', async () => {
    const fake = createFakeRuntime();
    const bridge = createRuntimeBrowserBridge({ runtime: () => fake.runtime });

    await openAndShare(bridge, HANDLE);
    await bridge.closeSession({ controllerId: CONTROLLER, sessionHandle: HANDLE });
    await bridge.openSession({
      controllerId: CONTROLLER,
      sessionHandle: SECOND_HANDLE,
      title: 'Next',
    });

    // The new session starts with no tab of its own; the ended group is what it adopts.
    await expect(bridge.callTool(CONTROLLER, snapshotParams(SECOND_HANDLE))).rejects.toMatchObject({
      code: LOCAL_AGENT_ERROR_CODES.blocked,
    });
    await expect(
      bridge.adopt({ controllerId: CONTROLLER, sessionHandle: SECOND_HANDLE })
    ).resolves.toStrictEqual({ groupId: 3, kind: 'adopted' });

    await expect(bridge.callTool(CONTROLLER, snapshotParams(SECOND_HANDLE))).resolves.toMatchObject(
      { content: [{ type: 'text' }] }
    );
  });
});
