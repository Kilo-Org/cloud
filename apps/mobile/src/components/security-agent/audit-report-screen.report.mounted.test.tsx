// Audit-report screen body contract: a transient failure keeps the cached
// report with an inline retry; a denial never keeps it; and the screen picks
// the personal or org tRPC procedure from its scope (mirroring
// use-security-agent.ts).

import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  findByType,
  makeReport,
  orgQueryOptions,
  personalQueryOptions,
  renderScreen,
  resetQueryMocks,
  setQueryState,
  unmountScreens,
  useQueryEnabledFlags,
} from './audit-report-screen.test-helpers';

afterEach(unmountScreens);

describe('AuditReportScreen cached report', () => {
  beforeEach(resetQueryMocks);

  it('retains a cached report with an inline retry after a transient failure', () => {
    setQueryState({
      isError: true,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      data: { status: 'ok', report: makeReport() },
    });
    const tree = renderScreen('personal');
    expect(findByType(tree.root, 'CollapsibleSection')).toHaveLength(1);
    expect(findByType(tree.root, 'QueryError')[0]?.props.placement).toBe('top');
    expect(findByType(tree.root, 'FlashList')).toHaveLength(1);
    expect(findByType(tree.root, 'TabScreenScrollView')).toHaveLength(0);
  });

  it('shows a full-body failure when the cached report has no activity', () => {
    setQueryState({
      isError: true,
      data: { status: 'ok', report: makeReport({ findings: [] }) },
    });
    const tree = renderScreen('personal');
    expect(findByType(tree.root, 'QueryError')).toHaveLength(1);
    expect(findByType(tree.root, 'QueryError')[0]?.props.placement).not.toBe('top');
    expect(findByType(tree.root, 'TabScreenScrollView')).toHaveLength(0);
    expect(findByType(tree.root, 'EmptyState')).toHaveLength(0);
  });

  it.each(['FORBIDDEN', 'UNAUTHORIZED'])('does not retain a report after %s', code => {
    setQueryState({
      isError: true,
      error: { data: { code } },
      data: { status: 'ok', report: makeReport() },
    });
    const tree = renderScreen('org-123');
    expect(findByType(tree.root, 'CollapsibleSection')).toHaveLength(0);
    expect(findByType(tree.root, 'EmptyState')).toHaveLength(1);
  });

  it('virtualizes findings through FlashList and keeps expansion state per findingId', () => {
    const template = makeReport().findings[0] as Record<string, unknown>;
    const findings = Array.from({ length: 40 }, (_, index) => ({
      ...template,
      findingId: `f${index}`,
      title: `Finding ${index}`,
    }));
    setQueryState({ data: { status: 'ok', report: makeReport({ findings }) } });
    const root = renderScreen('personal');

    const list = findByType(root.root, 'FlashList')[0];
    expect(list).toBeDefined();
    expect(list?.props.data).toHaveLength(40);
    expect(findByType(root.root, 'TabScreenScrollView')).toHaveLength(0);
    const headerView = findByType(root.root, 'View').find(
      node => typeof node.props.className === 'string' && node.props.className.includes('gap-6')
    );
    expect(String(headerView?.props.className ?? '').split(' ')).toContain('pb-6');

    const sectionsBefore = findByType(root.root, 'CollapsibleSection');
    expect(sectionsBefore).toHaveLength(40);
    expect(sectionsBefore[0]?.props.expanded).toBe(false);
    expect(sectionsBefore[0]?.props.animateLayout).toBe(false);
    const extraBefore = list?.props.extraData;

    const firstToggle = sectionsBefore[0]?.props.onToggle as (() => void) | undefined;
    act(() => {
      firstToggle?.();
    });

    const sectionsAfterToggle = findByType(root.root, 'CollapsibleSection');
    expect(findByType(root.root, 'FlashList')[0]?.props.extraData).not.toBe(extraBefore);
    expect(sectionsAfterToggle[0]?.props.expanded).toBe(true);
    expect(sectionsAfterToggle[1]?.props.expanded).toBe(false);

    const collapseFirst = sectionsAfterToggle[0]?.props.onToggle as (() => void) | undefined;
    const expandSecond = sectionsAfterToggle[1]?.props.onToggle as (() => void) | undefined;
    act(() => {
      collapseFirst?.();
    });
    act(() => {
      expandSecond?.();
    });

    const sectionsFinal = findByType(root.root, 'CollapsibleSection');
    expect(sectionsFinal[0]?.props.expanded).toBe(false);
    expect(sectionsFinal[1]?.props.expanded).toBe(true);
  });

  it('renders one section per finding group for a non-empty report', () => {
    setQueryState({ data: { status: 'ok', report: makeReport() } });
    const root = renderScreen('personal');

    expect(findByType(root.root, 'CollapsibleSection')).toHaveLength(1);
    expect(findByType(root.root, 'EmptyState')).toHaveLength(0);
    expect(findByType(root.root, 'QueryError')).toHaveLength(0);
    // A report with findings names its owner in its own first line.
    expect(findByType(root.root, 'ScreenHeader')[0]?.props.subtitle).toBeUndefined();
  });
});

describe('AuditReportScreen personal/org branching', () => {
  beforeEach(resetQueryMocks);

  it('calls the personal procedure (enabled) for the personal scope', () => {
    setQueryState({ isLoading: true });
    renderScreen('personal');

    expect(personalQueryOptions).toHaveBeenCalledWith({});
    expect(orgQueryOptions).toHaveBeenCalledWith({ organizationId: 'personal' });
    expect(useQueryEnabledFlags()).toEqual([true, false]);
  });

  it('calls the org procedure (enabled) for an organization scope', () => {
    setQueryState({ isLoading: true });
    renderScreen('org-123');

    expect(personalQueryOptions).toHaveBeenCalledWith({});
    expect(orgQueryOptions).toHaveBeenCalledWith({ organizationId: 'org-123' });
    expect(useQueryEnabledFlags()).toEqual([false, true]);
  });
});
