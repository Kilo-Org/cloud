// The provider merge section (s6): the overview's merge affordance on a
// GitLab MR / Bitbucket PR. The merge CTA always pushes the ref's own sheet
// route (the sheet renders the s2/s3 restrictions); the auto-merge row
// follows the capability list — GitLab gets the enable CTA, Bitbucket gets
// the explicit capability banner instead of a dead button or a silent
// absence. A terminal PR renders the terminal chip and no CTAs.

import * as React from 'react';
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';

import { PrMergeSectionProvider } from './pr-merge-section-provider';
import { type ProviderPrRef } from '@/lib/pr-review/provider-pr-ref';

const routerPush = vi.fn();

vi.mock('expo-router', () => ({
  useRouter: () => ({ push: routerPush }),
}));

vi.mock('react-native', () => ({
  View: 'View',
  ActivityIndicator: 'ActivityIndicator',
}));

vi.mock('@/components/ui/icons', () => ({
  AlertTriangle: 'AlertTriangle',
  GitBranch: 'GitBranch',
  GitMerge: 'GitMerge',
  GitPullRequest: 'GitPullRequest',
  RefreshCw: 'RefreshCw',
  ShieldAlert: 'ShieldAlert',
  XCircle: 'XCircle',
}));

vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
// The section parts render the UI spinner; the real one reaches the motion
// policy (expo-battery), which stays unmocked in this pure harness.
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primaryForeground: '#FFFFFF',
    foreground: '#000000',
    mutedForeground: '#6F6A61',
    destructive: '#DC2626',
  }),
}));

const GITLAB_REF: ProviderPrRef = {
  platform: 'gitlab',
  projectPath: 'group/sub/repo',
  mrIid: 12,
};
const BITBUCKET_REF: ProviderPrRef = {
  platform: 'bitbucket',
  workspace: 'acme',
  repoSlug: 'api',
  prId: 42,
};

const HEAD_SHA = 'abc123def456';

async function mount(
  prRef: ProviderPrRef,
  state: 'open' | 'closed' | 'merged',
  headSha = HEAD_SHA
): Promise<TestRenderer.ReactTestRenderer> {
  let renderer: TestRenderer.ReactTestRenderer | null = null;
  await act(async () => {
    await Promise.resolve();
    renderer = TestRenderer.create(
      createElement(PrMergeSectionProvider, { prRef, headSha, state })
    );
  });
  // eslint-disable-next-line typescript-eslint/no-unnecessary-condition -- the closure assignment cannot cross into TS's narrow
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function findButtons(renderer: TestRenderer.ReactTestRenderer, label: string): number {
  return renderer.root.findAll(
    node =>
      String(node.type) === 'Button' &&
      (node.props as Record<string, unknown>).accessibilityLabel === label
  ).length;
}

function findButton(renderer: TestRenderer.ReactTestRenderer, label: string) {
  const button = renderer.root.find(
    node =>
      String(node.type) === 'Button' &&
      (node.props as Record<string, unknown>).accessibilityLabel === label
  );
  return (button.props as { onPress?: () => void }).onPress;
}

describe('PrMergeSectionProvider (s6)', () => {
  beforeEach(() => {
    routerPush.mockClear();
  });

  it('offers merge and enable-auto-merge on a GitLab merge request (capability supported)', async () => {
    const renderer = await mount(GITLAB_REF, 'open');
    expect(findButtons(renderer, 'Merge')).toBe(1);
    expect(findButtons(renderer, 'Enable auto-merge')).toBe(1);
    renderer.unmount();
  });

  it('offers merge with the explicit capability banner on Bitbucket (auto-merge unsupported)', async () => {
    const renderer = await mount(BITBUCKET_REF, 'open');
    expect(findButtons(renderer, 'Merge pull request')).toBe(1);
    expect(findButtons(renderer, 'Enable auto-merge')).toBe(0);
    const banner = renderer.root.find(
      node =>
        typeof node.type === 'function' &&
        (node.type as { name?: string }).name === 'PrReviewCapabilityBanner'
    );
    expect(
      (banner.props as { capability: { supported: boolean; reason: string } }).capability
    ).toEqual({
      supported: false,
      reason: 'Bitbucket Cloud does not expose auto-merge in its API',
    });
    renderer.unmount();
  });

  it('pushes the merge sheet inside the GitLab ref route on press', async () => {
    const renderer = await mount(GITLAB_REF, 'open');
    act(() => {
      findButton(renderer, 'Merge')?.();
    });
    expect(routerPush).toHaveBeenCalledWith(
      `/(app)/pr-review/gitlab/group/sub/repo/12/merge?mode=merge&expectedHeadSha=${HEAD_SHA}`
    );
    renderer.unmount();
  });

  it('pushes the auto-merge arm inside the ref route on the enable CTA', async () => {
    const renderer = await mount(GITLAB_REF, 'open');
    act(() => {
      findButton(renderer, 'Enable auto-merge')?.();
    });
    expect(routerPush).toHaveBeenCalledWith(
      `/(app)/pr-review/gitlab/group/sub/repo/12/merge?mode=enable-auto-merge&expectedHeadSha=${HEAD_SHA}`
    );
    renderer.unmount();
  });

  it.each(['', '   ', 'head-1'])(
    'offers no merge CTAs when the overview head SHA is invalid (%j)',
    async headSha => {
      const renderer = await mount(GITLAB_REF, 'open', headSha);
      expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
      renderer.unmount();
    }
  );

  it('renders only the closed sentence with provider wording on a closed GitLab merge request', async () => {
    const renderer = await mount(GITLAB_REF, 'closed');
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'Text' && node.props.children === 'This merge request is closed'
      )
    ).toHaveLength(1);
    renderer.unmount();
  });

  it('renders nothing for a merged GitLab merge request', async () => {
    const renderer = await mount(GITLAB_REF, 'merged');
    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'Text')).toHaveLength(0);
    renderer.unmount();
  });
});
