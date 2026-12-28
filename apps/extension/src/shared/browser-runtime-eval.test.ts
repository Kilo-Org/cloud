/* eslint-disable require-await, typescript-eslint/require-await -- fake extension APIs are async by contract and resolve without awaiting. */
import { describe, expect, it } from 'vitest';
import { createTabLeaseRegistry } from './browser-tab-leases';
import { createBrowserRuntime } from './browser-runtime';
import type { BrowserCaller } from './browser-caller';
import type {
  BrowserScriptingApi,
  BrowserScriptingInjectionResult,
  BrowserTabInfo,
  BrowserTabsApi,
} from './tab-debugger';

/*
 * One workflow run evaluates every page of its script on the same tab. The
 * run's caller holds the tab lease between pages, so all pages must use that
 * one caller: a per-page caller queues behind the first page's lease forever.
 */

const TAB_ID = 7;

const workflow = (runId: string): BrowserCaller => ({ kind: 'workflow', runId });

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

const createRuntime = ({
  pageOrigin,
  tabUrl,
}: { readonly pageOrigin?: string; readonly tabUrl?: string } = {}) => {
  const worlds: ('ISOLATED' | 'MAIN')[] = [];
  const scriptingApi: BrowserScriptingApi = {
    executeScript: <InjectionResult>(details: {
      readonly args: string[];
      readonly func: (...args: string[]) => InjectionResult;
      readonly target: { readonly tabId: number; readonly documentIds?: string[] };
      readonly world: 'ISOLATED' | 'MAIN';
    }): Promise<BrowserScriptingInjectionResult[]> => {
      worlds.push(details.world);

      if (details.args.length >= 2) {
        const [, expectedOrigin] = details.args;
        const actualOrigin = pageOrigin ?? 'https://example.com';

        return Promise.resolve([
          {
            documentId: 'doc-1',
            result:
              expectedOrigin === actualOrigin
                ? { ok: true, value: 'ok' }
                : { error: 'Origin mismatch.', ok: false },
          },
        ]);
      }

      return Promise.resolve([{ documentId: 'doc-1', result: 'ok' }]);
    },
  };
  const leases = createTabLeaseRegistry({});
  const runtime = createBrowserRuntime({
    debuggerApi: undefined,
    leases,
    scriptingApi,
    tabsApi: createFakeTabsApi(tabUrl),
  });

  return { leases, runtime, worlds };
};

describe('browser runtime workflow eval', () => {
  it("runs every page of a run under the run's one caller and frees the tab when it is disposed", async () => {
    const { leases, runtime, worlds } = createRuntime();
    const run = workflow('run-1');

    const first = await runtime.evalInTab({
      caller: run,
      code: 'return 1;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });
    expect({
      holder: leases.holder(TAB_ID)?.caller,
      result: first,
      worlds: [...worlds],
    }).toMatchObject({
      holder: run,
      result: { ok: true },
      worlds: ['ISOLATED'],
    });

    // Between pages the run still owns the tab; the next page is the same caller, so it is granted.
    const second = await runtime.evalInTab({
      caller: run,
      code: 'return 2;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });
    expect({
      holder: leases.holder(TAB_ID)?.caller,
      result: second,
      worlds: [...worlds],
    }).toMatchObject({
      holder: run,
      result: { ok: true },
      worlds: ['ISOLATED', 'ISOLATED'],
    });

    // A different caller queues behind the run: the run still holds the tab, which is why the second page above worked.
    const other = runtime.evalInTab({
      caller: workflow('run-2'),
      code: 'return 3;',
      expectedOrigin: 'https://example.com',
      tabId: TAB_ID,
    });

    await Promise.resolve();
    expect(leases.holder(TAB_ID)?.caller).toStrictEqual(run);

    // Disposal at the run's end hands the tab over.
    runtime.disposeCaller(run);
    await expect(other).resolves.toMatchObject({ ok: true });
  });

  it('refuses a workflow eval when the tab navigated to another origin before the eval', async () => {
    const { runtime } = createRuntime({ tabUrl: 'https://other.example/' });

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
  });

  it('refuses a workflow eval when the document changed origin before script execution', async () => {
    const { runtime } = createRuntime({ pageOrigin: 'https://other.example/' });

    await expect(
      runtime.evalInTab({
        caller: workflow('run-1'),
        code: 'return 1;',
        expectedOrigin: 'https://example.com',
        tabId: TAB_ID,
      })
    ).resolves.toMatchObject({ ok: false });
  });
});
