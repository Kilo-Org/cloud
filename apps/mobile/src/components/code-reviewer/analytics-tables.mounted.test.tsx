/* eslint-disable max-lines -- cohesive mounted suite for the analytics tables' repository and leaderboard states */
import { type ComponentProps, createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import '@/i18n';
import { AnalyticsTables } from './analytics-tables';

type AnalyticsTablesProps = ComponentProps<typeof AnalyticsTables>;
type RepositoryRow = AnalyticsTablesProps['repositories'][number];
type ContributorRow = AnalyticsTablesProps['contributors']['rows'][number];

type SectionMockProps = Readonly<{ label?: string; children?: ReactNode }>;
type RowFrameMockProps = Readonly<{
  title?: string;
  titleBadge?: ReactNode;
  footer?: ReactNode;
}>;

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666666' }),
}));

vi.mock('@/components/ui/card', () => ({
  Card: (props: { children?: ReactNode }) => createElement('CardMock', null, props.children),
}));

vi.mock('@/components/ui/section', () => ({
  Section: (props: SectionMockProps) =>
    createElement('SectionMock', { label: props.label }, props.children),
}));

vi.mock('@/components/ui/row-group', () => ({
  RowGroup: (props: { children?: ReactNode }) =>
    createElement('RowGroupMock', null, props.children),
}));

vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: RowFrameMockProps) =>
    createElement(
      'RowFrameMock',
      { title: props.title },
      props.titleBadge ?? null,
      props.footer ?? null
    ),
}));

vi.mock('@/components/empty-state', () => ({
  EmptyState: (props: { title?: string }) => createElement('EmptyStateMock', props),
}));

vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('TextMock', null, props.children),
}));

vi.mock('@/components/ui/icons', () => ({
  GitPullRequest: 'GitPullRequest',
  Info: 'Info',
  Users: 'Users',
}));

let mounted: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  if (mounted) {
    act(() => {
      mounted?.unmount();
    });
    mounted = undefined;
  }
});

function renderTables(props: AnalyticsTablesProps): TestRenderer.ReactTestRenderer {
  act(() => {
    mounted = TestRenderer.create(createElement(AnalyticsTables, props));
  });
  if (!mounted) {
    throw new Error('analytics tables did not render');
  }
  return mounted;
}

function repository(
  overrides: Partial<RepositoryRow> & Pick<RepositoryRow, 'repository'>
): RepositoryRow {
  return {
    trackedPrsOrMrs: 0,
    estimatedImpactPoints: 0,
    highImpactChanges: 0,
    criticalFindings: 0,
    warningFindings: 0,
    suggestionFindings: 0,
    ...overrides,
  };
}

function contributor(
  overrides: Partial<ContributorRow> & Pick<ContributorRow, 'contributorKey' | 'displayName'>
): ContributorRow {
  return {
    limitedIdentity: false,
    limitedData: false,
    trackedPrs: 0,
    estimatedImpactPoints: 0,
    highImpactPrs: 0,
    criticalFindings: 0,
    warningFindings: 0,
    suggestionFindings: 0,
    prsWithoutCriticalFindings: 0,
    ...overrides,
  };
}

function textValues(node: TestRenderer.ReactTestInstance): string[] {
  return node
    .findAll(candidate => String(candidate.type) === 'TextMock')
    .map(candidate =>
      typeof candidate.props.children === 'string' ? candidate.props.children : ''
    );
}

function rowFrames(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'RowFrameMock');
}

function sections(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'SectionMock');
}

describe('AnalyticsTables repositories', () => {
  it('renders every repository sorted by impact points then name with all metrics', () => {
    const renderer = renderTables({
      platform: 'github',
      repositories: [
        repository({
          repository: 'beta/repo',
          trackedPrsOrMrs: 4,
          estimatedImpactPoints: 50,
          highImpactChanges: 1,
          criticalFindings: 2,
          warningFindings: 3,
          suggestionFindings: 4,
        }),
        repository({
          repository: 'alpha/repo',
          trackedPrsOrMrs: 8,
          estimatedImpactPoints: 50,
          highImpactChanges: 3,
          criticalFindings: 0,
          warningFindings: 1,
          suggestionFindings: 2,
        }),
        repository({
          repository: 'gamma/repo',
          trackedPrsOrMrs: 12,
          estimatedImpactPoints: 90,
          highImpactChanges: 5,
          criticalFindings: 6,
          warningFindings: 7,
          suggestionFindings: 8,
        }),
      ],
      contributors: { capability: 'available', rows: [] },
    });

    const rows = rowFrames(renderer);
    expect(rows.map(row => row.props.title)).toEqual(['gamma/repo', 'alpha/repo', 'beta/repo']);

    const firstRowText = textValues(rows[0] as TestRenderer.ReactTestInstance);
    expect(firstRowText).toEqual(
      expect.arrayContaining([
        'Tracked PRs',
        '12',
        'Impact points',
        '90',
        'High-impact changes',
        '5',
        'Critical',
        '6',
        'Warning',
        '7',
        'Suggestion',
        '8',
      ])
    );
    expect(firstRowText).not.toContain('Tracked MRs');
  });

  it('labels tracked changes as merge requests on GitLab', () => {
    const renderer = renderTables({
      platform: 'gitlab',
      repositories: [repository({ repository: 'acme/api', trackedPrsOrMrs: 3 })],
      contributors: { capability: 'stable_gitlab_author_attribution_unavailable', rows: [] },
    });

    const allText = textValues(renderer.root);
    expect(allText).toContain('Tracked MRs');
    expect(allText).not.toContain('Tracked PRs');
  });
});

describe('AnalyticsTables contributor leaderboard', () => {
  it('sorts complete rows before limited-data rows and shows badges and metrics', () => {
    const renderer = renderTables({
      platform: 'github',
      repositories: [repository({ repository: 'acme/api', estimatedImpactPoints: 10 })],
      contributors: {
        capability: 'available',
        rows: [
          contributor({
            contributorKey: 'z-key',
            displayName: 'Zed',
            estimatedImpactPoints: 10,
            trackedPrs: 2,
            prsWithoutCriticalFindings: 2,
          }),
          contributor({
            contributorKey: 'a-key-limited',
            displayName: 'Bob',
            limitedData: true,
            limitedIdentity: true,
            estimatedImpactPoints: 99,
            trackedPrs: 9,
            highImpactPrs: 4,
            criticalFindings: 1,
            warningFindings: 2,
            suggestionFindings: 3,
            prsWithoutCriticalFindings: 8,
          }),
          contributor({
            contributorKey: 'a-key',
            displayName: 'Alice',
            limitedIdentity: true,
            estimatedImpactPoints: 30,
            trackedPrs: 5,
            highImpactPrs: 2,
            criticalFindings: 0,
            warningFindings: 1,
            suggestionFindings: 4,
            prsWithoutCriticalFindings: 5,
          }),
          contributor({
            contributorKey: 'b-key-limited',
            displayName: 'Cara',
            limitedData: true,
            estimatedImpactPoints: 99,
            trackedPrs: 7,
            prsWithoutCriticalFindings: 6,
          }),
        ],
      },
    });

    const rows = rowFrames(renderer);
    expect(rows.map(row => row.props.title)).toEqual(['acme/api', 'Alice', 'Zed', 'Bob', 'Cara']);
    expect(sections(renderer).map(section => section.props.label)).toEqual([
      'Repositories',
      'PR author leaderboard',
    ]);

    const allText = textValues(renderer.root);
    expect(allText).toContain(
      'Impact and findings are model-generated review signals. They are not an individual performance score.'
    );

    const alice = rows.find(row => row.props.title === 'Alice');
    const zed = rows.find(row => row.props.title === 'Zed');
    const bob = rows.find(row => row.props.title === 'Bob');
    const cara = rows.find(row => row.props.title === 'Cara');
    if (!alice || !zed || !bob || !cara) {
      throw new Error('contributor rows did not render');
    }

    const aliceText = textValues(alice);
    expect(aliceText).toContain('Limited identity');
    expect(aliceText).not.toContain('Limited data');
    expect(textValues(zed)).not.toContain('Limited data');
    expect(textValues(zed)).not.toContain('Limited identity');

    const bobText = textValues(bob);
    expect(bobText).toContain('Limited data');
    expect(bobText).toContain('Limited identity');
    expect(bobText).toEqual(
      expect.arrayContaining([
        'PRs without critical findings',
        '8',
        'Tracked PRs',
        '9',
        'Impact points',
        '99',
        'High-impact PRs',
        '4',
        'Critical',
        '1',
        'Warning',
        '2',
        'Suggestion',
        '3',
      ])
    );

    const caraText = textValues(cara);
    expect(caraText).toContain('Limited data');
    expect(caraText).not.toContain('Limited identity');
  });

  it('keeps repository rows and renders an empty state inside the leaderboard section', () => {
    const renderer = renderTables({
      platform: 'github',
      repositories: [
        repository({ repository: 'beta/repo', estimatedImpactPoints: 20 }),
        repository({ repository: 'alpha/repo', estimatedImpactPoints: 40 }),
      ],
      contributors: { capability: 'available', rows: [] },
    });

    expect(rowFrames(renderer).map(row => row.props.title)).toEqual(['alpha/repo', 'beta/repo']);

    const leaderboard = sections(renderer).find(
      section => section.props.label === 'PR author leaderboard'
    );
    if (!leaderboard) {
      throw new Error('leaderboard section did not render');
    }
    const empty = leaderboard.findAll(node => String(node.type) === 'EmptyStateMock');
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe('No contributor analytics for this selection.');
  });

  it.each([
    {
      label: 'GitLab',
      platform: 'gitlab' as const,
      capability: 'available' as const,
    },
    {
      label: 'an unavailable GitHub capability',
      platform: 'github' as const,
      capability: 'stable_gitlab_author_attribution_unavailable' as const,
    },
  ])('hides the leaderboard and explains attribution for $label', ({ platform, capability }) => {
    const renderer = renderTables({
      platform,
      repositories: [repository({ repository: 'acme/api', estimatedImpactPoints: 15 })],
      contributors: {
        capability,
        rows: [
          contributor({
            contributorKey: 'author:acme:alice',
            displayName: 'Alice Nguyen',
            trackedPrs: 4,
          }),
        ],
      },
    });

    expect(sections(renderer).map(section => section.props.label)).toEqual(['Repositories']);
    expect(rowFrames(renderer).map(row => row.props.title)).toEqual(['acme/api']);
    expect(textValues(renderer.root)).toContain(
      'Stable merge request author attribution is not available yet.'
    );
    expect(textValues(renderer.root)).not.toContain('Alice Nguyen');
    expect(renderer.root.findAll(node => String(node.type) === 'EmptyStateMock')).toHaveLength(0);
  });
});
