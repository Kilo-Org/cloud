import {
  expandFinding,
  findByType,
  firstChildTypeOfScreenRoot,
  makeReport,
  orgEventsInfiniteOptions,
  orgQueryOptions,
  personalEventsInfiniteOptions,
  personalQueryOptions,
  renderScreen,
  resetQueryMocks,
  setQueryState,
  unmountScreens,
  useQueryEnabledFlags,
} from './audit-report-screen.test-helpers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from '@/test/renderer';

describe('audit-report-screen', () => {
  afterEach(unmountScreens);

  describe('AuditReportScreen states', () => {
    beforeEach(resetQueryMocks);

    it('renders the ScreenHeader as the first child', () => {
      setQueryState({ isLoading: true });
      const root = renderScreen('personal');

      expect(firstChildTypeOfScreenRoot(root.root)).toBe('ScreenHeader');
    });

    it('renders a skeleton while loading', () => {
      setQueryState({ isLoading: true });
      const root = renderScreen('personal');

      expect(findByType(root.root, 'Skeleton').length).toBeGreaterThan(0);
      expect(findByType(root.root, 'QueryError')).toHaveLength(0);
      expect(findByType(root.root, 'EmptyState')).toHaveLength(0);
    });

    it('renders a retryable error with Retry on a network failure', () => {
      setQueryState({ isError: true, error: { data: { code: 'INTERNAL_SERVER_ERROR' } } });
      const root = renderScreen('personal');

      const errors = findByType(root.root, 'QueryError');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.props.message).toBe('Could not load the audit report');
      expect(typeof errors[0]?.props.onRetry).toBe('function');
    });

    it('maps query_failed to a retryable error, not empty', () => {
      setQueryState({
        data: { status: 'query_failed', message: 'Report query did not finish' },
      });
      const root = renderScreen('personal');

      const errors = findByType(root.root, 'QueryError');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.props.message).toBe('Report query did not finish. Try again.');
      expect(typeof errors[0]?.props.onRetry).toBe('function');
      expect(findByType(root.root, 'EmptyState')).toHaveLength(0);
    });

    it('renders a retryable offline error on a paused initial fetch', () => {
      setQueryState({ isPending: true, isPaused: true });
      const root = renderScreen('personal');

      const errors = findByType(root.root, 'QueryError');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.props.variant).toBe('offline');
      expect(errors[0]?.props.message).toBe('Check your connection and try again.');
      expect(typeof errors[0]?.props.onRetry).toBe('function');
      expect(findByType(root.root, 'Skeleton')).toHaveLength(0);
      expect(findByType(root.root, 'EmptyState')).toHaveLength(0);
    });

    it.each(['FORBIDDEN', 'UNAUTHORIZED'])('renders a non-retryable explanation for %s', code => {
      setQueryState({ isError: true, error: { data: { code } } });
      const root = renderScreen('org-123');

      const empty = findByType(root.root, 'EmptyState');
      expect(empty).toHaveLength(1);
      expect(empty[0]?.props.title).toBe('Audit report unavailable');
      expect(findByType(root.root, 'QueryError')).toHaveLength(0);
      // The screen owns the scroll container and asks EmptyState for its plain
      // content, so the denial message paints instead of a lone icon (finding 3).
      expect(empty[0]?.props.placement).toBe('static');
      expect(findByType(root.root, 'TabScreenScrollView')).toHaveLength(1);
    });

    it('treats a personal UNAUTHORIZED as a retryable session error', () => {
      setQueryState({ isError: true, error: { data: { code: 'UNAUTHORIZED' } } });
      const root = renderScreen('personal');

      const errors = findByType(root.root, 'QueryError');
      expect(errors).toHaveLength(1);
      expect(errors[0]?.props.message).toBe('Could not load the audit report');
      expect(typeof errors[0]?.props.onRetry).toBe('function');
      expect(findByType(root.root, 'EmptyState')).toHaveLength(0);
    });

    // Explorer security-audit finding 3: CenteredState's measured path painted
    // the icon bubble but collapsed the copy, so the audit report's empty states
    // own a TabScreenScrollView (`grow justify-center`) and reach EmptyState with
    // `placement="static"`, which renders the title and description directly.
    it('renders EmptyState for an empty period', () => {
      setQueryState({
        data: {
          status: 'ok',
          report: makeReport({ findings: [], summary: { findingCount: 0, activityCount: 0 } }),
        },
      });
      const root = renderScreen('personal');

      const empty = findByType(root.root, 'EmptyState');
      expect(empty).toHaveLength(1);
      expect(empty[0]?.props.title).toBe('No recorded activity');
      expect(empty[0]?.props.placement).toBe('static');
      // The owner line the centered state used to carry is the header's subtitle.
      expect(findByType(root.root, 'ScreenHeader')[0]?.props.subtitle).toBe('Personal owner');
      expect(findByType(root.root, 'TabScreenScrollView')).toHaveLength(1);
    });
  });
});

describe('audit-report-screen.report', () => {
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

    it('loads only the summary until a finding expands, then requests its keyset event page', () => {
      setQueryState({ data: { status: 'ok', report: makeReport() } });
      const root = renderScreen('personal');

      expect(personalQueryOptions).toHaveBeenCalledWith({});
      expect(personalEventsInfiniteOptions).not.toHaveBeenCalled();
      expect(orgEventsInfiniteOptions).not.toHaveBeenCalled();

      expandFinding(root.root);

      expect(personalEventsInfiniteOptions).toHaveBeenCalledWith(
        {
          startDate: '2026-01-01',
          endDate: '2026-01-01',
          findingId: 'f1',
          snapshot: '100:100:',
          dataThrough: '2026-01-02T00:00:00.000000Z',
          limit: 20,
        },
        expect.objectContaining({ getNextPageParam: expect.any(Function) })
      );
    });

    it('anchors the organization event page to the organization scope', () => {
      setQueryState({ data: { status: 'ok', report: makeReport() } });
      const root = renderScreen('org-123');
      expandFinding(root.root);

      expect(orgEventsInfiniteOptions).toHaveBeenCalledWith(
        expect.objectContaining({ organizationId: 'org-123', findingId: 'f1', limit: 20 }),
        expect.objectContaining({ getNextPageParam: expect.any(Function) })
      );
    });
  });
});
