import { type TFunction } from 'i18next';
import { useRouter } from 'expo-router';
import { Pressable } from 'react-native';

import { BriefingSourceDetail } from './briefing-metadata-rows';
import { briefingSourceHref } from './briefing-session-href';
import { formatBriefingTimestamp } from './briefing-window';
import { Card } from '@/components/ui/card';
import { Text } from '@/components/ui/text';
import { type BriefingReport } from '@/lib/agent-briefing';
import { openExternalUrl } from '@/lib/external-link';

const SOURCE_LABEL_KEYS = {
  activity: 'agentBriefing.sourceActivity',
  pull_request: 'common.pullRequest',
  blocker: 'agentBriefing.sourceBlocker',
  artifact: 'agentBriefing.sourceMetadata',
} as const satisfies Record<BriefingReport['sources'][number]['kind'], string>;

export function BriefingSourceRow({
  report,
  source,
  t,
  language,
}: {
  readonly report: BriefingReport;
  readonly source: BriefingReport['sources'][number];
  readonly t: TFunction;
  readonly language: string;
}) {
  const router = useRouter();
  // A stored row of a non-activity kind still carries an old
  // server-composed English title; the kind label replaces it.
  const label =
    source.kind === 'activity'
      ? (source.title ?? t(SOURCE_LABEL_KEYS.activity))
      : t(SOURCE_LABEL_KEYS[source.kind]);
  return (
    <Pressable
      accessibilityRole="link"
      className="mx-4 mb-3 active:opacity-70"
      onPress={() => {
        const href = briefingSourceHref(report, source);
        if (href === null) {
          void openExternalUrl(source.url, { label });
          return;
        }
        router.push(href);
      }}
    >
      <Card>
        <Text>{label}</Text>
        <BriefingSourceDetail source={source} t={t} language={language} />
        <Text variant="caption">
          {formatBriefingTimestamp(source.occurredAt, language, report.timezone).text}
        </Text>
      </Card>
    </Pressable>
  );
}
