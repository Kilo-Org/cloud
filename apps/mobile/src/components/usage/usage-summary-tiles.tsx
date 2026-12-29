import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Card } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { joinAccessibleName } from '@/lib/a11y/accessible-name';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { type UsageCostSource } from '@/lib/hooks/use-usage-analytics';

import { formatUsageCost, formatUsageCostPrecise } from './usage-format';

type UsageSummary = Pick<
  inferRouterOutputs<MobileRouter>['usageAnalytics']['getDashboard']['summary'],
  | 'costMicrodollars'
  | 'requestCount'
  | 'totalTokens'
  | 'inputTokens'
  | 'outputTokens'
  | 'costPerRequest'
  | 'distinctUsers'
  | 'distinctBots'
>;

/**
 * One tile of the totals grid: a value, its caption directly under it, then the
 * optional detail below the caption, each pair one small gap apart.
 *
 * The content is centered in its card, so a tile that matches the height of a
 * taller sibling spreads its spare height evenly above and below its figure
 * and caption instead of leaving a heavier band below them.
 *
 * The detail holds a two-line floor, never a cap, so a detail that needs more
 * lines still grows the tile, and every locale whose detail fits two lines
 * loads at one height that its loading skeleton matches. A one-line detail
 * starts at the top of that floor, so the caption keeps the same small gap
 * whether the detail is short or long, and its spare line falls below.
 *
 * A larger font scale grows the tile with its text.
 *
 * The tile is one accessibility element: its three lines paint as separate
 * `Text` nodes, and left on their own iOS reads the grid by position — both
 * values, then both captions, then the tokens tile's detail after the average
 * cost caption, which separates the detail from the tile it describes. So the
 * card names itself caption, value, then detail, and each painted line leaves
 * the tree (Android maps `accessible={false}` onto focusability alone, hence
 * `HIDDEN_LABEL_PROPS`).
 */
function StatTile({
  label,
  value,
  subtext,
  reserveSubtext = false,
}: Readonly<{
  label: string;
  value: string;
  subtext?: string;
  reserveSubtext?: boolean;
}>) {
  return (
    <Card
      className="flex-1 justify-center"
      accessible
      accessibilityRole="text"
      accessibilityLabel={joinAccessibleName([label, value, subtext])}
    >
      <Text variant="figure" {...HIDDEN_LABEL_PROPS}>
        {value}
      </Text>
      <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
        {label}
      </Text>
      {(subtext !== undefined || reserveSubtext) && (
        // Two caption lines' floor (28pt on the spacing scale): a one-line
        // detail keeps the caption's gap, and a detail that needs more lines
        // grows the tile instead of clipping the tokens breakdown.
        <View className="min-h-8">
          {subtext !== undefined && (
            <Text variant="caption" {...HIDDEN_LABEL_PROPS}>
              {subtext}
            </Text>
          )}
        </View>
      )}
    </Card>
  );
}

/**
 * The totals grid for one usage scope. Personal and org-self views show the
 * four cost, request, token and average-cost tiles; org-wide and
 * all-organizations views add the fifth active-users tile, naming bots
 * separately from people.
 */
export function UsageSummaryTiles({
  summary,
  showActiveUsers,
  costSource = 'cost',
}: Readonly<{
  summary: UsageSummary;
  showActiveUsers: boolean;
  costSource?: UsageCostSource;
}>) {
  const { t, i18n } = useTranslation();
  const costLabel = costSource === 'market' ? t('usage.costBasis.estMarketCost') : t('common.cost');
  const averageCostLabel =
    costSource === 'market'
      ? t('usage.costBasis.avgMarketPerRequest')
      : t('usage.avgCostPerRequest');
  const bots = summary.distinctBots;
  const onlyBots = bots > 0 && bots === summary.distinctUsers;
  const humans = Math.max(0, summary.distinctUsers - bots);
  const activeLabel = onlyBots ? t('usage.activeBots') : t('usage.activeUsers');
  const activeValue = formatNumber(onlyBots ? bots : humans, i18n.language);
  const activeSubtext =
    !onlyBots && bots > 0
      ? t('usage.activeBotsCount', {
          count: bots,
          displayCount: formatNumber(bots, i18n.language),
        })
      : undefined;

  return (
    <View className="gap-3">
      <View className="flex-row gap-3">
        <StatTile
          label={costLabel}
          value={isolateLtrBidiText(formatUsageCost(summary.costMicrodollars, i18n.language))}
        />
        <StatTile
          label={t('organization.usageStats.requests')}
          value={formatNumber(summary.requestCount, i18n.language)}
        />
      </View>
      <View className="flex-row gap-3">
        <StatTile
          label={t('codeReviewer.reviewDetail.tokens')}
          value={formatNumber(summary.totalTokens, i18n.language, {
            notation: 'compact',
            maximumFractionDigits: 1,
          })}
          subtext={t('codeReviewer.reviewDetail.tokensInOut', {
            input: formatNumber(summary.inputTokens, i18n.language, {
              notation: 'compact',
              maximumFractionDigits: 1,
            }),
            output: formatNumber(summary.outputTokens, i18n.language, {
              notation: 'compact',
              maximumFractionDigits: 1,
            }),
          })}
        />
        <StatTile
          label={averageCostLabel}
          value={isolateLtrBidiText(formatUsageCostPrecise(summary.costPerRequest, i18n.language))}
        />
      </View>
      {showActiveUsers && (
        <View className="flex-row gap-3">
          <StatTile
            label={activeLabel}
            value={activeValue}
            subtext={activeSubtext}
            reserveSubtext
          />
        </View>
      )}
    </View>
  );
}

/**
 * The totals grid's loading placeholder at its loaded geometry: four cards in
 * two rows, plus the full-width active-users card for scopes that render it.
 */
export function UsageSummarySkeleton({ showActiveUsers }: Readonly<{ showActiveUsers: boolean }>) {
  return (
    <View className="gap-3">
      <View className="flex-row gap-3">
        <Card className="flex-1 justify-center">
          <Skeleton className="h-8 w-16 bg-muted-soft" />
          <Skeleton className="h-4 w-20 bg-muted-soft" />
        </Card>
        <Card className="flex-1 justify-center">
          <Skeleton className="h-8 w-16 bg-muted-soft" />
          <Skeleton className="h-4 w-20 bg-muted-soft" />
        </Card>
      </View>
      <View className="flex-row gap-3">
        <Card className="flex-1 justify-center">
          <Skeleton className="h-8 w-16 bg-muted-soft" />
          <Skeleton className="h-4 w-20 bg-muted-soft" />
          <View className="min-h-8">
            <Skeleton className="h-4 w-20 bg-muted-soft" />
          </View>
        </Card>
        <Card className="flex-1 justify-center">
          <Skeleton className="h-8 w-16 bg-muted-soft" />
          <Skeleton className="h-4 w-20 bg-muted-soft" />
        </Card>
      </View>
      {showActiveUsers && (
        <View className="flex-row gap-3">
          <Card className="flex-1 justify-center">
            <Skeleton className="h-8 w-16 bg-muted-soft" />
            <Skeleton className="h-4 w-20 bg-muted-soft" />
            <View className="min-h-8">
              <Skeleton className="h-4 w-20 bg-muted-soft" />
            </View>
          </Card>
        </View>
      )}
    </View>
  );
}
