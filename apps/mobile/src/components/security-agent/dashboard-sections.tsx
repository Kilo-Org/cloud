/* eslint-disable max-lines -- The dashboard sections share one data contract and navigation scope. */
import {
  DEFAULT_SECURITY_FINDING_FILTERS,
  getActionPostureCounts,
  getAnalysisIncompleteCount,
  type SecurityFindingFilters,
  toSecurityFindingParams,
} from '@kilocode/app-shared/security-agent';
import { type Href } from 'expo-router';
import { FolderGit2, Settings, ShieldCheck } from '@/components/ui/icons';
import { DirectionalArrowRight } from '@/components/ui/directional-icons';
import { type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { EmptyState, StateAction } from '@/components/empty-state';
import { severityCountPhrase } from '@/components/security-agent/severity-count-phrase';
import { Card } from '@/components/ui/card';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { SectionHeaderSkeleton } from '@/components/ui/section-header-skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { DENSE_ROW_HIT_SLOP, ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { formatNumber, formatPercent, UNMEASURED_VALUE } from '@/lib/format';
import { type useSecurityAgentDashboardStats } from '@/lib/hooks/use-security-agent';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { getSecurityAgentPath } from '@/lib/security-agent';
import { cn } from '@/lib/utils';

// Derived from the tRPC-backed hook rather than reusing
// @kilocode/app-shared/security-agent's DashboardStats — that package type is
// deliberately narrowed to only the fields buildSecurityDashboardMetrics /
// getAnalysisIncompleteCount read, while this component also needs
// priorityFinding and repoHealth from the full tRPC output.
type DashboardStats = NonNullable<ReturnType<typeof useSecurityAgentDashboardStats>['data']>;

/**
 * A card's one way out of an empty state: the label it shows, the busy state a
 * tap owes, and what that tap does. The owner of the state builds it, because
 * only the owner knows what the reader is allowed to do.
 */
export type SectionAction = {
  label: string;
  pending: boolean;
  handlePress: () => void;
};

type SectionProps = Readonly<{
  scope: string;
  data: DashboardStats;
  slaEnabled: boolean;
  repoFullName: string | undefined;
  /** This scope has recorded no finding, so nothing here counts a measured result. */
  nothingRecorded: boolean;
  /**
   * The GitHub App grant is a settled empty list: no repository can be scanned
   * until the grant holds one, so the repository card names that state instead
   * of promising findings that cannot arrive.
   */
  emptyGrant: boolean;
  /** The step out of an empty grant, or `null` while the role read has no answer. */
  emptyGrantAction: SectionAction | null;
}>;

function repoTrailingLabel(
  repo: { slaCompliancePercent: number; slaComplianceMeasured: boolean; needsAction: number },
  slaEnabled: boolean
): string {
  if (!slaEnabled) {
    // i18n-dup-ok: 'securityAgent.dashboard.findingsCount_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
    return i18n.t('securityAgent.dashboard.findingsCount', {
      count: repo.needsAction,
      displayCount: formatNumber(repo.needsAction, i18n.language),
    });
  }
  return repo.slaComplianceMeasured
    ? formatPercent(repo.slaCompliancePercent, i18n.language)
    : i18n.t('securityAgent.dashboard.notMeasured');
}

function setSearchParam(search: URLSearchParams, key: string, value: string | undefined): void {
  if (value !== undefined) {
    search.set(key, value);
  }
}

function findingsHref(scope: string, overrides: Partial<SecurityFindingFilters> = {}): Href {
  const params = toSecurityFindingParams({
    ...DEFAULT_SECURITY_FINDING_FILTERS,
    ...overrides,
  });
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    setSearchParam(search, key, value);
  }
  const query = search.toString();
  const base = getSecurityAgentPath(scope, 'findings') as string;
  return (query ? [base, '?', query].join('') : base) as Href;
}

/**
 * A row's value in a scope that has recorded nothing: the counts below it are
 * not measured, so a dash replaces each number the row would otherwise claim as
 * zero.
 */
function rowValue(nothingRecorded: boolean, rendered: string): string {
  return nothingRecorded ? UNMEASURED_VALUE : rendered;
}

/** The status dot an unmeasured row shows: neutral, never a success or alarm colour. */
function rowTone(
  nothingRecorded: boolean,
  measured: 'good' | 'warn' | 'danger' | 'muted'
): 'good' | 'warn' | 'danger' | 'muted' {
  return nothingRecorded ? 'muted' : measured;
}

/**
 * A dashboard section: the 10pt mono eyebrow over the rows or block it names.
 * The children bring their own surface — a `RowGroup` for rows, an `EmptyState`
 * for a state block — so a section can never nest one group inside another.
 */
function SectionCard({ title, children }: Readonly<{ title: string; children: ReactNode }>) {
  return <Section label={title}>{children}</Section>;
}

function PriorityFindingSection({ scope, data, slaEnabled, nothingRecorded }: SectionProps) {
  const pushOnce = useSinglePushRoute();
  const colors = useThemeColors();
  const { t } = useTranslation();
  const finding = data.priorityFinding;

  // A scope that has recorded nothing has found nothing yet because nothing
  // ran, not because the codebase is clean: the green check and the all-clear
  // line read as a verified result. The filter above already states that
  // nothing has synced, so this card explains what it will hold instead of
  // repeating the status, and it opens nothing: a lone dash left a content
  // section looking broken.
  if (nothingRecorded) {
    return (
      <SectionCard title={t('securityAgent.dashboard.actFirst')}>
        <Card>
          <Text variant="muted" className="text-sm">
            {t('securityAgent.dashboard.priorityFindingsPending')}
          </Text>
        </Card>
      </SectionCard>
    );
  }

  if (!finding) {
    // The all-clear row still opens the scope's open-findings list — the same
    // list its own count describes — so it stays a destination on the screen
    // even when that list is empty. Its whole row is the target, so the row
    // measures at the design floor.
    return (
      <SectionCard title={t('securityAgent.dashboard.actFirst')}>
        <RowGroup>
          <Pressable
            accessibilityRole="button"
            className={cn(
              // The row's own node carries the touch target: its `py-3` frame
              // alone renders under the design target, and `hitSlop` would not
              // move the rect a control-size audit measures.
              ROW_TARGET_CLASS,
              'flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70'
            )}
            onPress={() => {
              pushOnce(findingsHref(scope));
            }}
          >
            <View className="flex-row items-center gap-2">
              <ShieldCheck size={16} color={colors.good} />
              <Text className="text-sm">{t('securityAgent.dashboard.noOpenFindings')}</Text>
            </View>
            <DirectionalArrowRight size={14} color={colors.mutedForeground} />
          </Pressable>
        </RowGroup>
      </SectionCard>
    );
  }

  const isOverdue = slaEnabled && finding.daysOverdue !== null;
  const daysOverdue = finding.daysOverdue ?? 0;

  return (
    <SectionCard title={t('securityAgent.dashboard.actFirst')}>
      <RowGroup>
        <Pressable
          accessibilityRole="button"
          className={cn(ROW_TARGET_CLASS, 'gap-1 px-4 py-3 active:opacity-70')}
          onPress={() => {
            pushOnce(getSecurityAgentPath(scope, `findings/${finding.id}`));
          }}
        >
          <Text className="text-sm font-medium" numberOfLines={1} direction="auto">
            {finding.title}
          </Text>
          <Text variant="muted" className="text-xs" numberOfLines={1}>
            {finding.repoFullName}
            {isOverdue &&
              ` · ${
                // i18n-dup-ok: 'securityAgent.dashboard.daysOverdue_other' is this counted message's plural other category — the bare key carries that copy by i18next convention, and every catalog inflects the family by its own count rules.
                daysOverdue === 0
                  ? t('securityAgent.dashboard.deadlineToday')
                  : t('securityAgent.dashboard.daysOverdue', {
                      count: daysOverdue,
                      displayCount: formatNumber(daysOverdue, i18n.language),
                    })
              }`}
          </Text>
        </Pressable>
      </RowGroup>
    </SectionCard>
  );
}

function PostureSection({ data, slaEnabled, nothingRecorded }: SectionProps) {
  const { t } = useTranslation();
  // With SLA deadlines on, the metric tiles above already carry this breakdown:
  // the compliance tile captions how many findings are within their deadline and
  // the deadline tile captions the same severity buckets. A second copy here read
  // the same figures twice, so the section only adds the analysis posture the
  // tiles leave out.
  if (slaEnabled) {
    return null;
  }

  const { analysisIncomplete, noImmediateAction } = getActionPostureCounts(data.analysis);

  return (
    <SectionCard title={t('securityAgent.dashboard.actionPosture')}>
      <RowGroup>
        <KvRow
          label={t('securityAgent.dashboard.confirmedExploitable')}
          value={rowValue(nothingRecorded, formatNumber(data.analysis.exploitable, i18n.language))}
          valueTone="muted"
          valueFace="numeric"
          dotTone={rowTone(nothingRecorded, data.analysis.exploitable > 0 ? 'danger' : 'muted')}
        />
        <KvRow
          label={t('securityAgent.dashboard.needsEvidenceReview')}
          value={rowValue(nothingRecorded, formatNumber(data.analysis.needsReview, i18n.language))}
          valueTone="muted"
          valueFace="numeric"
          dotTone={rowTone(nothingRecorded, data.analysis.needsReview > 0 ? 'warn' : 'muted')}
        />
        <KvRow
          label={t('securityAgent.dashboard.analysisNotComplete')}
          value={rowValue(nothingRecorded, formatNumber(analysisIncomplete, i18n.language))}
          valueTone="muted"
          valueFace="numeric"
          dotTone="muted"
        />
        <KvRow
          label={t('securityAgent.dashboard.noImmediateAction')}
          value={rowValue(nothingRecorded, formatNumber(noImmediateAction, i18n.language))}
          valueTone="muted"
          valueFace="numeric"
          dotTone={rowTone(nothingRecorded, noImmediateAction > 0 ? 'good' : 'muted')}
        />
      </RowGroup>
    </SectionCard>
  );
}

function CoverageSection({ scope, data, repoFullName, nothingRecorded }: SectionProps) {
  const pushOnce = useSinglePushRoute();
  const { t } = useTranslation();
  const analysisIncomplete = getAnalysisIncompleteCount(data.analysis);

  const rows: {
    label: string;
    value: number;
    tone: 'good' | 'warn' | 'danger' | 'muted';
    href: Href;
  }[] = [
    {
      label: t('securityAgent.dashboard.confirmedExploitable'),
      value: data.analysis.exploitable,
      tone: 'danger',
      href: findingsHref(scope, { outcome: 'exploitable', repoFullName: repoFullName ?? null }),
    },
    {
      label: t('securityAgent.dashboard.notExploitable'),
      value: data.analysis.notExploitable,
      tone: 'good',
      href: findingsHref(scope, { outcome: 'not_exploitable', repoFullName: repoFullName ?? null }),
    },
    {
      label: t('securityAgent.dashboard.needsYourReview'),
      value: data.analysis.needsReview,
      tone: 'warn',
      href: findingsHref(scope, { outcome: 'needs_review', repoFullName: repoFullName ?? null }),
    },
    {
      label: t('securityAgent.dashboard.analysisNotComplete'),
      value: analysisIncomplete,
      tone: 'muted',
      href: findingsHref(scope, { repoFullName: repoFullName ?? null }),
    },
  ];

  return (
    <SectionCard title={t('securityAgent.dashboard.codebaseRisk')}>
      <RowGroup>
        {rows.map(row => (
          <Pressable
            key={row.label}
            accessibilityRole="button"
            onPress={() => {
              pushOnce(row.href);
            }}
            // The row keeps `KvRow`'s own `py-3` rhythm, so its counts read as
            // one column at the pitch every other `KvRow` group uses instead of
            // the taller interactive-row frame. The slop carries the touch
            // region past the design target without moving the frame the
            // divider sits on.
            hitSlop={DENSE_ROW_HIT_SLOP}
            className="active:opacity-70"
          >
            <KvRow
              label={row.label}
              value={rowValue(nothingRecorded, formatNumber(row.value, i18n.language))}
              valueTone="muted"
              valueFace="numeric"
              dotTone={rowTone(nothingRecorded, row.value > 0 ? row.tone : 'muted')}
            />
          </Pressable>
        ))}
      </RowGroup>
    </SectionCard>
  );
}

function RepoHealthSection({
  scope,
  data,
  slaEnabled,
  emptyGrant,
  emptyGrantAction,
}: SectionProps) {
  const pushOnce = useSinglePushRoute();
  const colors = useThemeColors();
  const { t } = useTranslation();

  if (data.repoHealth.length === 0) {
    // A grant that holds nothing is not a scope that has not synced yet:
    // priorities cannot arrive until a repository can be scanned, so the card
    // names the grant and carries the step out of it instead. The step is the
    // owner's, since only the owner knows what this reader may do — a manager
    // opens the repository settings, a member is handed to the GitHub App page.
    return (
      <SectionCard title={t('securityAgent.dashboard.repositoryActionPlan')}>
        <EmptyState
          icon={FolderGit2}
          placement="top"
          className="py-3"
          title={t('securityAgent.dashboard.noRepositoryData')}
          description={
            emptyGrant
              ? t('securityAgent.repositories.noRepositoriesDescription')
              : t('securityAgent.dashboard.noRepositoryDataDescription')
          }
          action={
            emptyGrantAction ? (
              <StateAction
                label={emptyGrantAction.label}
                icon={Settings}
                loading={emptyGrantAction.pending}
                onPress={emptyGrantAction.handlePress}
              />
            ) : undefined
          }
        />
      </SectionCard>
    );
  }

  return (
    <SectionCard title={t('securityAgent.dashboard.repositoryActionPlan')}>
      <RowGroup>
        {data.repoHealth.map(repo => (
          <Pressable
            key={repo.repoFullName}
            accessibilityRole="button"
            className={cn(
              // The row's own node carries the touch target. A row sized by its
              // content reports only what its lines need, so a repository row
              // that paints its name line alone measures under the design
              // target, and `hitSlop` would not move the rect a control-size
              // audit reads. `py-3` keeps the row rhythm and `items-center`
              // centres the block in the taller box.
              ROW_TARGET_CLASS,
              'flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70'
            )}
            onPress={() => {
              pushOnce(findingsHref(scope, { repoFullName: repo.repoFullName }));
            }}
          >
            <View className="min-w-0 flex-1">
              <Text className="text-sm font-medium" numberOfLines={1}>
                {repo.repoFullName}
              </Text>
              <Text variant="muted" className="mt-0.5 text-xs">
                {t('securityAgent.dashboard.repoSummary', {
                  open: severityCountPhrase('repoOpen', repo.open),
                  critical: severityCountPhrase('repoCritical', repo.critical),
                  high: severityCountPhrase('repoHigh', repo.high),
                })}
              </Text>
            </View>
            <Text variant="caption" className="tabular-nums">
              {repoTrailingLabel(repo, slaEnabled)}
            </Text>
            <DirectionalArrowRight size={14} color={colors.mutedForeground} />
          </Pressable>
        ))}
      </RowGroup>
    </SectionCard>
  );
}

export function DashboardSections(props: SectionProps) {
  return (
    <>
      <PriorityFindingSection {...props} />
      <PostureSection {...props} />
      <CoverageSection {...props} />
      <RepoHealthSection {...props} />
    </>
  );
}

/** One line of a row: a label/value row, or a title over its secondary line. */
type SkeletonRow = 1 | 2;

/**
 * A section's placeholder: the shared `SectionHeaderSkeleton` label line over a
 * `RowGroup` whose rows are the shared `RowSkeleton`, so the placeholders and
 * the rows they stand in for share one geometry and the page does not move when
 * the reads resolve. The label is a skeleton bar rather than a blank eyebrow,
 * so a screen reader meets no header that names no section.
 */
function SectionCardSkeleton({ rows }: Readonly<{ rows: readonly SkeletonRow[] }>) {
  return (
    <View className="gap-3">
      <SectionHeaderSkeleton />
      <RowGroup>
        {rows.map((lines, index) => (
          <RowSkeleton key={index} subtitle={lines === 2} />
        ))}
      </RowGroup>
    </View>
  );
}

/**
 * What the sections look like while the dashboard reads: one placeholder per
 * card `DashboardSections` will render for the same owner.
 *
 * The posture card is the one section this agent hides when SLA deadlines are
 * on (`PostureSection` returns nothing, because the metric tiles already carry
 * that breakdown), and its rows do not depend on whether deadlines are on. The
 * repository card cannot know how many repositories the scope covers, so it
 * stands in with a few two-line rows.
 */
export function DashboardSectionsSkeleton({
  slaEnabled,
  nothingRecorded = false,
}: Readonly<{ slaEnabled: boolean; nothingRecorded?: boolean }>) {
  return (
    <>
      {/* The Act-first card is the one section whose shape the stats and
          sync-status reads decide together: a scope that has recorded nothing
          holds a single line of pending copy instead of a title over its
          repository, so the placeholder drops that second line once the reads
          have settled to that scope. Without the answer the measured shape
          (the common one) stays. */}
      <SectionCardSkeleton rows={nothingRecorded ? [1] : [2]} />
      {slaEnabled ? null : <SectionCardSkeleton rows={[1, 1, 1, 1]} />}
      <SectionCardSkeleton rows={[1, 1, 1, 1]} />
      <SectionCardSkeleton rows={[2, 2, 2]} />
    </>
  );
}
