import './pr-merge-sheet.test-mocks';
import { describe, expect, it } from 'vitest';
import * as Haptics from 'expo-haptics';
import { type ProviderPrMergeState } from '@kilocode/app-shared/provider-review';
import { act } from '@/test/renderer';
import { consumeMergePartialSuccess } from '@/lib/pr-review/merge/merge-result-banner-store';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';
import {
  baseProps,
  button,
  deferred,
  draftKey,
  edit,
  hosts,
  mergeResult,
  mount,
  press,
  seedDraft,
  state,
  storedDraft,
  submit,
  update,
  visibleText,
} from './pr-merge-sheet.test-support';

const ref = { platform: 'github', owner: 'octocat', repo: 'hello', number: 1 } as const;
const gitlab: ProviderPrRef = { platform: 'gitlab', projectPath: 'octocat/hello', mrIid: 1 };
const allowedMergeState: ProviderPrMergeState = {
  canMerge: true,
  approvalsRequired: 0,
  pipelineMustSucceed: false,
  conflicts: false,
  blockedReasons: [],
};

describe('PrMergeSheet submission', () => {
  it('requires confirmation and submits the values edited in real fields', async () => {
    const renderer = await mount();
    await edit(renderer, 'Commit title', '  Edited title  ');
    await edit(renderer, 'Commit message', '  Edited message  ');
    await press(renderer, 'Merge');

    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
    expect(hosts(renderer, 'ConfirmDialog')[0]?.props.title).toBe('Merge pull request?');
    await press(renderer, 'Confirm Merge');

    expect(state.merge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      owner: 'octocat',
      repo: 'hello',
      number: 1,
      method: 'squash',
      expectedHeadSha: baseProps.headSha,
      commitTitle: 'Edited title',
      commitMessage: 'Edited message',
      deleteBranch: true,
    });
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
    expect(Haptics.notificationAsync).toHaveBeenCalledWith(
      Haptics.NotificationFeedbackType.Success
    );
  });

  it('uses the rendered method and delete-branch controls on submit', async () => {
    const renderer = await mount();
    const rebase = hosts(renderer, 'Pressable').find(
      node => node.props.accessibilityLabel === 'Rebase and merge'
    );
    if (!rebase) {
      throw new Error('Rebase method missing');
    }
    await act(() => {
      (rebase.props.onPress as () => void)();
    });
    const toggle = hosts(renderer, 'Switch')[0];
    if (!toggle) {
      throw new Error('Delete branch toggle missing');
    }
    await act(() => {
      (toggle.props.onValueChange as (value: boolean) => void)(false);
    });
    await submit(renderer);

    expect(state.merge.mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'rebase',
        deleteBranch: false,
      })
    );
  });

  it('clears a successfully merged draft without a partial-success banner', async () => {
    seedDraft('u1', draftKey, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mount();
    await edit(renderer, 'Commit message', 'Pending message');
    await submit(renderer);

    expect(storedDraft()).toBeNull();
    expect(consumeMergePartialSuccess(ref)).toBeNull();
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
  });

  it('preserves a branch-delete warning while still completing the merge', async () => {
    state.merge.mutateAsync.mockResolvedValue({
      ...mergeResult,
      branchDeleted: false,
      branchDeleteError: 'Reference does not exist',
    });
    seedDraft('u1', draftKey, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mount();
    await submit(renderer);

    expect(consumeMergePartialSuccess(ref)).toEqual({ reason: 'Reference does not exist' });
    expect(storedDraft()).toBeNull();
    expect(Haptics.notificationAsync).toHaveBeenCalledOnce();
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
  });

  it('stores a GitLab partial-success banner under the full provider ref', async () => {
    state.merge.mutateAsync.mockResolvedValue({
      ...mergeResult,
      branchDeleted: false,
      branchDeleteError: 'Reference does not exist',
    });
    const renderer = await mount({ prRef: gitlab, mergeState: allowedMergeState });
    await submit(renderer);

    expect(consumeMergePartialSuccess(gitlab)).toEqual({ reason: 'Reference does not exist' });
    expect(consumeMergePartialSuccess(ref)).toBeNull();
  });

  it('confirms the real auto-merge CTA, submits edited values, and clears its draft', async () => {
    seedDraft('u1', draftKey, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mount({ mode: 'enable-auto-merge' });
    await edit(renderer, 'Commit title', 'Auto title');
    await edit(renderer, 'Commit message', 'Auto message');
    await press(renderer, 'Enable auto-merge');
    expect(state.autoMerge.mutateAsync).not.toHaveBeenCalled();
    await press(renderer, 'Confirm Enable auto-merge');

    expect(state.autoMerge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      prNodeId: 'pr-node-1',
      method: 'SQUASH',
      commitTitle: 'Auto title',
      commitMessage: 'Auto message',
      expectedHeadOid: 'a'.repeat(40),
    });
    expect(storedDraft()).toBeNull();
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
  });

  it('dismisses and clears the draft as soon as the merge mutation settles', async () => {
    const pending = deferred<typeof mergeResult>();
    state.merge.mutateAsync.mockReturnValue(pending.promise);
    seedDraft('u1', draftKey, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mount();
    await press(renderer, 'Merge');
    await act(async () => {
      (button(renderer, 'Confirm Merge').props.onPress as () => void)();
      pending.resolve(mergeResult);
      await Promise.resolve();
      expect(baseProps.onDismiss).toHaveBeenCalledOnce();
    });
    expect(storedDraft()).toBeNull();
  });

  it('keeps the mounted reviewed head when the overview head advances', async () => {
    const renderer = await mount();
    const pinned = baseProps.headSha;
    const moved = 'b'.repeat(40);
    await update(renderer, { headSha: moved });
    const text = visibleText(renderer);
    expect(text).toContain('This changed while you were working on it. Reload it and try again.');
    expect(text).toContain(`${pinned.slice(0, 7)} → ${moved.slice(0, 7)}`);
    expect(button(renderer, 'Merge').props.disabled).toBe(true);
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });

  it('refuses an already-open confirmation when the head advances', async () => {
    const renderer = await mount();
    await press(renderer, 'Merge');
    expect(hosts(renderer, 'ConfirmDialog')).toHaveLength(1);
    await update(renderer, { headSha: 'b'.repeat(40) });
    expect(visibleText(renderer)).toContain(
      'This changed while you were working on it. Reload it and try again.'
    );
    await press(renderer, 'Confirm Merge');
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });

  it('warns when the route reviewed head differs from the live head', async () => {
    const reviewed = 'c'.repeat(40);
    const live = 'd'.repeat(40);
    const renderer = await mount({ headSha: live, reviewedHeadSha: reviewed });
    const text = visibleText(renderer);
    expect(text).toContain('This changed while you were working on it. Reload it and try again.');
    expect(text).toContain(`${reviewed.slice(0, 7)} → ${live.slice(0, 7)}`);
    expect(button(renderer, 'Merge').props.disabled).toBe(true);
  });

  it('treats reviewed and live head SHAs case-insensitively and submits the canonical form', async () => {
    const lowercase = `abcdef${'0'.repeat(34)}`;
    const uppercase = lowercase.toUpperCase();
    const renderer = await mount({ headSha: lowercase, reviewedHeadSha: uppercase });
    expect(visibleText(renderer)).not.toContain(
      'This changed while you were working on it. Reload it and try again.'
    );
    expect(button(renderer, 'Merge').props.disabled).toBe(false);
    await submit(renderer);
    expect(state.merge.mutateAsync).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ expectedHeadSha: lowercase })
    );
  });

  it('resets the pinned head when the sheet switches to another PR identity', async () => {
    const renderer = await mount({
      headSha: 'a'.repeat(40),
      reviewedHeadSha: 'a'.repeat(40),
    });
    await update(renderer, {
      number: 2,
      headSha: 'b'.repeat(40),
      reviewedHeadSha: undefined,
    });
    expect(visibleText(renderer)).not.toContain(
      'This changed while you were working on it. Reload it and try again.'
    );
    expect(button(renderer, 'Merge').props.disabled).toBe(false);
    await update(renderer, {
      number: 2,
      headSha: 'c'.repeat(40),
      reviewedHeadSha: undefined,
    });
    const text = visibleText(renderer);
    expect(text).toContain('This changed while you were working on it. Reload it and try again.');
    expect(text).toContain('bbbbbbb → ccccccc');
    expect(button(renderer, 'Merge').props.disabled).toBe(true);
  });

  it('does not offer confirmation when every merge method is disabled', async () => {
    const renderer = await mount({
      repo: {
        ...baseProps.repo,
        allowMergeCommit: false,
        allowSquashMerge: false,
        allowRebaseMerge: false,
      },
    });
    expect(button(renderer, 'Merge').props.disabled).toBe(true);
    expect(hosts(renderer, 'ConfirmDialog')).toHaveLength(0);
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });
});

describe('PrMergeSheet half-detent layout', () => {
  async function layout(renderer: Awaited<ReturnType<typeof mount>>, height: number) {
    const scroll = hosts(renderer, 'ScrollView')[0];
    if (!scroll) {
      throw new Error('Sheet ScrollView missing');
    }
    await act(() => {
      (scroll.props.onLayout as (event: { nativeEvent: { layout: { height: number } } }) => void)({
        nativeEvent: { layout: { height } },
      });
    });
  }
  const renderCount = () => state.useWindowDimensions.mock.calls.length;

  it('keeps the initial full layout until a measured height is half-detent', async () => {
    const renderer = await mount();
    expect(hosts(renderer, 'Switch')).toHaveLength(1);
  });

  it('does not re-render for layout frames on the same side of the threshold', async () => {
    const renderer = await mount();
    const initialRenders = renderCount();
    // 800 * 0.65 = 520; at or above the boundary stays full.
    for (const height of [800, 700, 600, 521, 520]) {
      // eslint-disable-next-line no-await-in-loop -- each frame must commit before the next assertion
      await layout(renderer, height);
      expect(renderCount()).toBe(initialRenders);
      expect(hosts(renderer, 'Switch')).toHaveLength(1);
    }

    await layout(renderer, 519.99);
    expect(renderCount()).toBe(initialRenders + 1);
    expect(hosts(renderer, 'Switch')).toHaveLength(0);

    const halfDetentRenders = renderCount();
    for (const height of [500, 400, 200, 1]) {
      // eslint-disable-next-line no-await-in-loop -- each frame must commit before the next assertion
      await layout(renderer, height);
      expect(renderCount()).toBe(halfDetentRenders);
      expect(hosts(renderer, 'Switch')).toHaveLength(0);
    }

    // Collapsing to a non-positive height returns to the full layout once.
    await layout(renderer, 0);
    expect(renderCount()).toBe(halfDetentRenders + 1);
    expect(hosts(renderer, 'Switch')).toHaveLength(1);

    const fullRenders = renderCount();
    await layout(renderer, -1);
    expect(renderCount()).toBe(fullRenders);
    expect(hosts(renderer, 'Switch')).toHaveLength(1);
  });

  it('reconciles the last measured height when the window height changes', async () => {
    const renderer = await mount();
    await layout(renderer, 400);
    expect(hosts(renderer, 'Switch')).toHaveLength(0);

    const beforeFullWindow = renderCount();
    // 400 < 700 * 0.65 = 455, still half-detent.
    state.windowHeight = 700;
    await update(renderer);
    expect(renderCount()).toBe(beforeFullWindow + 1);
    expect(hosts(renderer, 'Switch')).toHaveLength(0);

    const beforeHalfWindow = renderCount();
    // 400 >= 600 * 0.65 = 390, classification flips.
    state.windowHeight = 600;
    await update(renderer);
    expect(renderCount()).toBe(beforeHalfWindow + 2);
    expect(hosts(renderer, 'Switch')).toHaveLength(1);

    const beforeStableWindow = renderCount();
    // 400 >= 500 * 0.65 = 325, stays full.
    state.windowHeight = 500;
    await update(renderer);
    expect(renderCount()).toBe(beforeStableWindow + 1);
    expect(hosts(renderer, 'Switch')).toHaveLength(1);
  });
});

describe('PrMergeSheet body side insets', () => {
  const LANDSCAPE_LEFT = 51;

  it('clears the landscape cutout on the form body', async () => {
    state.insets.left = LANDSCAPE_LEFT;
    const renderer = await mount();

    // One wrapper around the form body. `PrFormSheetFooter` clears the same
    // insets on its own bar (a real `ScreenFooter` in the app), so a second
    // padding around both would push the CTAs a cutout width into the column.
    const padded = renderer.root.findAll(node => {
      if (String(node.type) !== 'View') {
        return false;
      }
      const style: unknown = node.props.style;
      return typeof style === 'object' && style !== null && 'paddingLeft' in style;
    });
    expect(padded.map(node => node.props.style)).toEqual([
      { paddingLeft: LANDSCAPE_LEFT, paddingRight: 8 },
    ]);

    state.insets.left = 0;
  });
});
