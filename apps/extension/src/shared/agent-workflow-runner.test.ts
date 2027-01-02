/* eslint-disable max-lines -- Comprehensive test suite covering all feature states of the workflow runner; splitting would obscure coverage relationships. */
import { describe, expect, it, vi } from 'vitest';
import {
  buildWorkflowPageCode,
  NAVIGATION_RECOVERY_FALLBACK_MS,
  runWorkflow,
  scriptEnvelopeSchema,
  shortenUrlInMessage,
  workflowScriptResultSchema,
} from './agent-workflow-runner';
import { WORKFLOW_NAVIGATION_TIMEOUT_MS, hashWorkflowScript } from './agent-workflows';
import type { AgentWorkflow } from './agent-workflows';
import type { EvalTabResult } from './tab-debugger';

const createDeps = (overrides?: {
  evalResponses?: EvalTabResult[];
  navigateUrls?: string[];
  tabUrls?: string[];
}) => {
  let evalIdx = 0;
  let urlIdx = 0;

  const evalResponses = overrides?.evalResponses ?? [];
  const navigateUrls: string[] = [];
  const tabUrls = overrides?.tabUrls ?? [];

  return {
    evalInTab: (_tabId: number, _code: string, _expectedOrigin: string): Promise<EvalTabResult> => {
      const result = evalResponses[evalIdx];
      evalIdx++;
      return Promise.resolve(
        result ?? { ok: true, value: { ok: true, value: { done: true, result: null } } }
      );
    },
    getTabUrl: (_tabId: number): Promise<string> => {
      const url = tabUrls[urlIdx] ?? 'https://shop.example.com/page';
      urlIdx++;
      return Promise.resolve(url);
    },
    navigateTab: (_tabId: number, url: string): Promise<void> => {
      navigateUrls.push(url);
      return Promise.resolve();
    },
    navigateUrls,
  };
};

const buildApprovedWorkflow = async (
  overrides?: Partial<AgentWorkflow>
): Promise<AgentWorkflow> => {
  const script = overrides?.script ?? 'return { done: true, result: 42 };';
  const hash = await hashWorkflowScript(script);
  return {
    approvedScriptHash: hash,
    createdAt: 1,
    description: 'Test workflow',
    id: 'wf-1',
    name: 'Test',
    scopeOrigin: 'https://shop.example.com',
    script,
    updatedAt: 1,
    ...overrides,
  };
};

describe('buildWorkflowPageCode function', () => {
  it('builds code with plain concatenation', () => {
    const script = 'return { done: true, result: 1 };';
    const code = buildWorkflowPageCode(script, { input: { key: 1 } }, false);

    expect(code).toContain('const dryRun = false');
    expect(code).toContain(`const scriptText = ${JSON.stringify(script)};`);
    expect(code).toContain("new AsyncFunctionCtor('{ page, state, input }', scriptText)");
    expect(code).toContain('"input":{"key":1}');
  });

  it('serializes dryRun as true', () => {
    const code = buildWorkflowPageCode('return 1;', {}, true);
    expect(code).toContain('const dryRun = true');
  });

  it('ends with return of the layer-2 envelope', () => {
    const code = buildWorkflowPageCode('return { done: true, result: 1 };', {}, false);
    expect(code.trimEnd()).toMatch(/}$/);
    expect(code).toContain('return { ok: true, value, dryRunActions }');
  });

  it('catches thrown errors and returns ok: false', () => {
    const code = buildWorkflowPageCode('throw new Error("fail");', {}, false);
    expect(code).toContain('return {');
    expect(code).toContain('ok: false,');
    expect(code).toContain('error: error instanceof Error ? error.message : String(error)');
  });
});

describe('runWorkflow function', () => {
  it('returns success for a single-page happy path', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 42 } } },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({ ok: true, pagesVisited: 1, result: 42 });
  });

  it('returns success with pagesVisited for multi-page with state threading', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        if (!state.first) {
          return { navigate: 'https://shop.example.com/page2', state: { first: true } };
        }
        return { done: true, result: 'done' };
      `,
    });
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: { first: true } },
          },
        },
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 'done' } } },
      ],
      tabUrls: ['https://shop.example.com/page1', 'https://shop.example.com/page2'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({ ok: true, pagesVisited: 2, result: 'done' });
    expect(deps.navigateUrls).toStrictEqual(['https://shop.example.com/page2']);
  });

  it('passes the workflow scope origin to evalInTab on every page', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        if (!state.first) {
          return { navigate: 'https://shop.example.com/page2', state: { first: true } };
        }
        return { done: true, result: 'done' };
      `,
    });
    const expectedOrigins: string[] = [];
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: { first: true } },
          },
        },
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 'done' } } },
      ],
      tabUrls: ['https://shop.example.com/page1', 'https://shop.example.com/page2'],
    });
    const capturingDeps = {
      ...deps,
      evalInTab: (tabId: number, code: string, expectedOrigin: string) => {
        expectedOrigins.push(expectedOrigin);
        return deps.evalInTab(tabId, code, expectedOrigin);
      },
    };

    const result = await runWorkflow(capturingDeps, { tabId: 1, workflow });

    expect(result).toStrictEqual({ ok: true, pagesVisited: 2, result: 'done' });
    expect(expectedOrigins).toStrictEqual(['https://shop.example.com', 'https://shop.example.com']);
  });

  it('fails immediately on an origin-mismatch eval error without retrying as navigation', async () => {
    const workflow = await buildApprovedWorkflow();
    let evals = 0;
    const deps = createDeps();
    const countingDeps = {
      ...deps,
      evalInTab: (
        _tabId: number,
        _code: string,
        _expectedOrigin: string
      ): Promise<EvalTabResult> => {
        evals += 1;
        return Promise.resolve({
          error: 'Origin mismatch: expected https://shop.example.com, got https://evil.example.',
          ok: false,
        });
      },
    };

    const result = await runWorkflow(countingDeps, { tabId: 1, workflow });

    expect(result).toMatchObject({
      error: 'Origin mismatch: expected https://shop.example.com, got https://evil.example.',
      ok: false,
    });
    expect(evals).toBe(1);
  });

  it('pins the production navigation recovery fallback at 1500 ms', () => {
    expect(NAVIGATION_RECOVERY_FALLBACK_MS).toBe(1500);
  });

  it('recovers when a real click navigates mid-eval and destroys the context', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        { error: '{"code":-32000,"message":"Execution context was destroyed."}', ok: false },
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 'ok' } } },
      ],
      tabUrls: ['https://shop.example.com/search', 'https://shop.example.com/results'],
    });

    const result = await runWorkflow(
      { ...deps, navigationRecoveryFallbackMs: 25 },
      { tabId: 1, workflow }
    );
    expect(result).toStrictEqual({ ok: true, pagesVisited: 1, result: 'ok' });
  }, 10_000);

  it('waits for event-driven navigation during click-navigation recovery', async () => {
    const workflow = await buildApprovedWorkflow();
    const { promise: navigationDone, resolve: finishNavigation } = Promise.withResolvers<void>();
    const waitForNavigation = vi.fn(() => navigationDone);
    let evalCalls = 0;
    const baseDeps = createDeps({
      evalResponses: [
        { error: '{"code":-32000,"message":"Execution context was destroyed."}', ok: false },
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 'ok' } } },
      ],
      tabUrls: ['https://shop.example.com/search', 'https://shop.example.com/results'],
    });
    const deps = {
      ...baseDeps,
      evalInTab: (tabId: number, code: string, expectedOrigin: string): Promise<EvalTabResult> => {
        evalCalls += 1;
        return baseDeps.evalInTab(tabId, code, expectedOrigin);
      },
      waitForNavigation,
    };
    const controller = new AbortController();

    let settled = false;
    const runPromise = runWorkflow(deps, {
      signal: controller.signal,
      tabId: 1,
      workflow,
    });
    void (async (): Promise<void> => {
      await runPromise;
      settled = true;
    })();
    await vi.waitFor(() => {
      // eslint-disable-next-line vitest/prefer-called-times -- current linter also requires CalledOnce.
      expect(waitForNavigation).toHaveBeenCalledOnce();
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(evalCalls).toBe(1);

    finishNavigation();

    await expect(runPromise).resolves.toStrictEqual({ ok: true, pagesVisited: 1, result: 'ok' });
    expect(evalCalls).toBe(2);
    expect(waitForNavigation).toHaveBeenCalledExactlyOnceWith(1, {
      previousUrl: 'https://shop.example.com/search',
      signal: controller.signal,
      timeoutMs: WORKFLOW_NAVIGATION_TIMEOUT_MS,
    });
  });

  it('stops immediately when aborted during the fallback navigation-recovery wait', async () => {
    const workflow = await buildApprovedWorkflow();
    const baseDeps = createDeps({
      evalResponses: [
        { error: '{"code":-32000,"message":"Execution context was destroyed."}', ok: false },
      ],
    });
    const { promise: evalStarted, resolve: markEvalStarted } = Promise.withResolvers<void>();
    const deps = {
      ...baseDeps,
      evalInTab: (tabId: number, code: string, expectedOrigin: string) => {
        markEvalStarted();
        return baseDeps.evalInTab(tabId, code, expectedOrigin);
      },
    };
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      const runPromise = runWorkflow(deps, {
        signal: controller.signal,
        tabId: 1,
        workflow,
      });
      await evalStarted;
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await expect(runPromise).resolves.toStrictEqual({ error: 'Run stopped.', ok: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a destroyed context as navigation in a dry run', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        { error: '{"code":-32000,"message":"Execution context was destroyed."}', ok: false },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: [],
      error: '{"code":-32000,"message":"Execution context was destroyed."}',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails with thrown script error and page URL', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], error: 'Script exploded.', ok: false } },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Script exploded.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails for invalid return shape (no done or navigate)', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { something: 'else' } } },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result.ok).toBe(false);
    /* eslint-disable jest/no-conditional-in-test, jest/no-conditional-expect -- Discriminated union narrowing with preceding runtime assertion. */
    if (!result.ok) {
      expect(result.error).toBe(
        'Workflow script returned an invalid value: {"something":"else"}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.'
      );
      expect(result.pageUrl).toBe('https://shop.example.com/page');
    }
    /* eslint-enable jest/no-conditional-in-test, jest/no-conditional-expect */
  });

  it('fails for null/undefined inner value', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [{ ok: true, value: { dryRunActions: [], ok: true, value: null } }],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result.ok).toBe(false);
    /* eslint-disable jest/no-conditional-in-test, jest/no-conditional-expect -- Discriminated union narrowing with preceding runtime assertion. */
    if (!result.ok) {
      expect(result.error).toBe(
        'Workflow script returned an invalid value: null. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.'
      );
    }
    /* eslint-enable jest/no-conditional-in-test, jest/no-conditional-expect */
  });

  it('fails when transport fails (layer-1 error)', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [{ error: 'Tab closed.', ok: false }],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Tab closed.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails when navigation target is outside scope', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://other.example.com/page', state: {} },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Navigation target https://other.example.com/page is outside the workflow scope https://shop.example.com. Navigate only within the scope, or save the workflow with a wider scope.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails when tab URL is outside scope', async () => {
    const workflow = await buildApprovedWorkflow({
      scopeOrigin: 'https://shop.example.com',
    });
    const deps = createDeps({
      tabUrls: ['https://malicious.example.com/hijack'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Tab is at https://malicious.example.com/hijack, but this workflow only runs on https://shop.example.com. Navigate the tab there first, or save the workflow with a startUrl so runs navigate automatically.',
      ok: false,
      pageUrl: 'https://malicious.example.com/hijack',
    });
  });

  it('shows only the origin and path in scope mismatch failures', async () => {
    const workflow = await buildApprovedWorkflow({
      scopeOrigin: 'https://shop.example.com',
    });
    const deps = createDeps({
      tabUrls: ['https://other.example.com/report?page=2#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Tab is at https://other.example.com/report, but this workflow only runs on https://shop.example.com. Navigate the tab there first, or save the workflow with a startUrl so runs navigate automatically.',
      ok: false,
      pageUrl: 'https://other.example.com/report',
    });
  });

  it('shows only the origin and path in out-of-scope navigation target failures', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: {
              navigate: 'https://other.example.com/page?page=2#frag',
              state: {},
            },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Navigation target https://other.example.com/page is outside the workflow scope https://shop.example.com. Navigate only within the scope, or save the workflow with a wider scope.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
    expect(deps.navigateUrls).toStrictEqual([]);
  });

  it('shows only the origin and path in out-of-scope startUrl failures', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: 'https://other.example.com/landing?page=2#frag',
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow startUrl https://other.example.com/landing is outside the workflow scope https://shop.example.com. Update the workflow so startUrl matches the scope.',
      ok: false,
    });
    expect(deps.navigateUrls).toStrictEqual([]);
  });

  it('shortens the page URL inside an eval error message', async () => {
    const workflow = await buildApprovedWorkflow();
    const base = createDeps({
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });
    const deps = {
      ...base,
      evalInTab: () =>
        Promise.resolve({
          error: 'Could not read https://shop.example.com/page?page=2#frag',
          ok: false as const,
        }),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Could not read https://shop.example.com/page',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a URL inside an eval error message when the fragment is omitted', async () => {
    const workflow = await buildApprovedWorkflow();
    const base = createDeps({
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });
    const deps = {
      ...base,
      evalInTab: () =>
        Promise.resolve({
          error: 'Could not read https://shop.example.com/page?page=2',
          ok: false as const,
        }),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Could not read https://shop.example.com/page',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('replaces URL matches literally when the shortened URL contains dollar patterns', async () => {
    const workflow = await buildApprovedWorkflow();
    const pageUrl = 'https://shop.example.com/page/$&/$$';
    const base = createDeps({
      tabUrls: [`${pageUrl}?page=2#frag`],
    });
    const deps = {
      ...base,
      evalInTab: () =>
        Promise.resolve({
          error: `Could not read ${pageUrl}?page=2#frag`,
          ok: false as const,
        }),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: `Could not read ${pageUrl}`,
      ok: false,
      pageUrl,
    });
  });

  it('shortens a URL inside a startUrl navigation failure error', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: 'https://shop.example.com/start?page=2#frag',
    });
    const base = createDeps();
    const deps = {
      ...base,
      navigateTab: () =>
        Promise.reject(new Error('Could not open https://shop.example.com/start?page=2')),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Navigation to the startUrl failed: Could not open https://shop.example.com/start',
      ok: false,
    });
  });

  it('shortens a URL inside an invalid script envelope preview', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: { ok: 'yes', url: 'https://shop.example.com/page?page=2#frag' },
        },
      ],
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: {"ok":"yes","url":"https://shop.example.com/page"}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a URL inside a thrown script error', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            error: 'Script failed at https://shop.example.com/page?page=2#frag',
            ok: false,
          },
        },
      ],
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Script failed at https://shop.example.com/page',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a URL inside an invalid envelope value preview', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: 'https://shop.example.com/page?page=2#frag',
          },
        },
      ],
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: "https://shop.example.com/page". Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a URL inside a non-navigation inner value preview', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: '', url: 'https://shop.example.com/page?page=2#frag' },
          },
        },
      ],
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: {"navigate":"","url":"https://shop.example.com/page"}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a long page URL inside an invalid script envelope preview before truncating', async () => {
    const workflow = await buildApprovedWorkflow();
    const pageUrl = `https://shop.example.com/page?q=${'abcdefghij'.repeat(25)}`;
    const deps = createDeps({
      evalResponses: [{ ok: true, value: { ok: 'yes', url: pageUrl } }],
      tabUrls: [pageUrl],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: {"ok":"yes","url":"https://shop.example.com/page"}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a long page URL inside an invalid envelope value preview before truncating', async () => {
    const workflow = await buildApprovedWorkflow();
    const pageUrl = `https://shop.example.com/page?q=${'abcdefghij'.repeat(25)}`;
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: { dryRunActions: [], ok: true, value: pageUrl },
        },
      ],
      tabUrls: [pageUrl],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: "https://shop.example.com/page". Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens a long page URL inside a non-navigation inner value preview before truncating', async () => {
    const workflow = await buildApprovedWorkflow();
    const pageUrl = `https://shop.example.com/page?q=${'abcdefghij'.repeat(25)}`;
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: '', url: pageUrl },
          },
        },
      ],
      tabUrls: [pageUrl],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: {"navigate":"","url":"https://shop.example.com/page"}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('leaves an error message unchanged when the URL has no query or fragment', async () => {
    const workflow = await buildApprovedWorkflow();
    const base = createDeps({
      tabUrls: ['https://shop.example.com/page'],
    });
    const deps = {
      ...base,
      evalInTab: () =>
        Promise.resolve({
          error: 'Could not read https://shop.example.com/page',
          ok: false as const,
        }),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Could not read https://shop.example.com/page',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('leaves an error message unchanged when the URL is empty', () => {
    expect(shortenUrlInMessage('Could not read page', '')).toBe('Could not read page');
  });

  it('leaves a malformed URL unchanged in an error message', () => {
    expect(shortenUrlInMessage('Could not read not a url', 'not a url')).toBe(
      'Could not read not a url'
    );
  });

  it('shortens a root URL once without altering other URLs on the same host', () => {
    const url = 'https://shop.example.com?page=2#frag';
    const message = `Could not read ${url} or https://shop.example.com/ or https://shop.example.com/other or https://shop.example.com:8443`;

    expect(shortenUrlInMessage(message, url)).toBe(
      'Could not read https://shop.example.com/ or https://shop.example.com/ or https://shop.example.com/other or https://shop.example.com:8443'
    );
  });

  it('does not shorten URLs that merely share a prefix with the page URL', () => {
    const url = 'https://shop.example.com/page?page=2#frag';
    const otherUrls = [
      'https://shop.example.com/page?page=2&filter=active',
      'https://shop.example.com/page?page=20',
      'https://shop.example.com/page?page=2#other',
      'https://shop.example.com/page/other',
      'https://shop.example.com/page-2',
      'https://shop.example.com/page.html',
    ];

    expect(shortenUrlInMessage(`Failed at ${url} then ${otherUrls.join(' ')}`, url)).toBe(
      `Failed at https://shop.example.com/page then ${otherUrls.join(' ')}`
    );
  });

  it('shortens a URL followed by sentence punctuation', () => {
    const url = 'https://shop.example.com/page?page=2#frag';

    expect(shortenUrlInMessage(`Could not read ${url}, retrying`, url)).toBe(
      'Could not read https://shop.example.com/page, retrying'
    );
  });

  it('shortens a URL followed by a colon and reason', () => {
    const url = 'https://shop.example.com/page?q=abc#frag';

    expect(shortenUrlInMessage(`Could not load ${url}: timeout`, url)).toBe(
      'Could not load https://shop.example.com/page: timeout'
    );
    expect(shortenUrlInMessage(`Could not load ${url}:`, url)).toBe(
      'Could not load https://shop.example.com/page:'
    );
  });

  it('does not shorten a URL followed by a colon continuation', () => {
    const url = 'https://shop.example.com/page?page=2#frag';

    expect(shortenUrlInMessage(`Failed at ${url}:8443`, url)).toBe(`Failed at ${url}:8443`);
    expect(shortenUrlInMessage(`Failed at ${url}:value`, url)).toBe(`Failed at ${url}:value`);
  });

  it('shortens a slash-normalized root URL when the tab URL omits the trailing slash', () => {
    const url = 'https://shop.example.com?page=2#frag';

    expect(shortenUrlInMessage('Could not read https://shop.example.com/?page=2#frag', url)).toBe(
      'Could not read https://shop.example.com/'
    );
  });

  it('shortens a root URL that omits the trailing slash when the tab URL keeps it', () => {
    const url = 'https://shop.example.com/?page=2#frag';

    expect(shortenUrlInMessage('Could not read https://shop.example.com?page=2#frag', url)).toBe(
      'Could not read https://shop.example.com/'
    );
    expect(
      shortenUrlInMessage(
        'Could not read https://shop.example.com#frag',
        'https://shop.example.com/#frag'
      )
    ).toBe('Could not read https://shop.example.com/');
  });

  it('shortens a URL whose host differs only by letter case', () => {
    const url = 'https://SHOP.example.com/page?page=2#frag';

    expect(
      shortenUrlInMessage('Could not read https://shop.example.com/page?page=2#frag', url)
    ).toBe('Could not read https://shop.example.com/page');
  });

  it('does not shorten a URL whose host case matches but path, query, or fragment casing differs', () => {
    const url = 'https://shop.example.com/Page?page=2#Frag';
    const others = [
      'https://shop.example.com/page?page=2#Frag',
      'https://shop.example.com/Page?Page=2#Frag',
      'https://shop.example.com/Page?page=2#frag',
    ];

    expect(shortenUrlInMessage(`Failed at ${others.join(' ')}`, url)).toBe(
      `Failed at ${others.join(' ')}`
    );
  });

  it('shortens a default-port URL when the error omits the default port', () => {
    const url = 'https://shop.example.com:443/page?page=2#frag';

    expect(
      shortenUrlInMessage('Could not read https://shop.example.com/page?page=2#frag', url)
    ).toBe('Could not read https://shop.example.com/page');
  });

  it('shortens a URL with an explicit default port when the tab URL omits the port', () => {
    const url = 'https://shop.example.com/page?page=2#frag';

    expect(
      shortenUrlInMessage('Could not read https://shop.example.com:443/page?page=2#frag', url)
    ).toBe('Could not read https://shop.example.com/page');
  });

  it('shortens a default-port URL when the tab URL has no query or fragment', () => {
    const url = 'https://shop.example.com/page';

    expect(shortenUrlInMessage('Could not read https://shop.example.com:443/page', url)).toBe(
      'Could not read https://shop.example.com/page'
    );
    expect(
      shortenUrlInMessage(
        'Could not read http://shop.example.com:80/page',
        'http://shop.example.com/page'
      )
    ).toBe('Could not read http://shop.example.com/page');
  });

  it('shortens a URL whose host differs only by letter case when the error uses uppercase', () => {
    const url = 'https://shop.example.com/page?page=2#frag';

    expect(
      shortenUrlInMessage('Could not read https://SHOP.example.com/page?page=2#frag', url)
    ).toBe('Could not read https://shop.example.com/page');
  });

  it('shortens a URL whose scheme and host differ only by letter case', () => {
    const url = 'https://shop.example.com/page?page=2#frag';

    expect(
      shortenUrlInMessage('Could not read HTTPS://SHOP.example.com/page?page=2#frag', url)
    ).toBe('Could not read https://shop.example.com/page');
  });

  it('does not shorten URLs whose path, query, or fragment differ in letter case', () => {
    const url = 'https://shop.example.com/Path?page=2#Frag';
    const others = [
      'https://shop.example.com/path?page=2#Frag',
      'https://shop.example.com/Path?Page=2#Frag',
      'https://shop.example.com/Path?page=2#frag',
    ];

    expect(shortenUrlInMessage(`Failed at ${others.join(' ')}`, url)).toBe(
      `Failed at ${others.join(' ')}`
    );
  });

  it('shortens both the current page and navigation target in a navigation failure error', async () => {
    const workflow = await buildApprovedWorkflow();
    const pageUrl = 'https://shop.example.com/page?page=2#frag';
    const nextUrl = 'https://shop.example.com/next?q=1#frag2';
    const base = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: nextUrl, state: {} },
          },
        },
      ],
      tabUrls: [pageUrl],
    });
    const deps = {
      ...base,
      navigateTab: () => Promise.reject(new Error(`Could not leave ${pageUrl} for ${nextUrl}`)),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Navigation to https://shop.example.com/next failed: Could not leave https://shop.example.com/page for https://shop.example.com/next',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('shortens the navigation target inside a navigation failure error', async () => {
    const workflow = await buildApprovedWorkflow();
    const base = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/next?q=1#frag', state: {} },
          },
        },
      ],
    });
    const deps = {
      ...base,
      navigateTab: () =>
        Promise.reject(
          new Error('Navigation to https://shop.example.com/next?q=1#frag failed in browser')
        ),
    };

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Navigation to https://shop.example.com/next failed: Navigation to https://shop.example.com/next failed in browser',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('uses the full navigate URL for scope and navigation checks while shortening failure output', async () => {
    const workflow = await buildApprovedWorkflow({
      script: "return { navigate: 'https://shop.example.com/next?q=1#frag', state: {} };",
    });
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/next?q=1#frag', state: {} },
          },
        },
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 'ok' } } },
      ],
      tabUrls: ['https://shop.example.com/page', 'https://shop.example.com/next?q=1#frag'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({ ok: true, pagesVisited: 2, result: 'ok' });
    expect(deps.navigateUrls).toStrictEqual(['https://shop.example.com/next?q=1#frag']);
  });

  it('fails for unapproved workflow', async () => {
    const workflow = await buildApprovedWorkflow({ approvedScriptHash: undefined });
    const deps = createDeps();

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script is not approved. Save it again with save_workflow (same workflowId) so the user can approve this version on the card.',
      ok: false,
    });
  });

  it('fails for approval hash mismatch', async () => {
    const workflow = await buildApprovedWorkflow({
      approvedScriptHash: 'deadbeef',
      script: 'return 1;',
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script is not approved. Save it again with save_workflow (same workflowId) so the user can approve this version on the card.',
      ok: false,
    });
  });

  it('fails when page limit is exceeded', async () => {
    // Create 21 navigate returns to exceed MAX_WORKFLOW_PAGES_PER_RUN (20).
    const navigateReturns = Array.from({ length: 21 }, (_unused, idx) => ({
      ok: true as const,
      value: {
        dryRunActions: [] as { action: string; selector: string }[],
        ok: true as const,
        value: {
          navigate: `https://shop.example.com/page${idx + 1}`,
          state: { page: idx },
        },
      },
    }));
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: navigateReturns,
      tabUrls: Array.from({ length: 21 }, (_unused, idx) => `https://shop.example.com/page${idx}`),
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow exceeded the page limit (20 pages). The script returned { navigate } on every page. Branch on state so the results page returns { done: true, result } — e.g. first page returns { navigate: url, state: { searched: true } }, and when state.searched is true the script reads the results and finishes.',
      ok: false,
    });
  });

  it('fails when state exceeds MAX_WORKFLOW_STATE_LENGTH', async () => {
    const bigState = { data: 'x'.repeat(16_001) };
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: bigState },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Workflow state exceeds the size limit.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails for circular state (non-serializable)', async () => {
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: circular },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'Workflow state is not serializable.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('navigates to startUrl before running when set', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: 'https://shop.example.com/product/1',
    });
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 42 } } },
      ],
      tabUrls: ['https://shop.example.com/product/1'],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result.ok).toBe(true);
    expect(deps.navigateUrls).toStrictEqual(['https://shop.example.com/product/1']);
  });

  it('fails when startUrl is outside scope without navigating', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: 'https://other.example.com/evil',
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow startUrl https://other.example.com/evil is outside the workflow scope https://shop.example.com. Update the workflow so startUrl matches the scope.',
      ok: false,
    });
    expect(deps.navigateUrls).toStrictEqual([]);
  });

  it('does not navigate when startUrl is empty string (clear sentinel)', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: '',
    });
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 42 } } },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result.ok).toBe(true);
    // Empty string must NOT trigger navigation.
    expect(deps.navigateUrls).toStrictEqual([]);
  });

  it('stops on abort signal between pages', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        return { navigate: 'https://shop.example.com/page2', state: { page: 2 } };
      `,
    });
    const controller = new AbortController();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: { page: 2 } },
          },
        },
      ],
    });

    // Override navigateTab to abort after the first page.
    const originalNavigateTab = deps.navigateTab;
    deps.navigateTab = (tabId, url): Promise<void> => {
      void originalNavigateTab(tabId, url);
      controller.abort();
      return Promise.resolve();
    };

    const result = await runWorkflow(deps, {
      signal: controller.signal,
      tabId: 1,
      workflow,
    });
    expect(result).toStrictEqual({ error: 'Run stopped.', ok: false });
  });

  it('dry run records click/fill actions across pages', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        page.click('.buy-button');
        page.fill('.qty', '2');
        return { done: true, result: 'checked' };
      `,
    });
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [
              { action: 'click', selector: '.buy-button' },
              { action: 'fill', selector: '.qty' },
            ],
            ok: true,
            value: { done: true, result: 'checked' },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: [
        { action: 'click', selector: '.buy-button' },
        { action: 'fill', selector: '.qty' },
      ],
      ok: true,
      pagesVisited: 1,
      result: 'checked',
    });
  });

  it('dry run aggregates actions and still appears on failure', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        page.click('.bad-selector');
        return { done: true, result: 1 };
      `,
    });
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'click', selector: '.bad-selector' }],
            error: 'No element matches selector: .bad-selector',
            ok: false,
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: [{ action: 'click', selector: '.bad-selector' }],
      error: 'No element matches selector: .bad-selector',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('dry run still applies the approval gate', async () => {
    const workflow = await buildApprovedWorkflow({ approvedScriptHash: undefined });
    const deps = createDeps();

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: [],
      error:
        'Workflow script is not approved. Save it again with save_workflow (same workflowId) so the user can approve this version on the card.',
      ok: false,
    });
  });

  it('fails when envelope parsing fails (non-object value)', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [{ ok: true, value: 'just a string' }],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned an invalid value: "just a string". Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('counts pagesVisited per injection', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        return { done: true, result: 1 };
      `,
    });
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 1 } } },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toMatchObject({ ok: true, pagesVisited: 1, result: 1 });
  });

  it('fails for null navigation state', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: null },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned { navigate } without a state object. Return { navigate: "<url>", state: { … } } — state must be a JSON object (use {} when nothing needs to carry over).',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails for primitive navigation state', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: 42 },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned { navigate } without a state object. Return { navigate: "<url>", state: { … } } — state must be a JSON object (use {} when nothing needs to carry over).',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails for array navigation state', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: {
              navigate: 'https://shop.example.com/page2',
              state: [{ key: 'val' }],
            },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned { navigate } without a state object. Return { navigate: "<url>", state: { … } } — state must be a JSON object (use {} when nothing needs to carry over).',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('fails for undefined navigation state', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: undefined },
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'Workflow script returned { navigate } without a state object. Return { navigate: "<url>", state: { … } } — state must be a JSON object (use {} when nothing needs to carry over).',
      ok: false,
      pageUrl: 'https://shop.example.com/page',
    });
  });

  it('stops on abort after startUrl navigation, before the loop', async () => {
    const workflow = await buildApprovedWorkflow({
      startUrl: 'https://shop.example.com/product/1',
    });
    const controller = new AbortController();
    const deps = createDeps({
      tabUrls: ['https://shop.example.com/product/1'],
    });

    // Override navigateTab to abort after it completes.
    const originalNavigateTab = deps.navigateTab;
    deps.navigateTab = (tabId: number, url: string): Promise<void> => {
      void originalNavigateTab(tabId, url);
      controller.abort();
      return Promise.resolve();
    };

    const result = await runWorkflow(deps, {
      signal: controller.signal,
      tabId: 1,
      workflow,
    });
    expect(result).toStrictEqual({ error: 'Run stopped.', ok: false });
  });

  it('stops on abort after getTabUrl, before scope check', async () => {
    const workflow = await buildApprovedWorkflow();
    const controller = new AbortController();
    const deps = createDeps({
      tabUrls: ['https://shop.example.com/page'],
    });

    // Override getTabUrl to abort after it returns.
    const originalGetTabUrl = deps.getTabUrl;
    deps.getTabUrl = (tabId: number): Promise<string> => {
      const url = originalGetTabUrl(tabId);
      controller.abort();
      return Promise.resolve(url);
    };

    const result = await runWorkflow(deps, {
      signal: controller.signal,
      tabId: 1,
      workflow,
    });
    expect(result).toStrictEqual({ error: 'Run stopped.', ok: false });
  });

  it('stops on abort after evalInTab, before parsing envelope', async () => {
    const workflow = await buildApprovedWorkflow();
    const controller = new AbortController();
    const deps = createDeps({
      evalResponses: [
        { ok: true, value: { dryRunActions: [], ok: true, value: { done: true, result: 1 } } },
      ],
      tabUrls: ['https://shop.example.com/page'],
    });

    // Override evalInTab to abort after it returns.
    const originalEvalInTab = deps.evalInTab;
    deps.evalInTab = (
      tabId: number,
      code: string,
      expectedOrigin: string
    ): Promise<EvalTabResult> => {
      const result = originalEvalInTab(tabId, code, expectedOrigin);
      controller.abort();
      return Promise.resolve(result);
    };

    const result = await runWorkflow(deps, {
      signal: controller.signal,
      tabId: 1,
      workflow,
    });
    expect(result).toStrictEqual({ error: 'Run stopped.', ok: false });
  });

  it('returns a clean failure for non-serializable initial input', async () => {
    const workflow = await buildApprovedWorkflow();
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    const deps = createDeps();
    const result = await runWorkflow(deps, { input: circular, tabId: 1, workflow });
    expect(result).toStrictEqual({
      error: 'run_workflow input is not JSON-serializable.',
      ok: false,
    });
  });

  it('dry run aggregates actions across multiple pages', async () => {
    const workflow = await buildApprovedWorkflow({
      script: `
        page.click('.next-btn');
        return { navigate: 'https://shop.example.com/page2', state: { page: 2 } };
      `,
    });
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'click', selector: '.next-btn' }],
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: { page: 2 } },
          },
        },
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'click', selector: '.submit-btn' }],
            ok: true,
            value: { done: true, result: 'done' },
          },
        },
      ],
      tabUrls: ['https://shop.example.com/page1', 'https://shop.example.com/page2'],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: [
        { action: 'click', selector: '.next-btn' },
        { action: 'click', selector: '.submit-btn' },
      ],
      ok: true,
      pagesVisited: 2,
      result: 'done',
    });
  });

  it('dry run keeps accumulated actions when the page limit is exceeded', async () => {
    const navigateReturns = Array.from({ length: 21 }, (_unused, idx) => ({
      ok: true as const,
      value: {
        dryRunActions: [{ action: 'click', selector: `.next-${String(idx)}` }],
        ok: true as const,
        value: {
          navigate: `https://shop.example.com/page${String(idx + 1)}`,
          state: { page: idx },
        },
      },
    }));
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: navigateReturns,
      tabUrls: Array.from(
        { length: 20 },
        (_unused, idx) => `https://shop.example.com/page${String(idx)}`
      ),
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });
    expect(result).toStrictEqual({
      dryRunActions: Array.from({ length: 20 }, (_unused, idx) => ({
        action: 'click',
        selector: `.next-${String(idx)}`,
      })),
      error:
        'Workflow exceeded the page limit (20 pages). The script returned { navigate } on every page. Branch on state so the results page returns { done: true, result } — e.g. first page returns { navigate: url, state: { searched: true } }, and when state.searched is true the script reads the results and finishes.',
      ok: false,
    });
  });
});

describe('workflow params and input', () => {
  it('injects input into the page code and exposes the waitFor helper', () => {
    const code = buildWorkflowPageCode('return { done: true, result: 1 };', {}, false, {
      destination: 'SFO',
    });

    expect(code).toContain('input: {"destination":"SFO"}');
    expect(code).toContain('async waitFor(selector, timeoutMs)');
  });

  it('defaults input to an empty object in the page code', () => {
    const code = buildWorkflowPageCode('return { done: true, result: 1 };', {}, false);
    expect(code).toContain('input: {}');
  });

  it('records waitFor as a dry-run action instead of polling', () => {
    const code = buildWorkflowPageCode('return { done: true, result: 1 };', {}, true);
    expect(code).toContain("dryRunActions.push({ action: 'waitFor', selector }); return;");
  });

  it('rejects a run when required params are missing, before any navigation', async () => {
    const workflow = await buildApprovedWorkflow({
      params: [
        {
          description: 'City or airport to fly to',
          example: 'SFO',
          name: 'destination',
          required: true,
        },
        { description: 'Departure date', name: 'date', required: true },
        { description: 'Cabin class', name: 'cabin' },
      ],
      startUrl: 'https://shop.example.com/start',
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { input: { date: '2026-09-01' }, tabId: 1, workflow });

    expect(result).toStrictEqual({
      error:
        'Missing required input: "destination" — City or airport to fly to (e.g. "SFO"). ' +
        'Call run_workflow again with input: {"destination":"SFO"}.',
      ok: false,
    });
    expect(deps.navigateUrls).toStrictEqual([]);
  });

  it('runs when only optional params are missing', async () => {
    const workflow = await buildApprovedWorkflow({
      params: [{ description: 'Cabin class', name: 'cabin' }],
    });
    const deps = createDeps({
      evalResponses: [{ ok: true, value: { ok: true, value: { done: true, result: 'ok' } } }],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });
    expect(result).toStrictEqual({ ok: true, pagesVisited: 1, result: 'ok' });
  });

  it.each(['SFO', [['SFO']], 42])(
    'rejects non-object input %j with an actionable message',
    async badInput => {
      const workflow = await buildApprovedWorkflow();
      const deps = createDeps();

      const result = await runWorkflow(deps, { input: badInput, tabId: 1, workflow });
      expect(result).toStrictEqual({
        error:
          'run_workflow input must be a JSON object mapping declared param names to values, e.g. {}. Declared params: none — omit input entirely.',
        ok: false,
      });
    }
  );

  it.each([
    ['string-encoded JSON', '{"destination": "SFO"}'],
    ['chat-template arg pairs', '<arg_key>destination</arg_key>\n<arg_value>SFO</arg_value>'],
    ['arg pairs missing the final closing tag', '\n<arg_key>destination</arg_key>\n<arg_value>SFO'],
  ])('coerces %s input and runs', async (_label, stringInput) => {
    const evalCodes: string[] = [];
    const deps = createDeps({
      evalResponses: [{ ok: true, value: { ok: true, value: { done: true, result: 'ok' } } }],
    });
    const capturingDeps = {
      ...deps,
      evalInTab: (tabId: number, code: string, expectedOrigin: string) => {
        evalCodes.push(code);
        return deps.evalInTab(tabId, code, expectedOrigin);
      },
    };
    const workflow = await buildApprovedWorkflow({
      params: [{ description: 'Destination city', name: 'destination', required: true }],
    });

    const result = await runWorkflow(capturingDeps, { input: stringInput, tabId: 1, workflow });

    expect(result).toStrictEqual({ ok: true, pagesVisited: 1, result: 'ok' });
    expect(evalCodes[0]).toContain('input: {"destination":"SFO"}');
  });

  it('treats a whitespace-only string input as no input', async () => {
    const workflow = await buildApprovedWorkflow({
      params: [{ description: 'Destination city', name: 'destination', required: true }],
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { input: '\t\t\t', tabId: 1, workflow });

    // No input at all on a required-param workflow: the missing-params error, not the shape error.
    expect(result).toStrictEqual({
      error:
        'Missing required input: "destination" — Destination city. Call run_workflow again with input: {"destination":"<value>"}.',
      ok: false,
    });
  });

  it('names the declared params and a required-param example when rejecting a bad input shape', async () => {
    const workflow = await buildApprovedWorkflow({
      params: [
        { description: 'Cabin class', name: 'cabin' },
        { description: 'Destination city', name: 'destination', required: true },
      ],
    });
    const deps = createDeps();

    const result = await runWorkflow(deps, { input: 'SFO', tabId: 1, workflow });
    expect(result).toStrictEqual({
      error:
        'run_workflow input must be a JSON object mapping declared param names to values, e.g. {"destination": "<value>"}. Declared params: cabin, destination.',
      ok: false,
    });
  });

  it('re-injects input on every page across navigations', async () => {
    const evalCodes: string[] = [];
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            ok: true,
            value: { navigate: 'https://shop.example.com/page2', state: { step: 2 } },
          },
        },
        { ok: true, value: { ok: true, value: { done: true, result: 'end' } } },
      ],
      tabUrls: ['https://shop.example.com/page1', 'https://shop.example.com/page2'],
    });
    const capturingDeps = {
      ...deps,
      evalInTab: (tabId: number, code: string, expectedOrigin: string) => {
        evalCodes.push(code);
        return deps.evalInTab(tabId, code, expectedOrigin);
      },
    };
    const workflow = await buildApprovedWorkflow();

    const result = await runWorkflow(capturingDeps, {
      input: { destination: 'SFO' },
      tabId: 1,
      workflow,
    });

    expect(result).toStrictEqual({ ok: true, pagesVisited: 2, result: 'end' });
    expect({
      count: evalCodes.length,
      firstInput: evalCodes[0]?.includes('input: {"destination":"SFO"}'),
      firstState: evalCodes[0]?.includes('state: {"input":{"destination":"SFO"}}'),
      secondInput: evalCodes[1]?.includes('input: {"destination":"SFO"}'),
      secondState: evalCodes[1]?.includes('state: {"step":2}'),
    }).toStrictEqual({
      count: 2,
      firstInput: true,
      firstState: true,
      secondInput: true,
      secondState: true,
    });
  });
});

describe('dry-run selector verification', () => {
  it('marks post-action selector misses as unverified instead of hard failures', () => {
    const code = buildWorkflowPageCode('return { done: true, result: 1 };', {}, true);

    expect(code).toContain('if (dryRun && dryRunActions.length > 0)');
    expect(code).toContain('kiloDryRunUnverified');
  });

  it('reports success with recorded actions when a dry run cannot reach later content', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'click', selector: '#search' }],
            dryRunUnverified: true,
            error: 'Selector not reachable in a dry run: .result',
            ok: false,
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });

    expect(result.ok).toBe(true);
    expect(result.dryRunActions).toStrictEqual([{ action: 'click', selector: '#search' }]);
  });

  it('shortens the page URL in a dry-run unverified note', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'click', selector: '#search' }],
            dryRunUnverified: true,
            error: 'Selector not reachable at https://shop.example.com/page?page=2#frag',
            ok: false,
          },
        },
      ],
      tabUrls: ['https://shop.example.com/page?page=2#frag'],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });

    expect(result).toMatchObject({
      dryRunActions: [{ action: 'click', selector: '#search' }],
      ok: true,
      pagesVisited: 1,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).toContain(
      'Selector not reachable at https://shop.example.com/page That is expected in a dry run'
    );
    expect(serialized).not.toContain('page=2');
  });

  it('still fails a dry run when a selector is wrong before any action', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [],
            dryRunUnverified: false,
            error: 'No element matches selector: #missing',
            ok: false,
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });

    expect(result.ok).toBe(false);
  });

  it('treats a dry run that returns nothing after recorded actions as verified', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [
        {
          ok: true,
          value: {
            dryRunActions: [{ action: 'fill', selector: '#origin' }],
            ok: true,
            value: undefined,
          },
        },
      ],
    });

    const result = await runWorkflow(deps, { dryRun: true, tabId: 1, workflow });

    expect(result.ok).toBe(true);
  });

  it('fails a real run that returns nothing', async () => {
    const workflow = await buildApprovedWorkflow();
    const deps = createDeps({
      evalResponses: [{ ok: true, value: { dryRunActions: [], ok: true, value: undefined } }],
    });

    const result = await runWorkflow(deps, { tabId: 1, workflow });

    expect(result.ok).toBe(false);
  });
});

describe('run input bound', () => {
  it('rejects an oversized input before touching the page', async () => {
    const workflow = await buildApprovedWorkflow({ startUrl: 'https://shop.example.com/start' });
    const deps = createDeps();

    const result = await runWorkflow(deps, {
      input: { blob: 'x'.repeat(20_000) },
      tabId: 1,
      workflow,
    });

    expect(result).toStrictEqual({
      error:
        'run_workflow input exceeds the size limit (16000 characters). Pass only the values the workflow declares as params.',
      ok: false,
    });
    expect(deps.navigateUrls).toStrictEqual([]);
  });
});

describe('workflow script envelope contracts', () => {
  it('parses an ok envelope without dryRunActions and defaults dryRunActions to []', () => {
    expect(
      scriptEnvelopeSchema.parse({ ok: true, value: { done: true, result: 42 } })
    ).toStrictEqual({
      dryRunActions: [],
      ok: true,
      value: { done: true, result: 42 },
    });
  });

  it('parses a failed envelope with dryRunActions and dryRunUnverified', () => {
    expect(
      scriptEnvelopeSchema.parse({
        dryRunActions: [{ action: 'click', selector: '#go' }],
        dryRunUnverified: true,
        error: 'not found',
        ok: false,
      })
    ).toStrictEqual({
      dryRunActions: [{ action: 'click', selector: '#go' }],
      dryRunUnverified: true,
      error: 'not found',
      ok: false,
    });
  });

  it('parses the { done: true, result } completion shape with or without result', () => {
    expect(workflowScriptResultSchema.parse({ done: true, result: 'ok' })).toStrictEqual({
      done: true,
      result: 'ok',
    });
    expect(workflowScriptResultSchema.parse({ done: true })).toStrictEqual({ done: true });
    expect(workflowScriptResultSchema.safeParse({ done: false, result: 'no' }).success).toBe(false);
  });
});
