import './pr-merge-sheet.test-mocks';
import { createRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ProviderPrMergeState } from '@kilocode/app-shared/provider-review';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import {
  type ProviderPrRef,
  providerPrRefKey,
  type ProviderPrScope,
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
  press,
  seedDraft,
  type SheetProps,
  state,
  storedDraft,
  submit,
  visibleText,
} from './pr-merge-sheet.test-support';

const gitlab = { platform: 'gitlab' as const, projectPath: 'octocat/hello', mrIid: 1 };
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
const gitlabWebUrl = 'https://gitlab.example.com/octocat/hello/-/merge_requests/1';
const mountedScoped = new Set<ReactTestRenderer>();

afterEach(async () => {
  await act(() => {
    for (const renderer of mountedScoped) {
      renderer.unmount();
    }
  });
  mountedScoped.clear();
});

async function mountScoped(props: Partial<SheetProps> = {}, scope?: ProviderPrScope | null) {
  const effectiveScope =
    scope === undefined ? { ref: props.prRef ?? gitlab, organizationId: null } : scope;
  const instance = createRef<ReactTestRenderer>();
  act(() => {
    const sheet = <PrMergeSheet {...baseProps} {...props} />;
    instance.current = TestRenderer.create(
      effectiveScope ? (
        <ProviderPrScopeProvider value={effectiveScope}>{sheet}</ProviderPrScopeProvider>
      ) : (
        sheet
      )
    );
  });
  const renderer = instance.current;
  if (!renderer) {
    throw new Error('Scoped merge sheet did not mount');
  }
  mountedScoped.add(renderer);
  await act(async () => {
    await Promise.resolve();
  });
  return renderer;
}

async function unmountScoped(renderer: ReactTestRenderer) {
  await act(() => {
    renderer.unmount();
  });
  mountedScoped.delete(renderer);
}

function gitlabDraftKey(origin: string, organizationId: string | null) {
  return `${draftKey}@${providerPrRefKey({ ...gitlab, instanceHint: origin })}@${JSON.stringify(['org', organizationId])}`;
}

function bitbucketDraftKey(organizationId: string | null) {
  return `${draftKey}@${providerPrRefKey(bitbucket)}@${JSON.stringify(['org', organizationId])}`;
}

function flushBackground() {
  for (const listener of state.backgroundListeners) {
    listener('background');
  }
}

describe('PrMergeSheet provider behavior', () => {
  it('submits the edited GitLab title and message with the head fence and squash choice', async () => {
    const key = gitlabDraftKey('gitlab.example.com', null);
    seedDraft('u1', key, { title: 'GitLab saved title', message: 'GitLab saved message' });
    seedDraft('u1', draftKey, { title: 'GitHub saved title', message: 'GitHub saved message' });
    const renderer = await mountScoped({
      prRef: gitlab,
      serverWebUrl: gitlabWebUrl,
      mergeState: allowed,
    });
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

  it('offers only Bitbucket merge and sends a message without an invisible title', async () => {
    const renderer = await mountScoped({ prRef: bitbucket, mergeState: allowed });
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
    const renderer = await mountScoped({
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
    const renderer = await mountScoped({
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
    const renderer = await mountScoped({
      prRef: gitlab,
      mergeState: { ...allowed, approvalsRequired: 2 },
    });
    expect(visibleText(renderer)).toContain('2 approvals required');
    expect(input(renderer, 'Commit title')).toBeDefined();
    await submit(renderer);
    expect(state.merge.mutateAsync).toHaveBeenCalledOnce();
  });

  it('arms GitLab auto-merge from the mounted CTA without sending form values', async () => {
    const key = gitlabDraftKey('gitlab.example.com', null);
    seedDraft('u1', key, { title: 'Saved title', message: 'Saved message' });
    const renderer = await mountScoped({
      prRef: gitlab,
      serverWebUrl: gitlabWebUrl,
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

  it('withholds the merge form when a provider arm carries no merge state', async () => {
    const retry = vi.fn<() => void>();
    const renderer = await mountScoped({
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
    const renderer = await mountScoped({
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
    const renderer = await mountScoped({ prRef: gitlab, mergeState: allowed });
    expect(input(renderer, 'Commit title')).toBeDefined();
    expect(visibleText(renderer)).not.toContain("Couldn't determine mergeability.");
    expect(
      hosts(renderer, 'Button')
        .map(node => node.props.accessibilityLabel)
        .filter(label => label === 'Retry')
    ).toHaveLength(0);
  });

  it('withholds the auto-merge action when a provider arm carries no merge state', async () => {
    const renderer = await mountScoped({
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
    const renderer = await mountScoped({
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

  it('isolates GitLab merge drafts across organizations', async () => {
    const orgOneKey = gitlabDraftKey('gitlab.example.com', 'org-1');
    const orgTwoKey = gitlabDraftKey('gitlab.example.com', 'org-2');
    const first = await mountScoped(
      { prRef: gitlab, serverWebUrl: gitlabWebUrl, mergeState: allowed },
      { ref: gitlab, organizationId: 'org-1' }
    );
    await edit(first, 'Commit title', 'Org one title');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(first);
    expect(storedDraft('u1', orgOneKey)).toEqual({ title: 'Org one title' });
    expect(storedDraft('u1', orgTwoKey)).toBeNull();

    const second = await mountScoped(
      { prRef: gitlab, serverWebUrl: gitlabWebUrl, mergeState: allowed },
      { ref: gitlab, organizationId: 'org-2' }
    );
    expect(input(second, 'Commit title').props.defaultValue).not.toBe('Org one title');
  });

  it('isolates unhinted GitLab drafts by the server-resolved instance origin', async () => {
    const instanceA = 'https://gitlab.example.com/octocat/hello/-/merge_requests/1';
    const instanceB = 'https://gitlab.other.example/octocat/hello/-/merge_requests/1';
    const aKey = gitlabDraftKey('gitlab.example.com', null);
    const bKey = gitlabDraftKey('gitlab.other.example', null);
    const first = await mountScoped({
      prRef: gitlab,
      serverWebUrl: instanceA,
      mergeState: allowed,
    });
    await edit(first, 'Commit title', 'Instance A title');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(first);
    expect(storedDraft('u1', aKey)).toEqual({ title: 'Instance A title' });

    const second = await mountScoped({
      prRef: gitlab,
      serverWebUrl: instanceB,
      mergeState: allowed,
    });
    expect(input(second, 'Commit title').props.defaultValue).not.toBe('Instance A title');
    await edit(second, 'Commit title', 'Instance B title');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(second);
    expect(storedDraft('u1', bKey)).toEqual({ title: 'Instance B title' });
    expect(storedDraft('u1', aKey)).toEqual({ title: 'Instance A title' });
  });

  it('prefers the server-resolved origin over an instance hint', async () => {
    const hinted: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'octocat/hello',
      mrIid: 1,
      instanceHint: 'https://old.example.com',
    };
    seedDraft('u1', gitlabDraftKey('gitlab.example.com', null), { title: 'Server origin title' });
    const renderer = await mountScoped({
      prRef: hinted,
      serverWebUrl: gitlabWebUrl,
      mergeState: allowed,
    });
    expect(input(renderer, 'Commit title').props.defaultValue).toBe('Server origin title');
  });

  it('does not restore pre-scope provider merge drafts', async () => {
    const hinted: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'octocat/hello',
      mrIid: 1,
      instanceHint: 'https://gitlab.example.com',
    };
    seedDraft('u1', `${draftKey}@${providerPrRefKey(hinted)}`, {
      title: 'Pre-scope title',
      message: 'Pre-scope message',
    });
    const renderer = await mountScoped({
      prRef: hinted,
      serverWebUrl: gitlabWebUrl,
      mergeState: allowed,
    });
    expect(input(renderer, 'Commit title').props.defaultValue).not.toBe('Pre-scope title');
  });

  it('fails closed when a provider merge sheet has no live scope', async () => {
    const hinted: ProviderPrRef = {
      platform: 'gitlab',
      projectPath: 'octocat/hello',
      mrIid: 1,
      instanceHint: 'gitlab.example.com',
    };
    const legacyKey = `${draftKey}@${providerPrRefKey(hinted)}`;
    seedDraft('u1', legacyKey, { title: 'Legacy draft' });
    const renderer = await mountScoped(
      { prRef: hinted, serverWebUrl: gitlabWebUrl, mergeState: allowed },
      null
    );
    expect(input(renderer, 'Commit title').props.defaultValue).not.toBe('Legacy draft');
    await edit(renderer, 'Commit title', 'In-memory title');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(renderer);
    expect(storedDraft('u1', legacyKey)).toEqual({ title: 'Legacy draft' });
  });

  it('fails closed when a GitLab merge sheet has no resolvable instance origin', async () => {
    const legacyKey = `${draftKey}@${providerPrRefKey(gitlab)}`;
    seedDraft('u1', legacyKey, { title: 'Unattributed draft' });
    const renderer = await mountScoped({ prRef: gitlab, serverWebUrl: null, mergeState: allowed });
    expect(input(renderer, 'Commit title').props.defaultValue).not.toBe('Unattributed draft');
    await edit(renderer, 'Commit title', 'Typed title');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(renderer);
    expect(storedDraft('u1', legacyKey)).toEqual({ title: 'Unattributed draft' });
  });

  it('isolates Bitbucket merge drafts across organizations', async () => {
    const orgOneKey = bitbucketDraftKey('org-1');
    const first = await mountScoped(
      { prRef: bitbucket, mergeState: allowed },
      { ref: bitbucket, organizationId: 'org-1' }
    );
    await edit(first, 'Commit message', 'Org one message');
    await act(() => {
      flushBackground();
    });
    await unmountScoped(first);
    expect(storedDraft('u1', orgOneKey)).toEqual({ message: 'Org one message' });

    const second = await mountScoped(
      { prRef: bitbucket, mergeState: allowed },
      { ref: bitbucket, organizationId: 'org-2' }
    );
    expect(input(second, 'Commit message').props.defaultValue).not.toBe('Org one message');
  });
});
