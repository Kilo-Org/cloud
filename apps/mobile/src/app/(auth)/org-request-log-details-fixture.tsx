import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { Redirect } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { RequestLogRow } from '@/components/organization/request-log-row';
import { ScreenHeader } from '@/components/screen-header';
import { KvRow } from '@/components/ui/kv-row';
import { RowGroup } from '@/components/ui/row-group';
import { SectionHeader } from '@/components/ui/section-header';
import { i18n } from '@/i18n';
import { formatPrefixedUsd } from '@/lib/format';
import { type OrgRequestLogEntry } from '@/lib/hooks/use-org-billing-queries';

const FIXTURE_MODEL = 'anthropic/claude-sonnet-4';
const FIXTURE_PROVIDER = 'Anthropic';

const FIXTURE_ENTRY = {
  id: '00000000-0000-4000-8000-000000000001',
  created_at: '2026-01-01T10:00:00.000Z',
  user: { id: 'user-1', name: '', email: '' },
  model: FIXTURE_MODEL,
  provider: FIXTURE_PROVIDER,
  user_agent_name: 'Kilo Code',
  cost_microdollars: 1_000_000,
  input_tokens: 1234,
  output_tokens: 567,
  cache_hit_tokens: 0,
  is_user_byok: true,
  has_error: false,
  project_id: null,
  feature: null,
  latency_ms: null,
  generation_time_ms: null,
} satisfies OrgRequestLogEntry;

/** The active language, with the row's own numeral system for Arabic. */
function fixtureLocale(): string {
  return i18n.language === 'ar' ? 'ar-u-nu-latn' : i18n.language;
}

/**
 * Development-only route for the design gate: a request-log row opening the
 * request details view with routing decisions, failover attempts and Enkrypt
 * guardrail reports. The development fixture path in `src/app/+native-intent.tsx`
 * maps to it, and a release build refuses the path outright so the fixture is
 * never reachable while signed out.
 */
export default function OrgRequestLogDetailsFixtureRoute() {
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const locale = fixtureLocale();
  const cost = formatPrefixedUsd(fromMicrodollars(FIXTURE_ENTRY.cost_microdollars), locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const entry: OrgRequestLogEntry = {
    ...FIXTURE_ENTRY,
    user: { ...FIXTURE_ENTRY.user, name: t('organization.members.roles.owner') },
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.requestLogs')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-4 pt-3"
        showsVerticalScrollIndicator={false}
      >
        <RequestLogRow entry={entry} onPress={() => undefined} />
        <View className="gap-6 px-4">
          <View className="gap-2">
            <SectionHeader label={t('common.details')} />
            <RowGroup>
              <KvRow label={t('common.model')} value={FIXTURE_MODEL} valueDirection="ltr" />
              <KvRow
                label={t('agentChat.contextUsage.provider')}
                value={FIXTURE_PROVIDER}
                valueFace="text"
                valueDirection="ltr"
              />
              <KvRow label={t('common.cost')} value={cost} valueFace="numeric" />
              <KvRow
                label={t('organizationModelAccess.inferenceRegion')}
                value={t('organizationModelAccess.region.global')}
                valueFace="text"
              />
            </RowGroup>
          </View>
          <View className="gap-2">
            <SectionHeader label={t('organization.auditLog.detail.field.autoRoute')} />
            <RowGroup>
              <KvRow
                label={t('securityAgent.remediation.attemptNumber', { number: 1 })}
                value={t('common.failed')}
                valueFace="text"
                valueTone="danger"
              />
              <KvRow
                label={t('securityAgent.remediation.attemptNumber', { number: 2 })}
                value={t('common.completed')}
                valueFace="text"
                valueTone="good"
              />
            </RowGroup>
          </View>
          <View className="gap-2">
            <SectionHeader label={t('organizationGuardrails.title')} />
            <RowGroup>
              <KvRow
                label={t('agentChat.messageDetails.input')}
                value={t('organization.auditLog.detail.dataCollection.allowed')}
                valueFace="text"
                valueTone="good"
              />
              <KvRow
                label={t('agentChat.messageDetails.output')}
                value={t('organization.auditLog.detail.dataCollection.allowed')}
                valueFace="text"
                valueTone="good"
              />
            </RowGroup>
          </View>
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
