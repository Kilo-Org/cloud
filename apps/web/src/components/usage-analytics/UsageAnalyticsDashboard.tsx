'use client';
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { useSearchParams } from 'next/navigation';
import { skipToken, useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { UsageTableBase, type UsageTableColumn } from '@/components/usage/UsageTableBase';
import { UsageWarning } from '@/components/usage/UsageWarning';
import { SetPageTitle } from '@/components/SetPageTitle';
import {
  formatIsoDateString_UsaDateOnlyFormat,
  formatIsoDateTime_UsaDateHourFormat,
  formatIsoHourString_UsaHourFormat,
  formatLargeNumber,
} from '@/lib/utils';
import { Download } from 'lucide-react';
import { toast } from 'sonner';
import type { Organization } from '@kilocode/db/schema';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  canManageOrganization,
  canManageOrganizationBilling,
} from '@kilocode/app-shared/organizations';
import { SummarySection } from './SummarySection';
import { PrimaryChart } from './PrimaryChart';
import { BreakdownPieChart } from './BreakdownPieChart';
import { BreakdownBarChart } from './BreakdownBarChart';
import { AIAdoptionScoreCard } from './AIAdoptionScoreCard';
import { ActiveKiloclawsTable } from './ActiveKiloclawsTable';
import { UsageDataErrorState } from './UsageDataErrorState';
import { UsageDataPendingState } from './UsageDataPendingState';
import { resolveUsageDashboardState, usageQueryOutcome } from './usageDataState';
import {
  resolvePersonalView,
  UsageAnalyticsSidebar,
  type PersonalView,
  type UsageAnalyticsSidebarProps,
} from './UsageAnalyticsSidebar';
import { PERSONAL_VIEW_ALL_USAGE, PERSONAL_VIEW_PERSONAL_ONLY } from './dashboard-state';
import {
  USAGE_BREAKDOWN_LIMITS,
  USAGE_TABLE_DISPLAY_ROWS,
  USAGE_TABLE_EXPORT_ROWS,
} from './usage-query-inputs';
import { cappedTotalFor } from './breakdown-total';
import { UsagePanelError } from './UsagePanelError';
import { UsageReportControls, type UsageReportControlsProps } from './UsageReportControls';
import { UsageAnalyticsMobileFilterBar, UsageAnalyticsToolbar } from './UsageAnalyticsToolbar';
import {
  EMPTY_FILTERS,
  defaultGranularityForPeriod,
  granularityOptionsForPeriod,
  periodToDateRange,
  rangeStartsBeforeCoverage,
  useUsageCoverage,
  useResolveOrgUsers,
  useBenchmarkCharges,
  useLoadUsageExport,
  useUsageBreakdown,
  shouldRetryUsageQuery,
  useUsageSummary,
  useUsageTable,
  useUsageTimeseries,
  type UsageCoverage,
  type UsageFilters,
  type ViewAs,
} from './hooks';
import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  useUsageDashboardState,
} from './useUsageDashboardState';
import {
  DIMENSION_LABELS,
  PERIOD_LABELS,
  type AccountFilter,
  type CostSource,
  type Dimension,
  type FilterDirection,
  type PeriodOption,
} from './types';
import { formatDollarsFromMicrodollars, humanize } from './format';
import { exportUsageTableToCsv } from './csvExport';
import { FeatureAdoptionView } from './FeatureAdoptionView';
import { RecommendationsView } from './RecommendationsView';
import { UsageViewNavigation, resolveUsageView, usageViewTabs } from './UsageViewNavigation';
import { SpendAlertsPanel } from '@/components/spend-alerts/SpendAlertsPanel';
import { ComputeUsageSection } from './ComputeUsageSection';
import { UsageHistoryNotice } from './UsageHistoryNotice';
import { BenchmarkChargesCard } from './BenchmarkChargesCard';
import { UsageScopeIndicator } from './UsageScopeIndicator';
import { projectDisplayLabel } from './project-labels';
import { inferenceProviderDisplayLabel } from './inference-provider-labels';
import { useEffectiveOrganizationRole } from '@/components/organizations/OrganizationContextWrapper';

/**
 * Personal usage never targets a single organization, so org-only props
 * (`organizationId`, `organizationName`, `callerRole`, `organizationPlan`) are
 * meaningless there; organization usage always targets a concrete org. Modeling
 * these as a discriminated union stops callers from mixing the two — e.g.
 * passing `context="organization"` with a null org id, or leaking org-only
 * props into the personal page.
 */
type UsageAnalyticsDashboardProps =
  | {
      context: 'personal';
      /** Page title override. */
      title?: string;
      /** Optional content rendered above the usage panels. */
      notice?: ReactNode;
    }
  | {
      context: 'organization';
      /** Target organization. Always present in organization context. */
      organizationId: string;
      /**
       * Organization display name (org context). Used in the "Entire {name}"
       * toggle label when the caller can view the entire org.
       */
      organizationName?: string;
      /**
       * Caller's role in `organizationId`. Decides whether to render the
       * "My Usage / Entire Organization" toggle.
       */
      callerRole?: OrganizationRole;
      /** The server admitted a support grant rather than an organization member. */
      isSupport?: boolean;
      organizationPlan?: Organization['plan'];
      /** Renders the populated sales-demo default view and trims demo-only panels. */
      isSalesDemo?: boolean;
      /** Page title override. */
      title?: string;
      /** Optional content rendered above the usage panels. */
      notice?: ReactNode;
    };

/** Label for the sentinel DBT writes for rows with NULL project_id. */
const PROJECT_UNATTRIBUTED_LABEL = 'Unattributed';

function labelForProjectValue(value: string): string {
  return projectDisplayLabel(value, PROJECT_UNATTRIBUTED_LABEL);
}

type ActiveFilter = {
  dimension: Dimension;
  direction: FilterDirection;
  value: string;
};

type ResolvedOrgUser = {
  id: string;
  name: string | null;
  email: string | null;
};

const EMPTY_RESOLVED_USERS: ResolvedOrgUser[] = [];
const EMPTY_USER_IDS: string[] = [];

function identityLabelFor(value: string): string {
  return value;
}

export function UsageAnalyticsDashboard(props: UsageAnalyticsDashboardProps) {
  const { context, title } = props;
  // Narrow the discriminated union once: personal context has no target org, so
  // the org-only fields collapse to a single nullable object. The rest of the
  // component reads these locals (with `organizationId: string | null`) without
  // re-narrowing the union.
  const org = props.context === 'organization' ? props : null;
  const organizationId = org?.organizationId ?? null;
  const organizationName = org?.organizationName;
  const callerRole = org?.callerRole;
  const { userRole: resolvedCallerRole } = useEffectiveOrganizationRole(callerRole);
  // Preserve the absent-role behavior while applying role-testing overrides to a
  // server-provided organization role.
  const effectiveCallerRole = callerRole === undefined ? undefined : resolvedCallerRole;
  const isSupport = org?.isSupport === true;
  const isSalesDemo = org?.isSalesDemo === true;
  // Owners/billing_managers are the only roles that may view org-wide usage and
  // (via inheritance) child-org usage, so only they get the expanded scope list.
  // Keep the narrowed org variant (not just a boolean) so a non-null `adminOrg`
  // carries the concrete `organizationId`; downstream org-admin queries then
  // read a guaranteed string id without re-checking it for null.
  const adminOrg =
    org &&
    !isSupport &&
    (effectiveCallerRole === 'owner' || effectiveCallerRole === 'billing_manager')
      ? org
      : null;
  const isOrgAdmin = adminOrg !== null;

  const trpc = useTRPC();
  // Migrate legacy `?viewAs=org-wide` links (which meant page-org-wide) to the
  // new `scope` model so existing bookmarks keep opening an org-wide view
  // instead of silently collapsing to "My Usage". Only applied when no explicit
  // `scope` is present.
  const searchParams = useSearchParams();
  const legacyOrgWideScope =
    organizationId && searchParams.get('scope') == null && searchParams.get('viewAs') === 'org-wide'
      ? organizationId
      : undefined;
  const orgWideDefaults =
    (isSalesDemo || isSupport) && organizationId
      ? {
          usageView: 'ai-usage' as const,
          period: '30d' as const,
          granularity: 'day' as const,
          orgScope: organizationId,
        }
      : undefined;
  // Owners and billing managers open the page organization-wide by default.
  // Explicit `?scope=` values still win inside `useUsageDashboardState`.
  const adminDefaults =
    isOrgAdmin && organizationId && !legacyOrgWideScope ? { orgScope: organizationId } : undefined;
  const { state, setState } = useUsageDashboardState(
    orgWideDefaults ?? (legacyOrgWideScope ? { orgScope: legacyOrgWideScope } : adminDefaults)
  );
  const {
    period,
    granularity,
    costSource,
    chartMetric,
    filters,
    accountFilter: selectedAccountFilter,
    groupBy,
    personalView,
    orgScope,
    usageView,
  } = state;
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const isOrgContext = context === 'organization';
  // Enterprise orgs get the dedicated feature-adoption / AI-usage views. Same
  // pattern as `adminOrg`: a non-null `enterpriseOrg` carries the concrete org
  // id those views require, so callers don't re-check the nullable local.
  const enterpriseOrg = org?.organizationPlan === 'enterprise' ? org : null;
  const hasEnterpriseUsageViews = enterpriseOrg !== null;
  // Mirrors SpendAlertsPanel, which renders nothing for organization roles that
  // cannot manage billing.
  const canManageSpendAlerts =
    effectiveCallerRole === undefined || canManageOrganizationBilling(effectiveCallerRole);
  const tabs = useMemo(
    () =>
      usageViewTabs({
        hasEnterpriseUsageViews,
        isSalesDemo,
        canManageSpendAlerts,
        isSupport,
      }),
    [hasEnterpriseUsageViews, isSalesDemo, canManageSpendAlerts, isSupport]
  );
  const activeView = resolveUsageView(usageView, tabs);
  const showDetailedUsage = activeView === (hasEnterpriseUsageViews ? 'ai-usage' : 'overview');
  const showComputeCharges = activeView === 'compute';
  // Enterprise organizations have the score on their Overview tab, which support does not get.
  const showAdoptionScoreWithUsage =
    context === 'organization' && !isSalesDemo && (!hasEnterpriseUsageViews || isSupport);

  // `organizations.list` is always available to the caller and returns the
  // caller's role per org. We need it in both personal context (for the Scope
  // dropdown) and organization context (role lookup is authoritative on the
  // server via callerRole, but the list is still useful for the name).
  const { data: organizations } = useQuery({
    ...trpc.organizations.list.queryOptions(),
    enabled: context === 'personal',
  });

  // Parent/child hierarchy for the org-context Scope selector. Only fetched for
  // owners/billing_managers; members never see the expanded scope list.
  const scopeOrgsQuery = useQuery({
    ...trpc.usageAnalytics.getScopeOrganizations.queryOptions(
      adminOrg ? { organizationId: adminOrg.organizationId } : skipToken,
      { trpc: { context: { skipBatch: true } } }
    ),
    retry: shouldRetryUsageQuery,
  });
  const scopeOrgs = scopeOrgsQuery.data;
  const childOrganizations = useMemo(() => scopeOrgs?.children ?? [], [scopeOrgs]);
  const isParentOrg = childOrganizations.length > 0;

  // A personal-view org id that is absent from the loaded organization list
  // (for example from a stale deep link) collapses to personal-only so the
  // selector and the queries share the same scope.
  const resolvedPersonalView = useMemo(
    () =>
      context === 'personal' && organizations
        ? resolvePersonalView(personalView, organizations)
        : personalView,
    [context, organizations, personalView]
  );
  useEffect(() => {
    if (resolvedPersonalView !== personalView) {
      setState({ personalView: resolvedPersonalView });
    }
  }, [personalView, resolvedPersonalView, setState]);

  const dateRange = useMemo(() => periodToDateRange(period), [period]);
  const granularityOptions = useMemo(() => granularityOptionsForPeriod(period), [period]);

  const handlePeriodChange = useCallback(
    (newPeriod: PeriodOption) => {
      setState({ period: newPeriod, granularity: defaultGranularityForPeriod(newPeriod) });
    },
    [setState]
  );

  // ---- Effective query scope ----------------------------------------------
  // Personal context: the org (if any) chosen in the personal Scope dropdown.
  const personalEffectiveOrgId =
    resolvedPersonalView !== PERSONAL_VIEW_PERSONAL_ONLY &&
    resolvedPersonalView !== PERSONAL_VIEW_ALL_USAGE
      ? resolvedPersonalView
      : null;

  // The set of scope values the caller is allowed to pick in org context:
  // 'self', the page org (org-wide), each child org, and the all-orgs aggregate.
  const validOrgScopeValues = useMemo(() => {
    const values = new Set<string>([ORG_SCOPE_SELF]);
    if (organizationId) values.add(organizationId);
    for (const child of childOrganizations) values.add(child.organizationId);
    if (childOrganizations.length > 0) values.add(ORG_SCOPE_ALL_ORGS);
    return values;
  }, [organizationId, childOrganizations]);

  // Clamp the stored scope to something the caller may actually see. Non-admins
  // and any stale/unknown scope (e.g. a deep link to a sibling org) collapse to
  // "My Usage". The server independently enforces access regardless.
  //
  // While the scope list is still loading we optimistically honor the URL scope
  // rather than clamp: otherwise a deep link like `?scope=<child-id>&group=user`
  // would momentarily resolve to 'self', and the cleanup effect below would wipe
  // (and persist) the deep-linked grouping/user filters before validation runs.
  // Keyed off `isLoading` (not `!data`) so a failed scope-list fetch falls back
  // to clamping instead of honoring a stale/unknown scope indefinitely.
  const scopeListPending = adminOrg != null && scopeOrgsQuery.isLoading;
  // A deep link to the all-orgs aggregate only knows its org list once the
  // children load. Until then the queries would run for the parent alone and
  // again for the final list, so they wait. A failed fetch ends the wait and
  // falls back to clamping the scope.
  const awaitingScopeOrgs = scopeListPending && isOrgContext && orgScope === ORG_SCOPE_ALL_ORGS;
  // A grant applies to the page organization, regardless of bookmarked scope.
  const resolvedOrgScope =
    isSupport && organizationId
      ? organizationId
      : isOrgAdmin && (scopeListPending || validOrgScopeValues.has(orgScope))
        ? orgScope
        : ORG_SCOPE_SELF;
  const isAllOrgsScope = isOrgContext && resolvedOrgScope === ORG_SCOPE_ALL_ORGS;
  const isSelfOrgScope = resolvedOrgScope === ORG_SCOPE_SELF;

  // Single org targeted by a query: the page org for 'self', the selected org
  // for a specific pick, and none for the all-orgs aggregate.
  const orgContextOrgId: string | null = isAllOrgsScope
    ? null
    : isSelfOrgScope
      ? organizationId
      : resolvedOrgScope;

  const effectiveOrgId: string | null = isOrgContext ? orgContextOrgId : personalEffectiveOrgId;

  // Org ids aggregated by the "All Organizations" scope (parent + children).
  // This scope is reachable only in organization context, so the page org id is
  // always present; the precondition guard both documents that and narrows the
  // nullable local to a string. Keyed on the stable `organizationId` primitive
  // (not the per-render `props`/`org` object) to preserve memoization.
  const effectiveOrganizationIds = useMemo<string[] | null>(() => {
    if (!isAllOrgsScope || organizationId == null) return null;
    const ids = new Set<string>([organizationId]);
    for (const child of childOrganizations) ids.add(child.organizationId);
    return Array.from(ids);
  }, [isAllOrgsScope, organizationId, childOrganizations]);

  const { data: coverageState } = useUsageCoverage({
    organizationId: effectiveOrgId,
    organizationIds: effectiveOrganizationIds,
    enabled: !awaitingScopeOrgs,
  });
  const showHistoryNotice =
    coverageState !== undefined &&
    coverageState.historyIncomplete &&
    rangeStartsBeforeCoverage(dateRange, coverageState.coverage);

  const effectivePersonalScope: 'personal-only' | 'include-orgs' =
    isOrgContext || resolvedPersonalView === PERSONAL_VIEW_ALL_USAGE
      ? 'include-orgs'
      : 'personal-only';

  // Any non-self org scope (a specific org or the all-orgs aggregate) is
  // org-wide. Personal context is always 'self'.
  const effectiveViewAs: ViewAs = isOrgContext && !isSelfOrgScope ? 'org-wide' : 'self';

  // Role in the effective org drives whether the caller may see all users.
  // - Organization context: prop `callerRole` from the server layout.
  // - Personal context with an org selected: look it up via organizations.list.
  const roleForEffectiveOrg: OrganizationRole | undefined = useMemo(() => {
    if (isOrgContext) return effectiveCallerRole;
    if (!personalEffectiveOrgId) return undefined;
    return organizations?.find(o => o.organizationId === personalEffectiveOrgId)?.role;
  }, [isOrgContext, effectiveCallerRole, personalEffectiveOrgId, organizations]);

  const canViewAllOrgUsers = isOrgContext
    ? isOrgAdmin
    : !!personalEffectiveOrgId &&
      (roleForEffectiveOrg === 'owner' || roleForEffectiveOrg === 'billing_manager');

  /**
   * Whether the current effective view includes data from multiple users.
   * Drives user-specific UI: the "Users" breakdown, "Active Users" summary
   * tile, and the `user` dimension in filters / groupBy. When the caller is
   * viewing only their own usage ('self' mode), none of that makes sense.
   */
  const isOrgWideView = (canViewAllOrgUsers || isSupport) && effectiveViewAs === 'org-wide';

  const accountFilter: AccountFilter = isOrgWideView ? selectedAccountFilter : 'all';

  // Orgs to resolve user ids against for display labels. For the all-orgs
  // aggregate this spans the parent and its children.
  const userResolutionOrgIds = useMemo<string[]>(() => {
    if (awaitingScopeOrgs) return [];
    if (effectiveOrganizationIds && effectiveOrganizationIds.length > 0) {
      return effectiveOrganizationIds;
    }
    return effectiveOrgId ? [effectiveOrgId] : [];
  }, [awaitingScopeOrgs, effectiveOrganizationIds, effectiveOrgId]);

  // When the scope changes, drop user-dimension state that no longer applies:
  // - 'self' has no other users, so reset `groupBy: 'user'` and clear user
  //   filters (the server rejects self-scope requests carrying others' ids).
  // - Switching between orgs invalidates user filters that referenced the
  //   previous org's members.
  const prevResolvedScope = useRef(resolvedOrgScope);
  useEffect(() => {
    const scopeChanged = prevResolvedScope.current !== resolvedOrgScope;
    prevResolvedScope.current = resolvedOrgScope;
    if (isOrgWideView && !scopeChanged) return;
    const updates: Partial<ReturnType<typeof useUsageDashboardState>['state']> = {};
    if (groupBy === 'user' && !isOrgWideView) updates.groupBy = 'none';
    if (
      (filters.userIds.length > 0 || filters.excludedUserIds.length > 0) &&
      (!isOrgWideView || scopeChanged)
    ) {
      updates.filters = { ...filters, userIds: [], excludedUserIds: [] };
    }
    if (Object.keys(updates).length > 0) {
      setState(updates);
    }
  }, [resolvedOrgScope, isOrgWideView, groupBy, filters, setState]);

  const commonArgs = useMemo(
    () => ({
      organizationId: effectiveOrgId,
      organizationIds: effectiveOrganizationIds,
      dateRange,
      granularity,
      costSource,
      filters,
      personalScope: effectivePersonalScope,
      viewAs: effectiveViewAs,
      accountFilter,
      // The backfill notice at the top says when history is incomplete.
      allowPartialHistory: true,
    }),
    [
      effectiveOrgId,
      effectiveOrganizationIds,
      dateRange,
      granularity,
      costSource,
      filters,
      effectivePersonalScope,
      effectiveViewAs,
      accountFilter,
    ]
  );

  const activeFilters = useMemo((): ActiveFilter[] => {
    const list: ActiveFilter[] = [];
    for (const [dim, dir, vals] of [
      ['feature', 'include', filters.features],
      ['feature', 'exclude', filters.excludedFeatures],
      ['model', 'include', filters.models],
      ['model', 'exclude', filters.excludedModels],
      ['mode', 'include', filters.modes],
      ['mode', 'exclude', filters.excludedModes],
      ['user', 'include', filters.userIds],
      ['user', 'exclude', filters.excludedUserIds],
      ['inferenceProvider', 'include', filters.inferenceProviders],
      ['inferenceProvider', 'exclude', filters.excludedInferenceProviders],
      ['project', 'include', filters.projects],
      ['project', 'exclude', filters.excludedProjects],
    ] as const) {
      for (const v of vals) list.push({ dimension: dim, direction: dir, value: v });
    }
    return list;
  }, [filters]);

  const hasActiveUserFilters = filters.userIds.length > 0 || filters.excludedUserIds.length > 0;
  const shouldPreloadOrgUsers =
    showDetailedUsage && userResolutionOrgIds.length > 0 && (isOrgWideView || hasActiveUserFilters);

  // Preload visible org members in parallel with the usage queries so charts
  // and filters do not wait for userBreakdown/tableData to resolve before
  // rendering user labels.
  const preloadOrgUsersQuery = useResolveOrgUsers(userResolutionOrgIds, undefined, {
    enabled: shouldPreloadOrgUsers,
  });
  const preloadedUsers = preloadOrgUsersQuery.data?.users ?? EMPTY_RESOLVED_USERS;
  const preloadSettled = !shouldPreloadOrgUsers || preloadOrgUsersQuery.isPending === false;
  const preloadedUserIds = useMemo(
    () => new Set(preloadedUsers.map(user => user.id)),
    [preloadedUsers]
  );

  const filterUserIds = useMemo(
    () => Array.from(new Set([...filters.userIds, ...filters.excludedUserIds])),
    [filters.userIds, filters.excludedUserIds]
  );
  const missingFilterUserIds = useMemo(
    () =>
      showDetailedUsage && preloadSettled && userResolutionOrgIds.length > 0
        ? filterUserIds.filter(id => !preloadedUserIds.has(id))
        : EMPTY_USER_IDS,
    [
      showDetailedUsage,
      preloadSettled,
      userResolutionOrgIds.length,
      filterUserIds,
      preloadedUserIds,
    ]
  );
  const filterFallbackQuery = useResolveOrgUsers(userResolutionOrgIds, missingFilterUserIds, {
    enabled: showDetailedUsage && preloadSettled && missingFilterUserIds.length > 0,
  });
  const outerResolvedUsers = useMemo(() => {
    const fallbackUsers = filterFallbackQuery.data?.users;
    if (!fallbackUsers || fallbackUsers.length === 0) return preloadedUsers;
    return [...preloadedUsers, ...fallbackUsers];
  }, [preloadedUsers, filterFallbackQuery.data]);
  const outerResolvedUsersById = useMemo(
    () => new Map(outerResolvedUsers.map(user => [user.id, user])),
    [outerResolvedUsers]
  );
  const userLabelFor = useCallback(
    (value: string) => {
      const match = outerResolvedUsersById.get(value);
      if (isSalesDemo) return match?.name || match?.email || value;
      return match?.email || match?.name || value;
    },
    [outerResolvedUsersById, isSalesDemo]
  );
  const featureLabelFor = useCallback((value: string) => humanize(value), []);
  const modeLabelFor = useCallback((value: string) => humanize(value), []);
  const projectLabelFor = useCallback((value: string) => labelForProjectValue(value), []);
  const { data: providerKeys } = useQuery(
    trpc.byok.list.queryOptions(
      // Support grants do not cover BYOK keys, so support sees generic private provider labels.
      showDetailedUsage && effectiveOrgId && !isSupport
        ? { organizationId: effectiveOrgId }
        : skipToken
    )
  );
  const providerLabelFor = useMemo(() => {
    const privateNames = new Map(
      providerKeys?.flatMap(key =>
        isByokPrivateProviderId(key.provider_id)
          ? [[key.provider_id, key.provider_name] as const]
          : []
      )
    );
    return (value: string) => inferenceProviderDisplayLabel(value, privateNames);
  }, [providerKeys]);
  const labelForDimensionValue = useCallback(
    (dim: Dimension, value: string): string => {
      if (dim === 'user' && userResolutionOrgIds.length > 0) return userLabelFor(value);
      if (dim === 'feature') return featureLabelFor(value);
      if (dim === 'mode') return modeLabelFor(value);
      if (dim === 'project') return projectLabelFor(value);
      if (dim === 'inferenceProvider') return providerLabelFor(value);
      return value;
    },
    [
      userResolutionOrgIds,
      userLabelFor,
      featureLabelFor,
      modeLabelFor,
      projectLabelFor,
      providerLabelFor,
    ]
  );

  const addFilter = useCallback(
    (dimension: Dimension, direction: FilterDirection, value: string): void => {
      setState({
        filters: (() => {
          const key = keyFor(dimension, direction);
          const current = filters[key] as string[];
          if (current.includes(value)) return filters;
          return { ...filters, [key]: [...current, value] };
        })(),
      });
    },
    [setState, filters]
  );

  const removeFilter = useCallback(
    (filter: ActiveFilter): void => {
      setState({
        filters: (() => {
          const key = keyFor(filter.dimension, filter.direction);
          const current = filters[key] as string[];
          return { ...filters, [key]: current.filter(v => v !== filter.value) };
        })(),
      });
    },
    [setState, filters]
  );

  const toggleFilter = useCallback(
    (dimension: Dimension, value: string): void => {
      if ((filters[keyFor(dimension, 'include')] as string[]).includes(value)) {
        removeFilter({ dimension, direction: 'include', value });
      } else {
        addFilter(dimension, 'include', value);
      }
    },
    [filters, addFilter, removeFilter]
  );

  const clearAllFilters = useCallback(
    (): void => setState({ filters: EMPTY_FILTERS, accountFilter: 'all' }),
    [setState]
  );

  const reportControls = useMemo<UsageReportControlsProps>(
    () => ({
      chartMetric,
      onChartMetricChange: v => setState({ chartMetric: v }),
      costSource,
      granularity,
      onGranularityChange: v => setState({ granularity: v }),
      granularityOptions,
      groupBy,
      onGroupByChange: v => setState({ groupBy: v }),
      canGroupByUser: isOrgWideView,
    }),
    [chartMetric, costSource, granularity, granularityOptions, groupBy, isOrgWideView, setState]
  );

  const analyticsControlsProps: UsageAnalyticsSidebarProps = {
    context,
    organizationId: effectiveOrgId,
    organizationIds: effectiveOrganizationIds,
    dateRange,
    personalScope: effectivePersonalScope,
    personalView: resolvedPersonalView,
    onPersonalViewChange: (v: PersonalView) => setState({ personalView: v }),
    organizations: organizations ?? [],
    viewAs: effectiveViewAs,
    orgScope: resolvedOrgScope,
    onOrgScopeChange: (v: string) => setState({ orgScope: v }),
    pageOrganizationId: organizationId,
    pageOrganizationName: organizationName ?? null,
    childOrganizations,
    isParentOrg,
    canViewAllOrgUsers,
    isOrgWideView,
    period,
    onPeriodChange: handlePeriodChange,
    showUsageControls: showDetailedUsage,
    coverage: coverageState?.coverage,
    granularity,
    showAccountFilter:
      isOrgWideView && (isSupport || scopeOrgs?.hasBots === true || accountFilter !== 'all'),
    accountFilter,
    onAccountFilterChange: (v: AccountFilter) => setState({ accountFilter: v }),
    costSource,
    onCostSourceChange: (v: CostSource) => setState({ costSource: v }),
    filters,
    activeFilters,
    onAddFilter: addFilter,
    onRemoveFilter: removeFilter,
    onClearAllFilters: clearAllFilters,
    labelForDimensionValue,
  };
  const sidebar = <UsageAnalyticsSidebar {...analyticsControlsProps} />;

  const pageTitle = title ?? 'Usage Analytics';

  // Compute charges follow the sidebar's scope and period; the other usage
  // controls only apply to the detailed usage tab.
  const showUsageControls = showDetailedUsage || showComputeCharges;
  const showScopeIndicator = isOrgContext && !isSupport && isSelfOrgScope && showUsageControls;

  return (
    <div className="flex w-full min-w-0 flex-col">
      {typeof pageTitle === 'string' && <SetPageTitle title={pageTitle} />}

      {showUsageControls && (
        <Sheet open={mobileSidebarOpen} onOpenChange={setMobileSidebarOpen}>
          <SheetContent side="left" className="w-80 p-0 lg:hidden">
            <SheetHeader className="sr-only">
              <SheetTitle>Filters & Controls</SheetTitle>
            </SheetHeader>
            {sidebar}
          </SheetContent>
        </Sheet>
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="min-w-0">
          {props.notice}
          <div className="m-auto flex w-full max-w-[1140px] min-w-0 flex-col gap-6 p-4 md:p-6">
            {showUsageControls && (
              <>
                <UsageAnalyticsMobileFilterBar
                  {...analyticsControlsProps}
                  onOpenFilters={() => setMobileSidebarOpen(true)}
                />
                <UsageAnalyticsToolbar {...analyticsControlsProps} />
              </>
            )}
            <UsageViewNavigation
              value={activeView}
              tabs={tabs}
              onValueChange={nextView => setState({ usageView: nextView })}
              header={
                hasEnterpriseUsageViews && (
                  <div>
                    <h1 className="text-2xl font-bold">Usage</h1>
                    <p className="text-muted-foreground mt-1 text-sm">
                      {isSalesDemo || isSupport
                        ? `Track AI usage across ${organizationName}.`
                        : `Track feature adoption and AI assisted work across ${organizationName}.`}
                    </p>
                  </div>
                )
              }
            >
              {showScopeIndicator && (
                <UsageScopeIndicator
                  organizationName={organizationName}
                  canSwitchToOrganization={isOrgAdmin && organizationId != null}
                  onSwitchToOrganization={() => {
                    if (organizationId) setState({ orgScope: organizationId });
                  }}
                />
              )}
              {activeView === 'spend-alerts' ? (
                org ? (
                  <SpendAlertsPanel
                    organizationId={org.organizationId}
                    callerRole={effectiveCallerRole}
                  />
                ) : (
                  <SpendAlertsPanel />
                )
              ) : activeView === 'compute' ? (
                isOrgContext && effectiveOrgId === null ? (
                  <p className="text-muted-foreground rounded-lg border p-4 text-sm">
                    Select one organization to inspect its compute charges.
                  </p>
                ) : (
                  <ComputeUsageSection
                    key={`${effectiveOrgId ?? 'personal'}:${effectiveViewAs}:${dateRange.startDate}:${dateRange.endDate}`}
                    organizationId={effectiveOrgId}
                    view={effectiveViewAs === 'org-wide' ? 'all' : 'self'}
                    dateRange={dateRange}
                  />
                )
              ) : enterpriseOrg && activeView === 'overview' ? (
                <>
                  <UsageWarning />
                  <FeatureAdoptionView
                    organizationId={enterpriseOrg.organizationId}
                    compact
                    onViewDetails={() => setState({ usageView: 'feature-adoption' })}
                  />
                  <AIAdoptionScoreCard
                    organizationId={enterpriseOrg.organizationId}
                    dateRange={dateRange}
                    periodControl={
                      <PeriodSelect period={period} onPeriodChange={handlePeriodChange} />
                    }
                  />
                </>
              ) : enterpriseOrg && activeView === 'feature-adoption' ? (
                <div className="space-y-6">
                  <FeatureAdoptionView organizationId={enterpriseOrg.organizationId} />
                  <RecommendationsView
                    organizationId={enterpriseOrg.organizationId}
                    canDismiss={canManageOrganization(effectiveCallerRole)}
                  />
                </div>
              ) : (
                <>
                  {showHistoryNotice && coverageState && (
                    <UsageHistoryNotice coverage={coverageState.coverage} />
                  )}
                  <UsageWarning />

                  {/* Org-level panels follow the selected single org so they
                    don't mix scopes; hidden in the All Organizations aggregate
                    (effectiveOrgId is null) which they cannot represent. They
                    own independent queries, so keep them visible when the
                    detailed usage report is loading or has failed. */}
                  {showAdoptionScoreWithUsage && effectiveOrgId && (
                    <AIAdoptionScoreCard organizationId={effectiveOrgId} dateRange={dateRange} />
                  )}

                  <UsageDetailedReport
                    commonArgs={commonArgs}
                    queriesEnabled={showDetailedUsage && !awaitingScopeOrgs}
                    awaitingScopeOrgs={awaitingScopeOrgs}
                    period={period}
                    controls={reportControls}
                    isOrgWideView={isOrgWideView}
                    isSalesDemo={isSalesDemo}
                    isSupport={isSupport}
                    hasActiveFilters={activeFilters.length > 0 || accountFilter !== 'all'}
                    onToggleFilter={toggleFilter}
                    providerLabelFor={providerLabelFor}
                    userResolutionOrgIds={userResolutionOrgIds}
                    baseUsers={outerResolvedUsers}
                    preloadSettled={preloadSettled}
                    coverage={coverageState?.coverage}
                    onExpandPeriod={handlePeriodChange}
                    onClearFilters={clearAllFilters}
                  />

                  {!isSalesDemo && isOrgAdmin && effectiveOrgId && (
                    <ActiveKiloclawsTable organizationId={effectiveOrgId} />
                  )}
                </>
              )}
            </UsageViewNavigation>
          </div>
        </div>
      </div>
    </div>
  );
}

function PeriodSelect({
  period,
  onPeriodChange,
}: {
  period: PeriodOption;
  onPeriodChange: (period: PeriodOption) => void;
}) {
  return (
    <Select value={period} onValueChange={v => onPeriodChange(v as PeriodOption)}>
      <SelectTrigger className="pointer-coarse:min-h-11" aria-label="Period">
        <SelectValue>{PERIOD_LABELS[period]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {(Object.keys(PERIOD_LABELS) as PeriodOption[]).map(p => (
          <SelectItem key={p} value={p}>
            {PERIOD_LABELS[p]}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const SummaryPanel = memo(function SummaryPanel(props: ComponentProps<typeof SummarySection>) {
  return <SummarySection {...props} />;
});

const BreakdownPiePanel = memo(function BreakdownPiePanel(
  props: ComponentProps<typeof BreakdownPieChart>
) {
  return <BreakdownPieChart {...props} />;
});

const BreakdownBarPanel = memo(function BreakdownBarPanel(
  props: ComponentProps<typeof BreakdownBarChart>
) {
  return <BreakdownBarChart {...props} />;
});

const BenchmarkChargesPanel = memo(function BenchmarkChargesPanel(
  props: ComponentProps<typeof BenchmarkChargesCard>
) {
  return <BenchmarkChargesCard {...props} />;
});

const TimeseriesPanel = memo(function TimeseriesPanel({
  controls,
  ...props
}: Omit<ComponentProps<typeof PrimaryChart>, 'metric' | 'costSource' | 'granularity'> & {
  controls: UsageReportControlsProps;
}) {
  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-2">
        <CardTitle className="text-base">Trends</CardTitle>
        <UsageReportControls {...controls} showMetric />
      </CardHeader>
      <CardContent>
        <PrimaryChart
          {...props}
          metric={controls.chartMetric}
          costSource={controls.costSource}
          granularity={controls.granularity}
        />
      </CardContent>
    </Card>
  );
});

type UsageTablePanelProps = {
  columns: UsageTableColumn[];
  data: ComponentProps<typeof UsageTableBase>['data'];
  loading: boolean;
  isSupport: boolean;
  controls: UsageReportControlsProps;
  /** Whether the period has more rows than the table shows. */
  truncated: boolean;
  exporting: boolean;
  onExportCsv: () => void;
  isError: boolean;
  onRetry?: () => void;
};

const UsageTablePanel = memo(function UsageTablePanel({
  columns,
  data,
  loading,
  isSupport,
  controls,
  truncated,
  exporting,
  onExportCsv,
  isError,
  onRetry,
}: UsageTablePanelProps) {
  if (isError) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-xl">Detailed Breakdown</CardTitle>
        </CardHeader>
        <CardContent>
          <UsagePanelError
            message="The detailed breakdown could not be loaded."
            onRetry={onRetry}
          />
        </CardContent>
      </Card>
    );
  }
  return (
    <UsageTableBase
      title="Detailed Breakdown"
      description={
        truncated &&
        `Showing the latest ${data.length} rows.${isSupport ? '' : ' Download the CSV for the rest.'}`
      }
      columns={columns}
      data={data}
      loading={loading}
      emptyMessage="No usage data."
      sortable
      defaultSort={{ key: 'datetime', direction: 'desc' }}
      headerActions={
        <div className="flex flex-wrap items-center gap-2">
          <UsageReportControls {...controls} />
          {!isSupport && (
            <Button
              variant="secondary"
              size="sm"
              onClick={onExportCsv}
              disabled={loading || exporting || data.length === 0}
            >
              <Download className="mr-1.5 h-3.5 w-3.5" />
              {exporting ? 'Preparing CSV…' : 'Download CSV'}
            </Button>
          )}
        </div>
      }
    />
  );
});

type UsageDetailedReportProps = {
  commonArgs: Parameters<typeof useUsageSummary>[0];
  queriesEnabled: boolean;
  awaitingScopeOrgs: boolean;
  period: PeriodOption;
  controls: UsageReportControlsProps;
  isOrgWideView: boolean;
  isSalesDemo: boolean;
  isSupport: boolean;
  hasActiveFilters: boolean;
  onToggleFilter: (dimension: Dimension, value: string) => void;
  providerLabelFor: (value: string) => string;
  userResolutionOrgIds: string[];
  baseUsers: ResolvedOrgUser[];
  preloadSettled: boolean;
  coverage: UsageCoverage | null | undefined;
  onExpandPeriod: (period: PeriodOption) => void;
  onClearFilters: () => void;
};

/**
 * Owns the detailed usage report queries so that their settlements only
 * re-render this subtree. Each section is memoized so an unrelated query
 * settling does not re-render unaffected charts or the table.
 */
function UsageDetailedReport({
  commonArgs,
  queriesEnabled,
  awaitingScopeOrgs,
  period,
  controls,
  isOrgWideView,
  isSalesDemo,
  isSupport,
  hasActiveFilters,
  onToggleFilter,
  providerLabelFor,
  userResolutionOrgIds,
  baseUsers,
  preloadSettled,
  coverage,
  onExpandPeriod,
  onClearFilters,
}: UsageDetailedReportProps) {
  const { dateRange, granularity, costSource, filters } = commonArgs;
  const { chartMetric, onChartMetricChange, groupBy } = controls;
  const enabled = queriesEnabled && !awaitingScopeOrgs;
  const splitByDimension = groupBy !== 'none' ? groupBy : undefined;

  const {
    data: summary,
    isLoading: summaryQueryLoading,
    isError: summaryError,
    error: summaryQueryError,
    refetch: refetchSummary,
  } = useUsageSummary({ ...commonArgs, enabled });

  const {
    data: timeseries,
    isLoading: timeseriesQueryLoading,
    isError: timeseriesError,
    error: timeseriesQueryError,
    refetch: refetchTimeseries,
  } = useUsageTimeseries({
    ...commonArgs,
    metric: chartMetric,
    splitBy: splitByDimension,
    enabled,
  });

  const {
    data: featureBreakdown,
    isLoading: featureBreakdownQueryLoading,
    isError: featureBreakdownError,
    error: featureBreakdownQueryError,
    refetch: refetchFeatureBreakdown,
  } = useUsageBreakdown({
    ...commonArgs,
    dimension: 'feature',
    metric: 'cost',
    limit: USAGE_BREAKDOWN_LIMITS.feature,
    enabled,
  });
  const {
    data: modelBreakdown,
    isLoading: modelBreakdownQueryLoading,
    isError: modelBreakdownError,
    error: modelBreakdownQueryError,
    refetch: refetchModelBreakdown,
  } = useUsageBreakdown({
    ...commonArgs,
    dimension: 'model',
    metric: 'cost',
    limit: USAGE_BREAKDOWN_LIMITS.model,
    enabled,
  });
  const {
    data: projectBreakdown,
    isLoading: projectBreakdownQueryLoading,
    isError: projectBreakdownError,
    error: projectBreakdownQueryError,
    refetch: refetchProjectBreakdown,
  } = useUsageBreakdown({
    ...commonArgs,
    dimension: 'project',
    metric: 'cost',
    limit: USAGE_BREAKDOWN_LIMITS.project,
    enabled,
  });
  const {
    data: userBreakdown,
    isLoading: userBreakdownQueryLoading,
    isError: userBreakdownError,
    error: userBreakdownQueryError,
    refetch: refetchUserBreakdown,
  } = useUsageBreakdown({
    ...commonArgs,
    dimension: 'user',
    metric: 'cost',
    limit: USAGE_BREAKDOWN_LIMITS.user,
    enabled: isOrgWideView && enabled,
  });

  const {
    data: benchmarkCharges,
    isLoading: benchmarkChargesQueryLoading,
    isError: benchmarkChargesError,
    refetch: refetchBenchmarkCharges,
  } = useBenchmarkCharges({ ...commonArgs, enabled });

  const tableGroupBy = useMemo<Dimension[]>(() => (groupBy === 'none' ? [] : [groupBy]), [groupBy]);

  const {
    data: tableData,
    isLoading: tableQueryLoading,
    isError: tableError,
    error: tableQueryError,
    refetch: refetchTable,
  } = useUsageTable({
    ...commonArgs,
    groupBy: tableGroupBy,
    limit: USAGE_BREAKDOWN_LIMITS.table,
    enabled,
  });

  // Auth, validation, and step-up failures are non-retryable; surface them
  // without a misleading retry action.
  const summaryRetryable = shouldRetryUsageQuery(0, summaryQueryError);
  const timeseriesRetryable = shouldRetryUsageQuery(0, timeseriesQueryError);
  const featureBreakdownRetryable = shouldRetryUsageQuery(0, featureBreakdownQueryError);
  const modelBreakdownRetryable = shouldRetryUsageQuery(0, modelBreakdownQueryError);
  const projectBreakdownRetryable = shouldRetryUsageQuery(0, projectBreakdownQueryError);
  const userBreakdownRetryable = shouldRetryUsageQuery(0, userBreakdownQueryError);
  const tableRetryable = shouldRetryUsageQuery(0, tableQueryError);

  const blockingQueryErrors: unknown[] = [];
  if (summaryError && summary === undefined) blockingQueryErrors.push(summaryQueryError);
  if (timeseriesError && timeseries === undefined) blockingQueryErrors.push(timeseriesQueryError);
  if (featureBreakdownError && featureBreakdown === undefined) {
    blockingQueryErrors.push(featureBreakdownQueryError);
  }
  if (modelBreakdownError && modelBreakdown === undefined) {
    blockingQueryErrors.push(modelBreakdownQueryError);
  }
  if (projectBreakdownError && projectBreakdown === undefined) {
    blockingQueryErrors.push(projectBreakdownQueryError);
  }
  if (isOrgWideView && userBreakdownError && userBreakdown === undefined) {
    blockingQueryErrors.push(userBreakdownQueryError);
  }
  if (tableError && tableData === undefined) blockingQueryErrors.push(tableQueryError);
  const usageDataRetryable =
    blockingQueryErrors.length > 0 &&
    blockingQueryErrors.every(error => shouldRetryUsageQuery(0, error));

  const summaryLoading = summaryQueryLoading || awaitingScopeOrgs;
  const timeseriesLoading = timeseriesQueryLoading || awaitingScopeOrgs;
  const featureBreakdownLoading = featureBreakdownQueryLoading || awaitingScopeOrgs;
  const modelBreakdownLoading = modelBreakdownQueryLoading || awaitingScopeOrgs;
  const projectBreakdownLoading = projectBreakdownQueryLoading || awaitingScopeOrgs;
  const userBreakdownLoading = userBreakdownQueryLoading || awaitingScopeOrgs;
  const benchmarkChargesLoading = benchmarkChargesQueryLoading || awaitingScopeOrgs;
  const tableLoading = tableQueryLoading || awaitingScopeOrgs;

  const retryUsageQueries = useCallback(() => {
    // Recover only the queries that failed so a partial failure does not fire
    // another full burst of concurrent reads against the pool.
    const erroredRefetches = [
      ...(summaryError && summaryRetryable ? [refetchSummary] : []),
      ...(timeseriesError && timeseriesRetryable ? [refetchTimeseries] : []),
      ...(featureBreakdownError && featureBreakdownRetryable ? [refetchFeatureBreakdown] : []),
      ...(modelBreakdownError && modelBreakdownRetryable ? [refetchModelBreakdown] : []),
      ...(projectBreakdownError && projectBreakdownRetryable ? [refetchProjectBreakdown] : []),
      ...(benchmarkChargesError ? [refetchBenchmarkCharges] : []),
      ...(tableError && tableRetryable ? [refetchTable] : []),
      ...(isOrgWideView && userBreakdownError && userBreakdownRetryable
        ? [refetchUserBreakdown]
        : []),
    ];
    if (erroredRefetches.length > 0) {
      for (const refetch of erroredRefetches) void refetch();
      return;
    }
    void refetchSummary();
    void refetchTimeseries();
    void refetchFeatureBreakdown();
    void refetchModelBreakdown();
    void refetchProjectBreakdown();
    void refetchBenchmarkCharges();
    void refetchTable();
    if (isOrgWideView) void refetchUserBreakdown();
  }, [
    isOrgWideView,
    summaryError,
    summaryRetryable,
    timeseriesError,
    timeseriesRetryable,
    featureBreakdownError,
    featureBreakdownRetryable,
    modelBreakdownError,
    modelBreakdownRetryable,
    projectBreakdownError,
    projectBreakdownRetryable,
    benchmarkChargesError,
    tableError,
    tableRetryable,
    userBreakdownError,
    userBreakdownRetryable,
    refetchFeatureBreakdown,
    refetchModelBreakdown,
    refetchProjectBreakdown,
    refetchBenchmarkCharges,
    refetchSummary,
    refetchTable,
    refetchTimeseries,
    refetchUserBreakdown,
  ]);

  const retrySummary = useCallback(() => void refetchSummary(), [refetchSummary]);
  const retryTimeseries = useCallback(() => void refetchTimeseries(), [refetchTimeseries]);
  const retryTable = useCallback(() => void refetchTable(), [refetchTable]);
  const retryFeatureBreakdown = useCallback(
    () => void refetchFeatureBreakdown(),
    [refetchFeatureBreakdown]
  );
  const retryModelBreakdown = useCallback(
    () => void refetchModelBreakdown(),
    [refetchModelBreakdown]
  );
  const retryProjectBreakdown = useCallback(
    () => void refetchProjectBreakdown(),
    [refetchProjectBreakdown]
  );
  const retryUserBreakdown = useCallback(() => void refetchUserBreakdown(), [refetchUserBreakdown]);
  const retryBenchmarkCharges = useCallback(
    () => void refetchBenchmarkCharges(),
    [refetchBenchmarkCharges]
  );

  // Resolve only user IDs missing from the initial preload. This covers legacy
  // OAuth aliases and organizations whose membership exceeds the preload cap,
  // and waits for the preload to settle so it never fires an interim refetch.
  const neededUserIds = useMemo(() => {
    if (userResolutionOrgIds.length === 0) return EMPTY_USER_IDS;
    const ids = new Set<string>();
    for (const item of userBreakdown?.breakdown ?? []) ids.add(item.key);
    for (const row of tableData?.rows ?? []) {
      const userId = row.dimensions.user;
      if (userId) ids.add(userId);
    }
    return Array.from(ids);
  }, [userResolutionOrgIds.length, userBreakdown, tableData]);
  const baseUserIds = useMemo(() => new Set(baseUsers.map(user => user.id)), [baseUsers]);
  const missingUserIds = useMemo(
    () => (preloadSettled ? neededUserIds.filter(id => !baseUserIds.has(id)) : EMPTY_USER_IDS),
    [preloadSettled, neededUserIds, baseUserIds]
  );
  const fallbackUsersQuery = useResolveOrgUsers(userResolutionOrgIds, missingUserIds, {
    enabled: preloadSettled && missingUserIds.length > 0,
  });
  const fallbackUsers = fallbackUsersQuery.data?.users ?? EMPTY_RESOLVED_USERS;
  const resolvedUsersById = useMemo(() => {
    const users = new Map<string, ResolvedOrgUser>();
    for (const user of baseUsers) users.set(user.id, user);
    for (const user of fallbackUsers) users.set(user.id, user);
    return users;
  }, [baseUsers, fallbackUsers]);

  const userLabelFor = useCallback(
    (value: string) => {
      const match = resolvedUsersById.get(value);
      if (isSalesDemo) return match?.name || match?.email || value;
      return match?.email || match?.name || value;
    },
    [resolvedUsersById, isSalesDemo]
  );
  const featureLabelFor = useCallback((value: string) => humanize(value), []);
  const modeLabelFor = useCallback((value: string) => humanize(value), []);
  const projectLabelFor = useCallback((value: string) => labelForProjectValue(value), []);
  const userDimensionLabelFor = useMemo(
    () => (userResolutionOrgIds.length > 0 ? userLabelFor : identityLabelFor),
    [userResolutionOrgIds.length, userLabelFor]
  );
  const seriesLabelFor = useMemo(() => {
    if (!splitByDimension) return undefined;
    if (splitByDimension === 'user') return userDimensionLabelFor;
    if (splitByDimension === 'feature') return featureLabelFor;
    if (splitByDimension === 'mode') return modeLabelFor;
    if (splitByDimension === 'project') return projectLabelFor;
    if (splitByDimension === 'inferenceProvider') return providerLabelFor;
    return identityLabelFor;
  }, [
    splitByDimension,
    userDimensionLabelFor,
    featureLabelFor,
    modeLabelFor,
    projectLabelFor,
    providerLabelFor,
  ]);
  const tableUserLabelFor = tableGroupBy.includes('user')
    ? userDimensionLabelFor
    : identityLabelFor;
  const tableLabelForDimensionValue = useCallback(
    (dim: Dimension, value: string): string => {
      if (dim === 'user') return tableUserLabelFor(value);
      if (dim === 'feature') return featureLabelFor(value);
      if (dim === 'mode') return modeLabelFor(value);
      if (dim === 'project') return projectLabelFor(value);
      if (dim === 'inferenceProvider') return providerLabelFor(value);
      return value;
    },
    [tableUserLabelFor, featureLabelFor, modeLabelFor, projectLabelFor, providerLabelFor]
  );

  const tableColumns: UsageTableColumn[] = useMemo(() => {
    const renderDatetime = (value: unknown): string => {
      const v = value as string;
      if (granularity !== 'hour') return formatIsoDateString_UsaDateOnlyFormat(v);
      if (period === 'today' || period === 'yesterday') {
        return formatIsoHourString_UsaHourFormat(v);
      }
      return formatIsoDateTime_UsaDateHourFormat(v);
    };
    const cols: UsageTableColumn[] = [
      {
        key: 'datetime',
        label:
          granularity === 'hour'
            ? 'Hour'
            : granularity === 'week'
              ? 'Week'
              : granularity === 'month'
                ? 'Month'
                : 'Date',
        render: renderDatetime,
        sortAccessor: row => (row.datetime as string) ?? '',
      },
      ...tableGroupBy.map((d): UsageTableColumn => ({
        key: `dim_${d}`,
        label: DIMENSION_LABELS[d],
        render: (_v, row) => {
          const dims = (row.dimensions as Record<string, string>) ?? {};
          const rawVal = dims[d];
          if (rawVal == null || (d !== 'project' && rawVal === '')) return '—';
          return tableLabelForDimensionValue(d, rawVal);
        },
        sortAccessor: row => {
          const dims = (row.dimensions as Record<string, string>) ?? {};
          const rawVal = dims[d];
          if (rawVal == null || (d !== 'project' && rawVal === '')) return '';
          return tableLabelForDimensionValue(d, rawVal);
        },
      })),
      {
        key: 'costMicrodollars',
        label: costSource === 'market' ? 'Estimated Market Cost' : 'Cost',
        align: 'right',
        render: value => formatDollarsFromMicrodollars(value as number),
        sortAccessor: row => (row.costMicrodollars as number) ?? 0,
      },
      {
        key: 'requestCount',
        label: 'Requests',
        align: 'right',
        render: value => formatLargeNumber(value as number),
        sortAccessor: row => (row.requestCount as number) ?? 0,
      },
      {
        key: 'inputTokens',
        label: 'Input Tokens',
        align: 'right',
        render: value => formatLargeNumber(value as number, true),
        sortAccessor: row => (row.inputTokens as number) ?? 0,
      },
      {
        key: 'outputTokens',
        label: 'Output Tokens',
        align: 'right',
        render: value => formatLargeNumber(value as number, true),
        sortAccessor: row => (row.outputTokens as number) ?? 0,
      },
    ];
    return cols;
  }, [granularity, period, tableGroupBy, tableLabelForDimensionValue, costSource]);

  const tableRows = useMemo(() => {
    return (tableData?.rows ?? []).slice(0, USAGE_TABLE_DISPLAY_ROWS).map((row, idx) => ({
      id: `${row.datetime}-${idx}`,
      datetime: row.datetime,
      dimensions: row.dimensions,
      costMicrodollars: row.costMicrodollars,
      requestCount: row.requestCount,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      cacheWriteTokens: row.cacheWriteTokens,
      cacheHitTokens: row.cacheHitTokens,
      errorCount: row.errorCount,
    }));
  }, [tableData]);

  const tableTruncated = (tableData?.rows.length ?? 0) > USAGE_TABLE_DISPLAY_ROWS;
  const exportArgs = useMemo(
    () => ({
      ...commonArgs,
      groupBy: tableGroupBy,
      userOrganizationIds: userResolutionOrgIds,
      isKnownUser: (userId: string) => resolvedUsersById.has(userId),
    }),
    [commonArgs, tableGroupBy, userResolutionOrgIds, resolvedUsersById]
  );
  const loadUsageExport = useLoadUsageExport(exportArgs);
  const [exporting, setExporting] = useState(false);

  const handleExportCsv = useCallback(async () => {
    const exportRows = (
      rows: NonNullable<typeof tableData>['rows'],
      extraUsers: ResolvedOrgUser[] = []
    ) => {
      const extraLabels = new Map(
        extraUsers.map(user => [user.id, (isSalesDemo ? user.name : user.email) || user.name])
      );
      exportUsageTableToCsv({
        rows,
        groupBy: tableGroupBy,
        granularity,
        period,
        costSource,
        labelForDimensionValue: (dimension, value) =>
          (dimension === 'user' && extraLabels.get(value)) ||
          tableLabelForDimensionValue(dimension, value),
      });
    };
    if (!tableTruncated) {
      exportRows(tableData?.rows ?? []);
      return;
    }
    setExporting(true);
    try {
      const { rows, users } = await loadUsageExport();
      exportRows(rows, users);
      if (rows.length >= USAGE_TABLE_EXPORT_ROWS) {
        toast.warning(
          `The CSV has the latest ${USAGE_TABLE_EXPORT_ROWS.toLocaleString('en-US')} rows. Choose a shorter period or a coarser granularity to export everything.`
        );
      }
    } catch {
      toast.error('The CSV could not be prepared. Try again.');
    } finally {
      setExporting(false);
    }
  }, [
    tableData,
    tableTruncated,
    loadUsageExport,
    tableGroupBy,
    granularity,
    period,
    costSource,
    tableLabelForDimensionValue,
    isSalesDemo,
  ]);
  const onExportCsv = useCallback(() => void handleExportCsv(), [handleExportCsv]);

  const onToggleSeries = useMemo(
    () => (splitByDimension ? (key: string) => onToggleFilter(splitByDimension, key) : undefined),
    [splitByDimension, onToggleFilter]
  );

  const usageDashboardState = resolveUsageDashboardState({
    period,
    hasActiveFilters,
    summary,
    tableRowCount: tableData?.rows.length,
    queries: [
      usageQueryOutcome({
        isLoading: summaryLoading,
        isError: summaryError,
        hasData: summary !== undefined,
      }),
      usageQueryOutcome({
        isLoading: tableLoading,
        isError: tableError,
        hasData: tableData !== undefined,
      }),
      usageQueryOutcome({
        isLoading: timeseriesLoading,
        isError: timeseriesError,
        hasData: timeseries !== undefined,
      }),
      usageQueryOutcome({
        isLoading: featureBreakdownLoading,
        isError: featureBreakdownError,
        hasData: featureBreakdown !== undefined,
      }),
      usageQueryOutcome({
        isLoading: modelBreakdownLoading,
        isError: modelBreakdownError,
        hasData: modelBreakdown !== undefined,
      }),
      usageQueryOutcome({
        isLoading: projectBreakdownLoading,
        isError: projectBreakdownError,
        hasData: projectBreakdown !== undefined,
      }),
      ...(isOrgWideView
        ? [
            usageQueryOutcome({
              isLoading: userBreakdownLoading,
              isError: userBreakdownError,
              hasData: userBreakdown !== undefined,
            }),
          ]
        : []),
    ],
  });

  if (usageDashboardState === 'error') {
    return <UsageDataErrorState onRetry={usageDataRetryable ? retryUsageQueries : undefined} />;
  }
  if (usageDashboardState === 'pending') {
    return <UsageDataPendingState />;
  }

  return (
    <>
      <SummaryPanel
        summary={summary}
        loading={summaryLoading}
        costSource={costSource}
        showActiveUsers={isOrgWideView}
        selectedMetric={chartMetric}
        onSelectMetric={onChartMetricChange}
        isError={summaryError}
        onRetry={summaryRetryable ? retrySummary : undefined}
      />

      <TimeseriesPanel
        controls={controls}
        data={timeseries}
        dateRange={dateRange}
        coverage={coverage}
        loading={timeseriesLoading}
        splitByLabel={splitByDimension ? DIMENSION_LABELS[splitByDimension] : undefined}
        seriesLabelFor={seriesLabelFor}
        selectedSeries={
          splitByDimension && (filters[keyFor(splitByDimension, 'include')] as string[])
        }
        onToggleSeries={onToggleSeries}
        period={period}
        isError={timeseriesError}
        onRetry={timeseriesRetryable ? retryTimeseries : undefined}
      />

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-2 xl:[&>*:last-child:nth-child(odd)]:col-span-2">
        <BreakdownPiePanel
          title="Features"
          dimension="feature"
          data={featureBreakdown}
          cappedTotal={cappedTotalFor(
            featureBreakdown,
            USAGE_BREAKDOWN_LIMITS.feature,
            summary?.costMicrodollars
          )}
          selectedValues={filters.features}
          onToggleValue={onToggleFilter}
          loading={featureBreakdownLoading}
          labelFor={featureLabelFor}
          period={period}
          hasActiveFilters={hasActiveFilters}
          onExpandPeriod={onExpandPeriod}
          onClearFilters={onClearFilters}
          isError={featureBreakdownError}
          onRetry={
            featureBreakdownError && featureBreakdownRetryable ? retryFeatureBreakdown : undefined
          }
        />
        <BreakdownBarPanel
          title="Models"
          dimension="model"
          data={modelBreakdown}
          limit={USAGE_BREAKDOWN_LIMITS.model}
          cappedTotal={cappedTotalFor(
            modelBreakdown,
            USAGE_BREAKDOWN_LIMITS.model,
            summary?.costMicrodollars
          )}
          selectedValues={filters.models}
          onToggleValue={onToggleFilter}
          loading={modelBreakdownLoading}
          period={period}
          hasActiveFilters={hasActiveFilters}
          onExpandPeriod={onExpandPeriod}
          onClearFilters={onClearFilters}
          isError={modelBreakdownError}
          onRetry={modelBreakdownError && modelBreakdownRetryable ? retryModelBreakdown : undefined}
        />
        <BreakdownBarPanel
          title="Projects"
          dimension="project"
          data={projectBreakdown}
          limit={USAGE_BREAKDOWN_LIMITS.project}
          cappedTotal={cappedTotalFor(
            projectBreakdown,
            USAGE_BREAKDOWN_LIMITS.project,
            summary?.costMicrodollars
          )}
          selectedValues={filters.projects}
          onToggleValue={onToggleFilter}
          loading={projectBreakdownLoading}
          labelFor={projectLabelFor}
          period={period}
          hasActiveFilters={hasActiveFilters}
          onExpandPeriod={onExpandPeriod}
          onClearFilters={onClearFilters}
          isError={projectBreakdownError}
          onRetry={
            projectBreakdownError && projectBreakdownRetryable ? retryProjectBreakdown : undefined
          }
        />
        {isOrgWideView && (
          <BreakdownBarPanel
            title="Users"
            dimension="user"
            data={userBreakdown}
            limit={USAGE_BREAKDOWN_LIMITS.user}
            cappedTotal={cappedTotalFor(
              userBreakdown,
              USAGE_BREAKDOWN_LIMITS.user,
              summary?.costMicrodollars
            )}
            selectedValues={filters.userIds}
            onToggleValue={onToggleFilter}
            loading={userBreakdownLoading}
            labelFor={userLabelFor}
            period={period}
            hasActiveFilters={hasActiveFilters}
            onExpandPeriod={onExpandPeriod}
            onClearFilters={onClearFilters}
            isError={userBreakdownError}
            onRetry={userBreakdownError && userBreakdownRetryable ? retryUserBreakdown : undefined}
          />
        )}
      </div>

      {(benchmarkCharges?.status === 'ok' || benchmarkChargesError) && (
        <BenchmarkChargesPanel
          data={benchmarkCharges}
          loading={benchmarkChargesLoading}
          isError={benchmarkChargesError}
          onRetry={retryBenchmarkCharges}
        />
      )}
      {!tableLoading && tableData?.rows.length === 0 && hasActiveFilters && (
        <div className="bg-card border-border flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4 text-sm">
          <p className="text-muted-foreground">No usage matches the active filters.</p>
          <Button
            variant="secondary"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={onClearFilters}
          >
            Clear filters
          </Button>
        </div>
      )}

      <UsageTablePanel
        columns={tableColumns}
        data={tableRows}
        loading={tableLoading}
        isSupport={isSupport}
        controls={controls}
        truncated={tableTruncated}
        exporting={exporting}
        onExportCsv={onExportCsv}
        isError={tableError && tableData === undefined}
        onRetry={tableRetryable ? retryTable : undefined}
      />
    </>
  );
}

function keyFor(dimension: Dimension, direction: FilterDirection): keyof UsageFilters {
  switch (dimension) {
    case 'feature':
      return direction === 'include' ? 'features' : 'excludedFeatures';
    case 'model':
      return direction === 'include' ? 'models' : 'excludedModels';
    case 'mode':
      return direction === 'include' ? 'modes' : 'excludedModes';
    case 'user':
      return direction === 'include' ? 'userIds' : 'excludedUserIds';
    case 'inferenceProvider':
      return direction === 'include' ? 'inferenceProviders' : 'excludedInferenceProviders';
    case 'project':
      return direction === 'include' ? 'projects' : 'excludedProjects';
  }
}
