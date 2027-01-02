import './pr-merge-sheet.test-mocks';
import { describe, expect, it, vi } from 'vitest';
import { type ProviderPrMergeState } from '@kilocode/app-shared/provider-review';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import {
  type ProviderPrRef,
  providerPrRefKey,
  ProviderPrScopeProvider,
} from '@/lib/pr-review/provider-pr-ref';
import { PrMergeSheet } from './pr-merge-sheet';
import {
  baseProps,
  button,
  chipChecked,
  draftKey,
  edit,
  hosts,
  input,
  mount,
  press,
  seedDraft,
  state,
  storedDraft,
  submit,
  unmount,
  update,
  visibleText,
} from './pr-merge-sheet.test-support';

const gitlab: ProviderPrRef = { platform: 'gitlab', projectPath: 'octocat/hello', mrIid: 1 };
const bitbucket: ProviderPrRef = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'hello',
  prId: 1,
};
const allowed: ProviderPrMergeState = {
  canMerge: true,
  approvalsRequired: 0,
  pipelineMustSucceed: false,
  conflicts: false,
  blockedReasons: [],
};

describe('PrMergeSheet provider behavior', () => {
  it('submits the edited GitLab title and message with the head fence and squash choice', async () => {
    const key = `${draftKey}@${providerPrRefKey(gitlab)}@org:null`;
    seedDraft('u1', key, { title: 'GitLab saved title', message: 'GitLab saved message' });
    seedDraft('u1', draftKey, { title: 'GitHub saved title', message: 'GitHub saved message' });
    const renderer = await mount({ prRef: gitlab, mergeState: allowed });
    expect(input(renderer, 'Commit title').props.defaultValue).toBe('GitLab saved title');
    await edit(renderer, 'Commit title', '  GitLab edit  ');
    await edit(renderer, 'Commit message', '  GitLab message  ');
    await press(renderer, 'Merge');
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
    expect(hosts(renderer, 'ConfirmDialog')[0]?.props.title).toBe('Merge?');
    await press(renderer, 'Confirm Merge');

    expect(state.merge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      expectedHeadSha: baseProps.headSha,
      squash: true,
      deleteBranch: true,
      commitTitle: 'GitLab edit',
      commitMessage: 'GitLab message',
    });
    expect(storedDraft('u1', key)).toBeNull();
    expect(storedDraft()?.title).toBe('GitHub saved title');
  });

  it('isolates unhinted GitLab drafts across organization scopes', async () => {
    const baseKey = `${draftKey}@${providerPrRefKey(gitlab)}`;
    const personalKey = `${baseKey}@org:null`;
    const orgAKey = `${baseKey}@org:${JSON.stringify('org-a')}`;
    const orgBKey = `${baseKey}@org:${JSON.stringify('org-b')}`;
    seedDraft('u1', baseKey, { title: 'Legacy unscoped title' });
    seedDraft('u1', personalKey, { title: 'Personal title' });
    seedDraft('u1', orgAKey, { title: 'Org A title' });
    seedDraft('u1', orgBKey, { title: 'Org B title' });

    const renderForScope = (organizationId: string | null) => (
      <ProviderPrScopeProvider value={{ ref: gitlab, organizationId }}>
        <PrMergeSheet {...baseProps} prRef={gitlab} mergeState={allowed} />
      </ProviderPrScopeProvider>
    );
    const holder: { current: ReactTestRenderer | undefined } = { current: undefined };
    await act(async () => {
      holder.current = TestRenderer.create(renderForScope(null));
      await Promise.resolve();
    });
    const renderer = holder.current;
    if (!renderer) {
      throw new Error('Merge sheet did not mount');
    }
    try {
      expect(input(renderer, 'Commit title').props.defaultValue).toBe('Personal title');

      await act(async () => {
        renderer.update(renderForScope('org-a'));
        await Promise.resolve();
      });
      expect(input(renderer, 'Commit title').props.defaultValue).toBe('Org A title');

      await act(async () => {
        renderer.update(renderForScope('org-b'));
        await Promise.resolve();
      });
      expect(input(renderer, 'Commit title').props.defaultValue).toBe('Org B title');
    } finally {
      await unmount(renderer);
    }
  });

  it('offers only Bitbucket merge and sends a message without an invisible title', async () => {
    const renderer = await mount({ prRef: bitbucket, mergeState: allowed });
    expect(hosts(renderer, 'TextInput').map(node => node.props.accessibilityLabel)).toEqual([
      'Commit message',
    ]);
    // The method picker is one labelled pressable per method; the delete-branch
    // row adds an unlabelled one, which the filter leaves out.
    expect(
      hosts(renderer, 'Pressable')
        .map(node => node.props.accessibilityLabel)
        .filter(label => label !== undefined)
    ).toEqual(['Create a merge commit']);
    await edit(renderer, 'Commit message', '  Bitbucket message  ');
    await submit(renderer);
    expect(state.merge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      expectedHeadSha: baseProps.headSha,
      deleteBranch: true,
      commitMessage: 'Bitbucket message',
    });
  });

  it('offers GitLab merge and squash without rebase and falls back to the first allowed method', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mergeState: allowed,
      initialMethod: 'rebase',
      repo: { ...baseProps.repo, allowMergeCommit: false, allowSquashMerge: true },
    });
    expect(
      hosts(renderer, 'Pressable')
        .map(node => node.props.accessibilityLabel)
        .filter(label => label !== undefined)
    ).toEqual(['Create a merge commit', 'Squash and merge']);
    expect(chipChecked(renderer, 'Create a merge commit')).toBe(true);
    await edit(renderer, 'Commit title', 'GitLab title');
    await edit(renderer, 'Commit message', 'GitLab message');
    await submit(renderer);
    expect(state.merge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      expectedHeadSha: baseProps.headSha,
      squash: false,
      deleteBranch: true,
      commitTitle: 'GitLab title',
      commitMessage: 'GitLab message',
    });
  });

  it('replaces a blocked form with restrictions and keeps Discard available', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mergeState: {
        ...allowed,
        canMerge: false,
        approvalsRequired: 2,
        pipelineMustSucceed: true,
        conflicts: true,
        blockedReasons: [
          { code: 'conflicts', message: 'Provider conflict' },
          { code: 'failing_pipeline', message: 'Provider pipeline failure' },
          { code: 'other', message: 'A merge is already running' },
        ],
      },
    });
    expect(hosts(renderer, 'TextInput')).toHaveLength(0);
    expect(hosts(renderer, 'Button').map(node => node.props.accessibilityLabel)).toEqual([
      'Discard',
    ]);
    const text = visibleText(renderer);
    expect(text).toContain('2 approvals required');
    expect(text).toContain('The pipeline is failing on the latest commit.');
    expect(text).toContain('A merge is already running');
    expect(text.split('Resolve the merge conflicts on this branch before merging.')).toHaveLength(
      2
    );
    expect(text).not.toContain('The pipeline must succeed before merging.');
    await press(renderer, 'Discard');
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });

  it('shows restrictions without disconnecting an allowed form CTA', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mergeState: { ...allowed, approvalsRequired: 2 },
    });
    expect(visibleText(renderer)).toContain('2 approvals required');
    expect(input(renderer, 'Commit title')).toBeDefined();
    await submit(renderer);
    expect(state.merge.mutateAsync).toHaveBeenCalledOnce();
  });

  it('arms GitLab auto-merge from the mounted CTA without sending form values', async () => {
    const key = `${draftKey}@${providerPrRefKey(gitlab)}@org:null`;
    seedDraft('u1', key, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mount({
      prRef: gitlab,
      mode: 'enable-auto-merge',
      mergeState: { ...allowed, approvalsRequired: 2 },
      autoMergeCapability: { supported: true, reason: '' },
    });
    expect(hosts(renderer, 'TextInput')).toHaveLength(0);
    expect(visibleText(renderer)).toContain('2 approvals required');
    await press(renderer, 'Enable auto-merge');
    expect(state.autoMerge.mutateAsync).not.toHaveBeenCalled();
    expect(hosts(renderer, 'ConfirmDialog')[0]?.props.message).toBe(
      'The merge request will merge automatically once its pipeline succeeds.'
    );
    await press(renderer, 'Confirm Enable auto-merge');
    expect(state.autoMerge.mutateAsync).toHaveBeenCalledExactlyOnceWith({
      expectedHeadSha: baseProps.headSha,
    });
    expect(storedDraft('u1', key)).toBeNull();
    expect(baseProps.onDismiss).toHaveBeenCalledOnce();
  });

  it('blocks GitLab merge when the live head advances past the reviewed head', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mergeState: allowed,
      headSha: 'a'.repeat(40),
      reviewedHeadSha: 'a'.repeat(40),
    });
    await update(renderer, {
      prRef: gitlab,
      mergeState: allowed,
      headSha: 'b'.repeat(40),
      reviewedHeadSha: 'a'.repeat(40),
    });
    const text = visibleText(renderer);
    expect(text).toContain('This changed while you were working on it. Reload it and try again.');
    expect(text).toContain('aaaaaaa → bbbbbbb');
    expect(button(renderer, 'Merge').props.disabled).toBe(true);
    await act(() => {
      (button(renderer, 'Merge').props.onPress as () => void)();
    });
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });

  it('blocks supported provider auto-merge when the live head advances', async () => {
    const props = {
      prRef: gitlab,
      mode: 'enable-auto-merge' as const,
      mergeState: allowed,
      autoMergeCapability: { supported: true as const, reason: '' as const },
      headSha: 'a'.repeat(40),
      reviewedHeadSha: 'a'.repeat(40),
    };
    const renderer = await mount(props);
    await update(renderer, { ...props, headSha: 'b'.repeat(40) });
    const text = visibleText(renderer);
    expect(text).toContain('This changed while you were working on it. Reload it and try again.');
    expect(text).toContain('aaaaaaa → bbbbbbb');
    expect(button(renderer, 'Enable auto-merge').props.disabled).toBe(true);
    await act(() => {
      (button(renderer, 'Enable auto-merge').props.onPress as () => void)();
    });
    expect(state.autoMerge.mutateAsync).not.toHaveBeenCalled();
  });

  it('withholds the merge form when a provider arm carries no merge state', async () => {
    const retry = vi.fn<() => void>();
    const renderer = await mount({
      prRef: gitlab,
      mergeState: null,
      mergeStateRetry: { retry, isRetrying: false },
    });
    expect(hosts(renderer, 'TextInput')).toHaveLength(0);
    expect(hosts(renderer, 'Button').map(node => node.props.accessibilityLabel)).toEqual(['Retry']);
    const text = visibleText(renderer);
    expect(text).toContain("Couldn't determine mergeability.");
    expect(hosts(renderer, 'AccessibleStatus').map(node => node.props.message)).toContain(
      'Try refreshing the overview in a moment.'
    );
    await press(renderer, 'Retry');
    expect(retry).toHaveBeenCalledOnce();
    expect(state.merge.mutateAsync).not.toHaveBeenCalled();
  });

  it('reports the merge-state read as busy on the retry control', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mergeState: null,
      mergeStateRetry: { retry: vi.fn<() => void>(), isRetrying: true },
    });
    const retryButton = button(renderer, 'Retry');
    expect(retryButton.props.accessibilityState).toEqual({ busy: true });
    // `StateAction` disables a busy control and swaps its icon for the spinner,
    // so the press cannot queue a second read.
    expect(retryButton.props.disabled).toBe(true);
    expect(hosts(renderer, 'ActivityIndicator')).toHaveLength(1);
  });

  it('renders no retry control for an allowed provider merge state', async () => {
    const renderer = await mount({ prRef: gitlab, mergeState: allowed });
    expect(input(renderer, 'Commit title')).toBeDefined();
    expect(visibleText(renderer)).not.toContain("Couldn't determine mergeability.");
    expect(
      hosts(renderer, 'Button')
        .map(node => node.props.accessibilityLabel)
        .filter(label => label === 'Retry')
    ).toHaveLength(0);
  });

  it('withholds the auto-merge action when a provider arm carries no merge state', async () => {
    const renderer = await mount({
      prRef: gitlab,
      mode: 'enable-auto-merge',
      autoMergeCapability: { supported: true, reason: '' },
    });
    expect(hosts(renderer, 'Button').map(node => node.props.accessibilityLabel)).toEqual(['Retry']);
    expect(visibleText(renderer)).toContain("Couldn't determine mergeability.");
    expect(state.autoMerge.mutateAsync).not.toHaveBeenCalled();
  });

  it('explains unsupported Bitbucket auto-merge without a submission action', async () => {
    const reason = 'Bitbucket Cloud does not expose auto-merge in its API';
    const renderer = await mount({
      prRef: bitbucket,
      mode: 'enable-auto-merge',
      mergeState: allowed,
      autoMergeCapability: { supported: false, reason },
    });
    expect(visibleText(renderer)).toContain(reason);
    expect(hosts(renderer, 'TextInput')).toHaveLength(0);
    expect(hosts(renderer, 'Button').map(node => node.props.accessibilityLabel)).toEqual([
      'Discard',
    ]);
    expect(state.autoMerge.mutateAsync).not.toHaveBeenCalled();
  });
});
