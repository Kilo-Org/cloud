import {
  DEFAULT_SECURITY_FINDING_FILTERS,
  type SecurityFindingFilters,
} from '@kilocode/app-shared/security-agent';
import { createElement, Fragment, type ReactNode, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders, type RenderWithProvidersResult } from '@/test/render-with-providers';
import type * as RowGroupModule from '@/components/ui/row-group';

import { FindingFilterModal } from './finding-filter-modal';

type RepositoryOption = { fullName: string };
type FilterOption = { value: string | null; label: string };

const testDoubles = vi.hoisted(() => {
  const rowRenders = new Map<string, number>();
  const flashRenders: { props: Record<string, unknown> }[] = [];

  const ChoiceRow = (props: { accessibleName?: string; children?: ReactNode }) => {
    const name = props.accessibleName;
    if (name !== undefined) {
      rowRenders.set(name, (rowRenders.get(name) ?? 0) + 1);
    }
    const { children, ...rest } = props;
    return createElement('ChoiceRow', rest, children);
  };

  const FlashList = (props: {
    data: readonly FilterOption[];
    renderItem?: (info: { item: FilterOption; index: number }) => ReactNode;
    keyExtractor?: (item: FilterOption, index: number) => string;
    [key: string]: unknown;
  }) => {
    flashRenders.push({ props });
    const rows = props.data.map((item, index) =>
      createElement(
        Fragment,
        { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
        props.renderItem ? props.renderItem({ item, index }) : null
      )
    );
    return createElement('FlashList', props, ...rows);
  };

  return { rowRenders, flashRenders, ChoiceRow, FlashList };
});

vi.mock('@shopify/flash-list', () => ({ FlashList: testDoubles.FlashList }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: testDoubles.ChoiceRow }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/row-group', async importOriginal => {
  const actual = await importOriginal<typeof RowGroupModule>();
  return { ...actual, RowGroup: 'RowGroup', RowGroupItem: 'RowGroupItem' };
});
vi.mock('@/components/ui/radio-group', () => ({ RadioGroup: 'RadioGroup' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

let mounted: RenderWithProvidersResult | null = null;

async function mount(repositories: { fullName: string }[]) {
  const result = await renderWithProviders(
    <FindingFilterModal
      filters={DEFAULT_SECURITY_FINDING_FILTERS}
      repositories={repositories}
      onChange={() => undefined}
    />
  );
  mounted = result;
  return result.renderer;
}

async function mountInteractive(
  repositories: RepositoryOption[],
  initialFilters: SecurityFindingFilters = DEFAULT_SECURITY_FINDING_FILTERS
) {
  let currentFilters = initialFilters;
  function Harness() {
    const [filters, setFilters] = useState(initialFilters);
    return (
      <FindingFilterModal
        filters={filters}
        repositories={repositories}
        onChange={next => {
          currentFilters = next;
          setFilters(next);
        }}
      />
    );
  }
  const result = await renderWithProviders(<Harness />);
  mounted = result;
  return { renderer: result.renderer, filters: () => currentFilters };
}

type TestRenderer = RenderWithProvidersResult['renderer'];

function choiceRows(renderer: TestRenderer, label: string) {
  return renderer.root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'ChoiceRow' &&
      n.props.accessibleName === label
  );
}

function choiceRowsInSection(renderer: TestRenderer, sectionLabel: string, label: string) {
  const section = renderer.root.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'RadioGroup' &&
      n.props.label === sectionLabel
  )[0];
  if (!section) {
    throw new Error(`No section labelled "${sectionLabel}"`);
  }
  return section.findAll(
    n =>
      typeof n.type === 'string' &&
      (n.type as string) === 'ChoiceRow' &&
      n.props.accessibleName === label
  );
}

function nearestRowGroup(node: ReactTestInstance | undefined): ReactTestInstance | undefined {
  let current = node?.parent;
  while (
    current &&
    !(typeof current.type === 'string' && (current.type as string) === 'RowGroup')
  ) {
    current = current.parent;
  }
  return current ?? undefined;
}

async function pressChoice(renderer: TestRenderer, label: string) {
  const [row] = choiceRows(renderer, label);
  if (!row) {
    throw new Error(`No choice row labelled "${label}"`);
  }
  await act(async () => {
    (row.props.onPress as () => void)();
    await Promise.resolve();
  });
}

/** Every string the sheet renders, in render order. */
function renderedStrings(renderer: RenderWithProvidersResult['renderer']): string[] {
  return renderer.root
    .findAll(
      n =>
        typeof n.type === 'string' &&
        ((n.type as string) === 'Text' || (n.type as string) === 'ChoiceRow')
    )
    .map(n => ((n.type as string) === 'ChoiceRow' ? n.props.label : n.props.children))
    .filter((child): child is string => typeof child === 'string');
}

beforeEach(() => {
  vi.clearAllMocks();
  testDoubles.rowRenders.clear();
  testDoubles.flashRenders.length = 0;
});

afterEach(() => {
  mounted?.unmount();
  mounted = null;
});

describe('FindingFilterModal section labels', () => {
  function sectionTitle(
    renderer: RenderWithProvidersResult['renderer'],
    text: string
  ): { props: Record<string, unknown> } | undefined {
    return renderer.root.findAll(
      n => typeof n.type === 'string' && (n.type as string) === 'Text' && n.props.children === text
    )[0];
  }

  it('keeps the eyebrow treatment on a Latin section label', async () => {
    const renderer = await mount([]);

    expect(sectionTitle(renderer, i18n.t('common.repository'))?.props.variant).toBe('eyebrow');
  });

  it('renders an RTL-script section label as the section eyebrow', async () => {
    await i18n.changeLanguage('ar');
    try {
      const renderer = await mount([]);
      const title = i18n.t('common.repository');

      expect(title).not.toBe('Repository');
      expect(sectionTitle(renderer, title)?.props.variant).toBe('eyebrow');
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});

describe('FindingFilterModal status labels', () => {
  it('uses the canonical dismissed label for the ignored status option', async () => {
    const { renderer, filters } = await mountInteractive([]);
    const dismissed = i18n.t('common.dismissed');

    const statusSection = i18n.t('common.status');

    expect(dismissed).not.toBe(i18n.t('securityAgent.filter.statusIgnored'));
    expect(choiceRowsInSection(renderer, statusSection, dismissed)).toHaveLength(1);
    expect(
      choiceRowsInSection(renderer, statusSection, i18n.t('securityAgent.filter.statusIgnored'))
    ).toHaveLength(0);
    expect(renderedStrings(renderer)).not.toContain(i18n.t('securityAgent.filter.statusIgnored'));

    const [row] = choiceRowsInSection(renderer, statusSection, dismissed);
    if (!row) {
      throw new Error(`No dismissed status row labelled "${dismissed}"`);
    }
    await act(async () => {
      (row.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(filters().status).toBe('ignored');
  });
});

describe('FindingFilterModal repository section', () => {
  it('explains a repository section with nothing to choose from', async () => {
    const renderer = await mount([]);
    const strings = renderedStrings(renderer);
    const titleIndex = strings.indexOf(i18n.t('common.repository'));
    const noteIndex = strings.indexOf(i18n.t('securityAgent.filter.noRepositories'));
    const allRepositoriesIndex = strings.indexOf(i18n.t('common.allRepositories'));

    expect(titleIndex).toBeGreaterThanOrEqual(0);
    // The note sits under the section heading and before the options: it
    // explains the single "All repositories" row rather than replacing it.
    expect(noteIndex).toBeGreaterThan(titleIndex);
    expect(noteIndex).toBeLessThan(allRepositoriesIndex);
  });

  it('leaves the section unannotated when there are repositories to choose from', async () => {
    const renderer = await mount([{ fullName: 'acme/one' }, { fullName: 'acme/two' }]);
    const strings = renderedStrings(renderer);

    expect(strings).not.toContain(i18n.t('securityAgent.filter.noRepositories'));
    expect(strings.indexOf('acme/one')).toBeGreaterThan(
      strings.indexOf(i18n.t('common.repository'))
    );
    expect(strings.indexOf('acme/two')).toBeGreaterThan(strings.indexOf('acme/one'));
  });

  it('keeps compact repository lists in a natural-height group', async () => {
    const renderer = await mount([{ fullName: 'acme/one' }, { fullName: 'acme/two' }]);

    expect(testDoubles.flashRenders).toHaveLength(0);
    const [allRepositories] = choiceRows(renderer, i18n.t('common.allRepositories'));
    const [one] = choiceRows(renderer, 'acme/one');
    const [two] = choiceRows(renderer, 'acme/two');

    const repositoryGroup = nearestRowGroup(one);
    expect(repositoryGroup?.type).toBe('RowGroup');
    expect(nearestRowGroup(allRepositories)).toBe(repositoryGroup);
    expect(nearestRowGroup(two)).toBe(repositoryGroup);
    expect(
      repositoryGroup
        ?.findAll(n => typeof n.type === 'string' && (n.type as string) === 'ChoiceRow')
        .map(n => n.props.accessibleName)
    ).toEqual([i18n.t('common.allRepositories'), 'acme/one', 'acme/two']);
  });

  it('windows large repository lists with a bounded FlashList viewport', async () => {
    const repositories = Array.from({ length: 20 }, (_, index) => ({
      fullName: index === 0 ? 'null' : `acme/repo-${index}`,
    }));
    const { renderer } = await mountInteractive(repositories);

    expect(testDoubles.flashRenders).toHaveLength(1);
    expect(renderer.root.findAllByType('FlashList')).toHaveLength(1);
    const props = testDoubles.flashRenders[0]?.props;
    if (!props) {
      throw new Error('Expected a FlashList render');
    }
    expect(props.nestedScrollEnabled).toBe(true);
    expect(props.style).toMatchObject({ flex: 0 });
    expect(props.style).toHaveProperty('height');
    const height = (props.style as { height: number }).height;
    // Eight rows at the RowFrame 48pt minimum fit without clipping, while
    // the 21-option content cannot be rendered at full height.
    expect(height).toBeGreaterThanOrEqual(8 * 48);
    expect(height).toBeLessThan(21 * 48);
    expect(props.extraData).toBeNull();
    expect(renderer.root.findAllByType('RowGroupItem')).toHaveLength(21);

    const keyExtractor = props.keyExtractor as (item: FilterOption, index: number) => string;
    expect(keyExtractor({ value: null, label: 'All repositories' }, 0)).not.toBe(
      keyExtractor({ value: 'null', label: 'null' }, 1)
    );

    const renderItem = props.renderItem as (info: {
      item: FilterOption | undefined;
      index: number;
    }) => ReactNode;
    expect(renderItem({ item: undefined, index: 21 })).toBeNull();

    await pressChoice(renderer, 'acme/repo-1');
    expect(testDoubles.flashRenders.at(-1)?.props.extraData).toBe('acme/repo-1');
  });
});

describe('FindingFilterModal update stability', () => {
  const repositories = [{ fullName: 'acme/one' }, { fullName: 'acme/two' }];

  it('keeps selection callbacks current across sequential updates and reset', async () => {
    const { renderer, filters } = await mountInteractive(repositories);

    await pressChoice(renderer, i18n.t('securityAgent.filter.severityHigh'));
    expect(filters().severity).toBe('high');

    await pressChoice(renderer, 'acme/two');
    expect(filters()).toMatchObject({ severity: 'high', repoFullName: 'acme/two' });

    await pressChoice(renderer, i18n.t('securityAgent.filter.overdueOnly'));
    expect(filters()).toMatchObject({
      severity: 'high',
      repoFullName: 'acme/two',
      overdue: true,
    });

    const [resetRow] = renderer.root.findAllByType('ConfigureRow');
    if (!resetRow) {
      throw new Error('Expected a reset row');
    }
    await act(async () => {
      (resetRow.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(filters()).toEqual(DEFAULT_SECURITY_FINDING_FILTERS);
  });

  it('does not re-render repository rows for non-repository filter changes', async () => {
    const { renderer } = await mountInteractive(repositories);
    testDoubles.rowRenders.clear();

    await pressChoice(renderer, i18n.t('securityAgent.filter.severityHigh'));

    expect(testDoubles.rowRenders.get('acme/one') ?? 0).toBe(0);
    expect(testDoubles.rowRenders.get('acme/two') ?? 0).toBe(0);
    expect(testDoubles.rowRenders.get(i18n.t('common.allRepositories')) ?? 0).toBe(0);
  });

  it('re-renders only the rows whose selected state changed on repository selection', async () => {
    const { renderer } = await mountInteractive(repositories);
    testDoubles.rowRenders.clear();

    await pressChoice(renderer, 'acme/two');

    expect(testDoubles.rowRenders.get('acme/one') ?? 0).toBe(0);
    expect(testDoubles.rowRenders.get('acme/two') ?? 0).toBe(1);
    expect(testDoubles.rowRenders.get(i18n.t('common.allRepositories')) ?? 0).toBe(1);
  });
});
