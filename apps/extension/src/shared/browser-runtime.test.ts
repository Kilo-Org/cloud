/* eslint-disable max-lines, require-await, typescript/require-await, vitest/no-conditional-in-test, vitest/prefer-called-once -- fake extension APIs are async by contract and branch on the injected call shape. */
import { describe, expect, it, vi } from 'vitest';
import { SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION } from './browser-agent-probes';
import { createTabLeaseRegistry, AGENT_TAB_WAIT_MS } from './browser-tab-leases';
import { createBrowserRuntime, isAttachment } from './browser-runtime';
import type { BrowserDownloadsApi, BrowserRuntime } from './browser-runtime';
import { TAB_BUSY_ERROR, TAB_TAKEN_ERROR } from './browser-caller';
import type { BrowserCaller } from './browser-caller';
import { FIREFOX_PLATFORM_LIMIT } from './browser-tool-session';
import type { BrowserToolTabsApi } from './browser-tool-session';
import type {
  BrowserScriptingApi,
  BrowserTabInfo,
  BrowserTabsApi,
  ChromeDebuggerApi,
  ChromeDebuggerDetachListener,
  ChromeDebuggerEventListener,
} from './tab-debugger';

const TAB_ID = 7;

const panel = (conversationId: string): BrowserCaller => ({
  conversationId,
  kind: 'panel',
  panelId: 'panel-1',
});

const agent = (sessionHandle: string): BrowserCaller => ({
  controllerId: 'controller-1',
  kind: 'agent',
  sessionHandle,
});

const workflow = (runId: string): BrowserCaller => ({ kind: 'workflow', runId });

interface FakeDebugger {
  readonly api: ChromeDebuggerApi;
  readonly attachCalls: () => number;
  readonly commands: () => readonly string[];
  readonly detachCalls: () => number;
  readonly emitEvent: (method: string, params?: Record<string, unknown>) => void;
  /** Holds the next command of the named method until the test releases it. */
  readonly holdNextCommand: (method: string) => void;
  readonly releaseHeldCommand: () => void;
  /** Resolves once a held command has reached the debugger. */
  readonly whenCommandHeld: () => Promise<void>;
}

const createFakeDebugger = ({
  frameTreeUrl = 'https://example.com/',
}: { readonly frameTreeUrl?: string | undefined } = {}): FakeDebugger => {
  const commands: string[] = [];
  let attachCalls = 0;
  let detachCalls = 0;
  let heldMethod: string | undefined = undefined;
  const heldResolvers: (() => void)[] = [];
  const heldListeners: (() => void)[] = [];
  const detachListeners: ChromeDebuggerDetachListener[] = [];
  const eventListeners: ChromeDebuggerEventListener[] = [];

  const api: ChromeDebuggerApi = {
    attach: async () => {
      attachCalls += 1;
    },
    detach: async () => {
      detachCalls += 1;
    },
    getTargets: async () => [],
    onDetach: {
      addListener: listener => {
        detachListeners.push(listener);
      },
      removeListener: listener => {
        const index = detachListeners.indexOf(listener);

        if (index !== -1) {
          detachListeners.splice(index, 1);
        }
      },
    },
    onEvent: {
      addListener: listener => {
        eventListeners.push(listener);
      },
      removeListener: listener => {
        const index = eventListeners.indexOf(listener);

        if (index !== -1) {
          eventListeners.splice(index, 1);
        }
      },
    },
    sendCommand: async (_target, method, params) => {
      commands.push(method);

      // The gate asks this before an agent's page code runs: the fake page holds no protected field.
      if (params?.['expression'] === SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION) {
        return {
          result: { type: 'string', value: JSON.stringify({ closed: false, present: false }) },
        };
      }

      if (method === 'Page.getFrameTree') {
        return { frameTree: { frame: { id: 'main', url: frameTreeUrl } } };
      }

      if (method === 'Page.createIsolatedWorld') {
        return { executionContextId: 9 };
      }

      if (heldMethod === method) {
        heldMethod = undefined;

        for (const listener of heldListeners.splice(0)) {
          listener();
        }

        const { promise, resolve } = Promise.withResolvers<void>();

        heldResolvers.push(resolve);
        await promise;
      }

      return method === 'Runtime.evaluate' ? { result: { type: 'number', value: 1 } } : {};
    },
  };

  return {
    api,
    attachCalls: () => attachCalls,
    commands: () => commands,
    detachCalls: () => detachCalls,
    emitEvent: (method, params) => {
      for (const listener of eventListeners) {
        listener({ tabId: TAB_ID }, method, params);
      }
    },
    holdNextCommand: (method: string) => {
      heldMethod = method;
    },
    releaseHeldCommand: () => {
      for (const resolve of heldResolvers.splice(0)) {
        resolve();
      }
    },
    whenCommandHeld: () => {
      const { promise, resolve } = Promise.withResolvers<void>();

      heldListeners.push(resolve);
      return promise;
    },
  };
};

const createFakeTabsApi = (url = 'https://example.com/'): BrowserTabsApi => {
  const tabs = new Map<number, BrowserTabInfo>([[TAB_ID, { id: TAB_ID, title: 'Example', url }]]);

  return {
    get: async tabId => {
      const tab = tabs.get(tabId);

      if (tab === undefined) {
        throw new Error(`No tab with id: ${String(tabId)}`);
      }

      return tab;
    },
    query: async () => [...tabs.values()],
  };
};

/** The optional `downloads` permission in its granted state, which every guarded page load needs. */
const grantedDownloads = (): BrowserDownloadsApi => ({
  cancel: async () => {},
  erase: async () => {},
  onCreated: { addListener: () => {}, removeListener: () => {} },
  removeFile: async () => {},
});

const createHarness = async ({
  frameTreeUrl,
  inSession = true,
  tabUrl,
}: {
  readonly frameTreeUrl?: string;
  readonly inSession?: boolean;
  readonly tabUrl?: string;
} = {}) => {
  const debugger_ = createFakeDebugger({ frameTreeUrl });
  const leases = createTabLeaseRegistry({});
  const runtime = createBrowserRuntime({
    debuggerApi: debugger_.api,
    downloadsApi: grantedDownloads,
    leases,
    scriptingApi: undefined,
    tabsApi: createFakeTabsApi(tabUrl),
  });

  // D9: an agent reaches only its session's group, so the suite's session owns the tab from the start.
  await runtime.openSession({
    controllerId: 'controller-1',
    sessionHandle: 'session-1',
    title: 'Work',
  });

  if (inSession) {
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID });
  }

  return { debugger_, leases, runtime };
};

/** One evaluate tool call: the panel-side tool path the models reach. */
const evaluateToolCall = (runtime: BrowserRuntime, caller: BrowserCaller) =>
  runtime.runTool({
    // An agent caller is checked against the real origin first (SPEC "Permission flow").
    agent: { authorized: [{ class: 'act', origin: 'https://example.com' }] },
    arguments: { function: '() => 1' },
    caller,
    tabId: TAB_ID,
    toolName: 'kilo_browser_evaluate',
  });

describe('attachment detection', () => {
  it('parses the disposition type so an inline filename containing "attachment" is not a download', () => {
    expect(
      isAttachment({
        responseHeaders: { 'Content-Disposition': 'inline; filename="attachment-1234.pdf"' },
      })
    ).toBe(false);
  });

  it('recognizes attachment dispositions with case-insensitive names and optional whitespace', () => {
    expect(isAttachment({ responseHeaders: { 'Content-Disposition': 'attachment' } })).toBe(true);
    expect(
      isAttachment({
        responseHeaders: { 'content-disposition': 'ATTACHMENT ; filename="q4.pdf"' },
      })
    ).toBe(true);
    expect(
      isAttachment({
        responseHeaders: { 'CONTENT-DISPOSITION': 'attachment; filename=x.pdf' },
      })
    ).toBe(true);
  });

  it('ignores non-Content-Disposition headers', () => {
    expect(
      isAttachment({
        responseHeaders: {
          'Content-Type': 'application/octet-stream',
          'X-Note': 'attachment',
        },
      })
    ).toBe(false);
  });
});

describe('browser runtime', () => {
  it("shares the tab's one attachment between a workflow eval and a panel tool call", async () => {
    const { debugger_, runtime } = await createHarness({ inSession: false });

    await expect(
      runtime.evalInTab({
        caller: workflow('run-1'),
        code: 'return 1;',
        expectedOrigin: 'https://example.com',
        tabId: TAB_ID,
      })
    ).resolves.toStrictEqual({ ok: true, value: 1 });

    // The run ends its lease, and the next caller reuses the tab's attachment rather than attaching again.
    runtime.releaseCaller(workflow('run-1'));

    await expect(evaluateToolCall(runtime, panel('conversation-a'))).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });

    // One attachment for both callers: no second attach, and neither call detached.
    expect(debugger_.attachCalls()).toBe(1);
    expect(debugger_.detachCalls()).toBe(0);
    expect(debugger_.commands().filter(method => method === 'Runtime.evaluate')).toHaveLength(2);
  });

  it('reuses the workflow isolated world until the top-level document navigates', async () => {
    const { debugger_, runtime } = await createHarness({ inSession: false });
    const caller = workflow('run-1');

    await runtime.evalInTab({
      caller,
      code: 'return 1;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });
    await runtime.evalInTab({
      caller,
      code: 'return 2;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });
    expect(
      debugger_.commands().filter(method => method === 'Page.createIsolatedWorld')
    ).toHaveLength(1);

    debugger_.emitEvent('Page.frameNavigated', {
      frame: {
        id: 'main',
        securityOrigin: 'https://example.com',
        url: 'https://example.com/next',
      },
    });
    await runtime.evalInTab({
      caller,
      code: 'return 3;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });
    expect(
      debugger_.commands().filter(method => method === 'Page.createIsolatedWorld')
    ).toHaveLength(2);
  });

  it('refuses a workflow eval when the tab origin no longer matches the expected origin', async () => {
    const { debugger_, runtime } = await createHarness({
      inSession: false,
      tabUrl: 'https://other.example/',
    });

    await expect(
      runtime.evalInTab({
        caller: workflow('run-1'),
        code: 'return 1;',
        expectedOrigin: 'https://example.com',
        tabId: TAB_ID,
      })
    ).resolves.toMatchObject({
      error: 'Origin mismatch: expected https://example.com, got https://other.example.',
      ok: false,
    });
    expect(debugger_.commands()).not.toContain('Runtime.evaluate');
  });

  it('refuses a workflow eval when the frame navigated cross-origin after the tab precheck', async () => {
    const { debugger_, runtime } = await createHarness({
      frameTreeUrl: 'https://other.example/',
      inSession: false,
    });

    await expect(
      runtime.evalInTab({
        caller: workflow('run-1'),
        code: 'return 1;',
        expectedOrigin: 'https://example.com',
        tabId: TAB_ID,
      })
    ).resolves.toMatchObject({ ok: false });
    expect(debugger_.commands()).not.toContain('Runtime.evaluate');
  });

  it('ends an agent wait for a held tab with tab_busy after the agent window', async () => {
    vi.useFakeTimers();
    const { leases, runtime } = await createHarness();
    const owner = panel('conversation-a');

    await leases.acquire(TAB_ID, owner);

    const wait = runtime.runTool({
      arguments: { function: '() => 1' },
      caller: agent('session-1'),
      tabId: TAB_ID,
      toolName: 'kilo_browser_evaluate',
    });

    await vi.advanceTimersByTimeAsync(AGENT_TAB_WAIT_MS - 1);
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(owner);

    await vi.advanceTimersByTimeAsync(1);
    await expect(wait).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_BUSY_ERROR, ok: false },
    });

    vi.useRealTimers();
  });

  it('lets the panel take over an agent call, which ends with tab_taken and drops its late result', async () => {
    const { debugger_, leases, runtime } = await createHarness();
    const agentCaller = agent('session-1');
    const panelCaller = panel('conversation-a');

    debugger_.holdNextCommand('Runtime.evaluate');

    const agentCall = evaluateToolCall(runtime, agentCaller);

    await debugger_.whenCommandHeld();

    // The panel may not take a running agent's tab without its confirmation.
    await expect(evaluateToolCall(runtime, panelCaller)).resolves.toStrictEqual({
      kind: 'needs_take_over',
      owner: { sessionHandle: 'session-1', title: 'Work' },
    });

    const panelCall = runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panelCaller,
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'kilo_browser_evaluate',
    });

    // The panel confirmed in its own call path: the agent's call ends here, not with the page's value.
    await expect(agentCall).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });

    await expect(panelCall).resolves.toMatchObject({ kind: 'result', result: { ok: true } });

    // The agent's page command resolves later; its result is dropped, so the panel keeps the tab.
    debugger_.releaseHeldCommand();
    await Promise.resolve();
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(panelCaller);

    // The call in flight already got tab_taken: once the panel's turn ends, the next call runs.
    runtime.releaseCaller(panelCaller);
    await expect(evaluateToolCall(runtime, agentCaller)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
  });

  it('ends the agent calls still waiting their turn when the panel takes the tab over', async () => {
    const { debugger_, runtime } = await createHarness();
    const agentCaller = agent('session-1');
    const taken = { kind: 'result', result: { error: TAB_TAKEN_ERROR, ok: false } };

    debugger_.holdNextCommand('Runtime.evaluate');

    const running = evaluateToolCall(runtime, agentCaller);

    await debugger_.whenCommandHeld();

    // The model sent two calls at once: the second one waits for the first.
    const waiting = evaluateToolCall(runtime, agentCaller);
    const panelCall = runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panel('conversation-a'),
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'kilo_browser_evaluate',
    });

    await expect(running).resolves.toStrictEqual(taken);
    debugger_.releaseHeldCommand();
    await expect(panelCall).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await expect(waiting).resolves.toStrictEqual(taken);
  });

  it("asks the panel to confirm before it acts on a session's tab between the agent's calls", async () => {
    const { debugger_, leases, runtime } = await createHarness();
    const agentCaller = agent('session-1');

    await expect(evaluateToolCall(runtime, agentCaller)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
    // The bridge ends every agent call's lease; the model is thinking and no call is in flight.
    runtime.releaseTab({ caller: agentCaller, tabId: TAB_ID });

    const evaluations = (): number =>
      debugger_.commands().filter(method => method === 'Runtime.evaluate').length;
    const before = evaluations();

    await expect(evaluateToolCall(runtime, panel('conversation-a'))).resolves.toStrictEqual({
      kind: 'needs_take_over',
      owner: { sessionHandle: 'session-1', title: 'Work' },
    });
    expect(evaluations()).toBe(before);
    expect(leases.holder(TAB_ID)).toBeUndefined();

    // The user cancelled: the panel never re-sends, and the session's next call runs as if nothing happened.
    await expect(evaluateToolCall(runtime, agentCaller)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
  });

  it("gives the session's next call tab_taken once after a take-over between its calls, then runs it after the panel", async () => {
    const { debugger_, runtime } = await createHarness();
    const agentCaller = agent('session-1');
    const panelCaller = panel('conversation-a');

    debugger_.holdNextCommand('Runtime.evaluate');

    const panelCall = runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panelCaller,
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'kilo_browser_evaluate',
    });

    await debugger_.whenCommandHeld();

    await expect(evaluateToolCall(runtime, agentCaller)).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });

    let agentSettled = false;
    const agentNext = (async () => {
      const outcome = await evaluateToolCall(runtime, agentCaller);
      agentSettled = true;
      return outcome;
    })();

    debugger_.releaseHeldCommand();
    await expect(panelCall).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(agentSettled).toBe(false);

    // The panel's turn ends: the session's queued call gets the tab and runs normally.
    runtime.releaseCaller(panelCaller);
    await expect(agentNext).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
  });

  it('lets the panel act on the tabs of an ended session without a confirmation', async () => {
    const { runtime } = await createHarness();

    await runtime.closeSession({ sessionHandle: 'session-1' });

    await expect(evaluateToolCall(runtime, panel('conversation-a'))).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
  });

  it('asks about, and owes tab_taken to, the session that shared the tab last', async () => {
    const { runtime } = await createHarness();
    const panelCaller = panel('conversation-a');

    await runtime.openSession({
      controllerId: 'controller-1',
      sessionHandle: 'session-2',
      title: 'Later',
    });
    await runtime.shareActiveTab({ sessionHandle: 'session-2', tabId: TAB_ID });

    await expect(evaluateToolCall(runtime, panelCaller)).resolves.toStrictEqual({
      kind: 'needs_take_over',
      owner: { sessionHandle: 'session-2', title: 'Later' },
    });

    await runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panelCaller,
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'kilo_browser_evaluate',
    });
    runtime.releaseCaller(panelCaller);

    await expect(evaluateToolCall(runtime, agent('session-2'))).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    // The tab left the older session's group, so that session no longer reaches it.
    await expect(evaluateToolCall(runtime, agent('session-1'))).resolves.toMatchObject({
      kind: 'result',
      result: { ok: false },
    });
  });

  it('leaves a blank session title out of the take-over card', async () => {
    const { runtime } = await createHarness();

    await runtime.openSession({ controllerId: 'controller-1', sessionHandle: 'blank', title: ' ' });
    await runtime.shareActiveTab({ sessionHandle: 'blank', tabId: TAB_ID });

    await expect(evaluateToolCall(runtime, panel('conversation-a'))).resolves.toStrictEqual({
      kind: 'needs_take_over',
      owner: { sessionHandle: 'blank' },
    });
  });

  // The first call is parked in its tool (Runtime.evaluate) or in its setup before the tool (Target.setAutoAttach).
  it.each(['Runtime.evaluate', 'Target.setAutoAttach'])(
    'runs two calls the same session sends at once one after the other, ending neither (first parked in %s)',
    async method => {
      const { debugger_, runtime } = await createHarness();
      const agentCaller = agent('session-1');

      debugger_.holdNextCommand(method);

      // A model may send two tool calls in one step; the CLI runs them side by side on the session's tab.
      const first = evaluateToolCall(runtime, agentCaller);

      await debugger_.whenCommandHeld();

      const second = evaluateToolCall(runtime, agentCaller);

      // The second call is granted the lease its own session holds and waits behind the first.
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      debugger_.releaseHeldCommand();

      await expect(first).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
      await expect(second).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    }
  );

  it('stops a taken call from sending the page commands that follow the one in flight', async () => {
    const { debugger_, runtime } = await createHarness();
    const agentCaller = agent('session-1');

    // A navigate sends Page.navigate and then reads the page identity.
    // That identity read must never follow a take-over.
    debugger_.holdNextCommand('Page.navigate');

    const agentCall = runtime.runTool({
      // An agent caller is checked against the navigation origin first (SPEC "Permission flow").
      agent: { authorized: [{ class: 'navigate', origin: 'https://example.com' }] },
      arguments: { url: 'https://example.com/next' },
      caller: agentCaller,
      tabId: TAB_ID,
      toolName: 'browser_navigate',
    });

    await debugger_.whenCommandHeld();

    const panelCall = runtime.runTool({
      arguments: { function: '() => 1' },
      caller: panel('conversation-a'),
      tabId: TAB_ID,
      takeOver: true,
      toolName: 'kilo_browser_evaluate',
    });

    await expect(agentCall).resolves.toStrictEqual({
      kind: 'result',
      result: { error: TAB_TAKEN_ERROR, ok: false },
    });
    await expect(panelCall).resolves.toMatchObject({ kind: 'result', result: { ok: true } });

    const commandsAfterTakeOver = debugger_.commands().length;

    // The held navigation lands now: the taken call must not send the identity read that follows it.
    vi.useFakeTimers();
    debugger_.releaseHeldCommand();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();

    expect(debugger_.commands()).toHaveLength(commandsAfterTakeOver);
  });

  it('releases only the call\u2019s tab lease, not the session\u2019s other tabs', async () => {
    const { leases, runtime } = await createHarness();
    const agentCaller = agent('session-1');
    const secondTabId = 8;

    // Two tabs in one session: a finished call on the first must leave the second held.
    await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: secondTabId });
    await leases.acquire(secondTabId, agentCaller);

    await expect(evaluateToolCall(runtime, agentCaller)).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });

    runtime.releaseTab({ caller: agentCaller, tabId: TAB_ID });

    expect(leases.holder(TAB_ID)).toBeUndefined();
    expect(leases.holder(secondTabId)?.caller).toStrictEqual(agentCaller);
  });

  it('hands a conversation lease to the workflow run that claims its tab', async () => {
    const { leases, runtime } = await createHarness();
    const panelCaller = panel('conversation-a');
    const run = workflow('run-1');

    await leases.acquire(TAB_ID, panelCaller);

    // A run_workflow in a turn that already used a browser tool must not queue behind that same turn.
    await expect(runtime.claimTab({ caller: run, from: panelCaller, tabId: TAB_ID })).resolves.toBe(
      true
    );
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(run);
  });

  it('ignores a handover from a caller that is not a panel', async () => {
    vi.useFakeTimers();
    const { leases, runtime } = await createHarness();
    const agentCaller = agent('session-1');

    await leases.acquire(TAB_ID, agentCaller);

    // Only a panel may hand a tab over; an agent's lease is never freed for someone else.
    const claim = runtime.claimTab({ caller: workflow('run-1'), from: agentCaller, tabId: TAB_ID });

    await vi.advanceTimersByTimeAsync(AGENT_TAB_WAIT_MS);
    await expect(claim).resolves.toBe(false);
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(agentCaller);

    vi.useRealTimers();
  });

  it('refuses a run claim on a tab another caller holds, after the wait window', async () => {
    vi.useFakeTimers();
    const { leases, runtime } = await createHarness();

    await leases.acquire(TAB_ID, panel('conversation-b'));

    const claim = runtime.claimTab({ caller: workflow('run-1'), tabId: TAB_ID });

    await vi.advanceTimersByTimeAsync(AGENT_TAB_WAIT_MS);
    await expect(claim).resolves.toBe(false);
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(panel('conversation-b'));

    vi.useRealTimers();
  });

  it('refuses local file paths from a panel or workflow browser_drop without upload approval', async () => {
    const { debugger_, runtime } = await createHarness({ inSession: false });

    for (const caller of [panel('conversation-a'), workflow('run-1')]) {
      // eslint-disable-next-line no-await-in-loop -- each caller's refusal is checked in turn
      const outcome = await runtime.runTool({
        arguments: { paths: ['/tmp/secret.txt'], target: '#zone' },
        caller,
        tabId: TAB_ID,
        toolName: 'kilo_browser_drop',
      });

      expect(outcome).toMatchObject({
        kind: 'result',
        result: {
          error: 'browser_drop: dropping local file paths requires upload approval.',
          ok: false,
        },
      });
      runtime.releaseCaller(caller);
    }

    expect(debugger_.commands()).not.toContain('Input.dispatchDragEvent');
  });

  it('releases the tab lease and its attachment when the tab closes', async () => {
    const { debugger_, leases, runtime } = await createHarness({ inSession: false });

    await evaluateToolCall(runtime, panel('conversation-a'));
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(panel('conversation-a'));

    await runtime.disposeTab(TAB_ID);
    expect(leases.holder(TAB_ID)).toBeUndefined();

    // The next caller gets the tab through a fresh session.
    await expect(evaluateToolCall(runtime, panel('conversation-b'))).resolves.toMatchObject({
      kind: 'result',
      result: { ok: true },
    });
    expect(debugger_.attachCalls()).toBe(2);
    expect(debugger_.detachCalls()).toBe(1);
  });
});

describe('opening a session tab', () => {
  it('reports the requested url when the browser reports an empty one', async () => {
    // `tabs.create` resolves with `url: ''` while the navigation is pending; the requested url is the honest answer.
    const tabsApi: BrowserTabsApi & { create: NonNullable<BrowserToolTabsApi['create']> } = {
      create: async () => ({ id: 21, title: '', url: '' }),
      get: async () => ({ id: 21, status: 'complete', url: 'about:blank' }) as BrowserTabInfo,
      query: async () => [{ active: true, id: TAB_ID, windowId: 1 }],
    };
    const runtime = createBrowserRuntime({
      debuggerApi: undefined,
      leases: createTabLeaseRegistry({}),
      scriptingApi: undefined,
      tabsApi,
    });

    const opened = await runtime.openSessionTab({ sessionHandle: 'session-1' });

    // A tab opened at the destination would spend a single-use url before the guarded call ran.
    expect(opened?.url).toBe('about:blank');
  });
});

describe('a tool the browser cannot run', () => {
  it.each(['browser_drag', 'kilo_browser_drag'])(
    'answers %s as unsupported by that name, before any lease, grant or page script',
    async toolName => {
      const executeScript = vi.fn(async () => []);
      const leases = createTabLeaseRegistry({});
      const runtime = createBrowserRuntime({
        debuggerApi: undefined,
        downloadsApi: grantedDownloads,
        leases,
        scriptingApi: { executeScript },
        tabsApi: createFakeTabsApi(),
      });

      await runtime.openSession({
        controllerId: 'controller-1',
        sessionHandle: 'session-1',
        title: 'Work',
      });
      await runtime.shareActiveTab({ sessionHandle: 'session-1', tabId: TAB_ID });

      const outcome = await runtime.runTool({
        agent: { authorized: [] },
        arguments: { endRef: 'e2', startRef: 'e1' },
        caller: agent('session-1'),
        tabId: TAB_ID,
        toolName,
      });

      expect(outcome).toStrictEqual({
        kind: 'unsupported',
        result: {
          error: `${toolName} is not available in Firefox: ${FIREFOX_PLATFORM_LIMIT}.`,
          ok: false,
        },
      });
      expect(executeScript).not.toHaveBeenCalled();
      expect(leases.holder(TAB_ID)).toBeUndefined();
    }
  );
});

describe('web mcp discovery', () => {
  it('shares one bounded WebMCP discovery cache across repeated runtime page calls', async () => {
    const listeners: ((tabId: number, changeInfo: { readonly status?: string }) => void)[] = [];
    const tools = [
      {
        description: 'Do it',
        inputSchema: { type: 'object' },
        name: 'do_thing',
        origin: 'https://example.com',
        title: 'Do',
      },
    ];
    const executeScript = vi.fn<BrowserScriptingApi['executeScript']>(async details => {
      if (details.args.length > 0) {
        return [{ documentId: 'doc-1', result: { ok: true, value: 'ran' } }];
      }

      return [{ documentId: 'doc-1', result: { origin: 'https://example.com', tools } }];
    });
    const baseTabs = createFakeTabsApi();
    const tabsApi: BrowserTabsApi = {
      ...baseTabs,
      onRemoved: { addListener: () => {}, removeListener: () => {} },
      onUpdated: {
        addListener: listener => {
          listeners.push(listener);
        },
        removeListener: () => {},
      },
    };
    const runtime = createBrowserRuntime({
      debuggerApi: undefined,
      leases: createTabLeaseRegistry({}),
      scriptingApi: { executeScript },
      tabsApi,
    });
    const caller = panel('conversation-a');
    const list = () =>
      runtime.runTool({
        arguments: {},
        caller,
        tabId: TAB_ID,
        toolName: 'kilo_browser_webmcp_list',
      });

    await expect(list()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    await expect(list()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(executeScript).toHaveBeenCalledTimes(1);

    for (const listener of listeners) {
      listener(TAB_ID, { status: 'loading' });
    }

    await expect(list()).resolves.toMatchObject({ kind: 'result', result: { ok: true } });
    expect(executeScript).toHaveBeenCalledTimes(2);
  });
});
