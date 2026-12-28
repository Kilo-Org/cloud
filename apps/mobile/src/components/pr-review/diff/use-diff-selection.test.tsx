import { createElement } from 'react';
import { TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  clearDiffSelection,
  getDiffSelection,
  setDiffSelection,
} from '@/lib/pr-review/diff-selection-bridge';
import { type DiffViewMode } from '@/lib/pr-review/diff/pr-diff-list-items';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';
import { clearAllRouteSlots } from '@/lib/route-registry';
import { type LineTapArgs } from './pr-diff-file-list-render';
import { useDiffSelection } from './use-diff-selection';

const PR_A = { owner: 'octocat', repo: 'hello', number: 1 };
const PR_B = { owner: 'octocat', repo: 'hello', number: 2 };
const GITLAB_REF: ProviderPrRef = { platform: 'gitlab', projectPath: 'octocat/hello', mrIid: 1 };

type HookResult = ReturnType<typeof useDiffSelection>;
type HookArgs = Parameters<typeof useDiffSelection>[0];

function tap(overrides: Partial<LineTapArgs> = {}): LineTapArgs {
  return {
    filePath: 'src/foo.ts',
    hunkKey: 'src/foo.ts:0',
    side: 'RIGHT',
    line: 5,
    text: 'line 5',
    hunk: {
      header: '@@ -1,2 +1,2 @@',
      oldStart: 1,
      oldLines: 2,
      newStart: 1,
      newLines: 2,
      lines: [
        { type: 'context', oldLine: 5, newLine: 5, text: 'line 5', noNewlineAtEndOfFile: false },
        { type: 'add', newLine: 6, text: 'line 6', noNewlineAtEndOfFile: false },
      ],
    },
    ...overrides,
  };
}

function Harness({
  args,
  onResult,
}: Readonly<{ args: HookArgs; onResult: (result: HookResult) => void }>) {
  const result = useDiffSelection(args);
  onResult(result);
  return null;
}

const mounted: (() => void)[] = [];

function mountHook(initialArgs: HookArgs) {
  const state: { current: HookResult | undefined } = { current: undefined };
  const render = (args: HookArgs) =>
    createElement(Harness, {
      args,
      onResult: (result: HookResult) => {
        state.current = result;
      },
    });
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  TestRenderer.act(() => {
    holder.current = TestRenderer.create(render(initialArgs));
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  const result = () => {
    if (!state.current) {
      throw new Error('hook result was not captured');
    }
    return state.current;
  };
  let isMounted = true;
  const unmount = () => {
    if (!isMounted) {
      return;
    }
    isMounted = false;
    TestRenderer.act(() => {
      renderer.unmount();
    });
  };
  mounted.push(unmount);
  return {
    result,
    rerender: (args: HookArgs) => {
      TestRenderer.act(() => {
        renderer.update(render(args));
      });
    },
    unmount,
  };
}

function baseArgs(overrides: Partial<HookArgs> = {}): HookArgs {
  return {
    ...PR_A,
    viewMode: 'unified' as DiffViewMode,
    isTablet: false,
    ...overrides,
  };
}

describe('useDiffSelection', () => {
  beforeEach(() => {
    clearAllRouteSlots();
  });

  afterEach(() => {
    while (mounted.length > 0) {
      mounted.pop()?.();
    }
    clearAllRouteSlots();
  });

  it('writes a line tap to the bridge and derives the highlight from it', () => {
    const hook = mountHook(baseArgs());
    const tapped = tap();

    TestRenderer.act(() => {
      hook.result().handleLineTap(tapped);
    });

    expect(getDiffSelection(PR_A)).toMatchObject({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      path: 'src/foo.ts',
      side: 'RIGHT',
      line: 5,
      hunkKey: 'src/foo.ts:0',
      selectedText: 'line 5',
    });
    expect(hook.result().selection).toEqual({
      path: 'src/foo.ts',
      side: 'RIGHT',
      hunkKey: 'src/foo.ts:0',
      startLine: 5,
      line: 5,
      selectedText: 'line 5',
    });
    expect(hook.result().selectionView).toEqual(hook.result().selection);
  });

  it('extends a range across taps using the bridge entry as previous state', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap({ line: 5, text: 'line 5' }));
    });
    TestRenderer.act(() => {
      hook.result().handleLineTap(tap({ line: 6, text: 'line 6' }));
    });

    expect(getDiffSelection(PR_A)).toMatchObject({
      startLine: 5,
      line: 6,
      selectedText: 'line 5\nline 6',
    });
    expect(hook.result().selection).toMatchObject({ startLine: 5, line: 6 });
  });

  it('clears both the rendered selection and the bridge through clearSelection', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap());
    });
    expect(getDiffSelection(PR_A)).not.toBeNull();

    TestRenderer.act(() => {
      hook.result().clearSelection();
    });

    expect(hook.result().selection).toBeNull();
    expect(getDiffSelection(PR_A)).toBeNull();
  });

  it('clears the bridge when switching to side-by-side on tablet', () => {
    const hook = mountHook(baseArgs({ isTablet: true, viewMode: 'unified' }));

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap());
    });
    expect(getDiffSelection(PR_A)).not.toBeNull();

    hook.rerender(baseArgs({ isTablet: true, viewMode: 'side-by-side' }));

    expect(getDiffSelection(PR_A)).toBeNull();
    expect(hook.result().selection).toBeNull();
  });

  it('drops the bridge entry when the hook unmounts', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap());
    });
    expect(getDiffSelection(PR_A)).not.toBeNull();

    hook.unmount();

    expect(getDiffSelection(PR_A)).toBeNull();
  });

  it('keeps the derived selection identity stable across unrelated rerenders', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap());
    });
    const first = hook.result().selection;
    expect(first).not.toBeNull();

    hook.rerender(baseArgs());

    expect(hook.result().selection).toBe(first);
  });

  it('reacts to direct bridge updates without a local state write', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      setDiffSelection({
        ...PR_A,
        path: 'src/other.ts',
        side: 'LEFT',
        line: 9,
        hunkKey: 'src/other.ts:1',
        selectedText: 'removed',
      });
    });

    expect(hook.result().selection).toEqual({
      path: 'src/other.ts',
      side: 'LEFT',
      hunkKey: 'src/other.ts:1',
      startLine: 9,
      line: 9,
      selectedText: 'removed',
    });

    TestRenderer.act(() => {
      clearDiffSelection(PR_A);
    });

    expect(hook.result().selection).toBeNull();
  });

  it('keeps selections isolated per PR and per provider identity', () => {
    const hook = mountHook(baseArgs());

    TestRenderer.act(() => {
      setDiffSelection({
        ...PR_B,
        path: 'src/b.ts',
        side: 'RIGHT',
        line: 2,
        selectedText: 'b',
      });
      setDiffSelection({
        ...PR_A,
        ref: GITLAB_REF,
        path: 'src/gitlab.ts',
        side: 'RIGHT',
        line: 3,
        selectedText: 'gitlab',
      });
    });

    expect(hook.result().selection).toBeNull();

    TestRenderer.act(() => {
      hook.result().handleLineTap(tap());
    });

    expect(getDiffSelection(PR_A)?.path).toBe('src/foo.ts');
    expect(getDiffSelection(PR_B)?.path).toBe('src/b.ts');
    expect(getDiffSelection({ ...PR_A, ref: GITLAB_REF })?.path).toBe('src/gitlab.ts');
  });
});
