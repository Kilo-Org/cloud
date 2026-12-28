import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { UsageContent } from '@/components/usage/usage-content';
import { UsageScopePicker } from '@/components/usage/usage-scope-picker';
import {
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  personalScopeChoices,
  personalUsageScopeForSelection,
  resolvePersonalScopeSelection,
  type UsageScopeOrganization,
} from '@/components/usage/usage-scope';
import { buildUsageBreakdownHref } from '@/components/usage/usage-table';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const EMPTY_ORGANIZATIONS: readonly UsageScopeOrganization[] = [];

/**
 * The account's own usage: the same numbers web's `/usage` page opens on,
 * defaulting to personal-only rows. When the caller has at least one direct
 * organization membership, the scope picker can switch to one membership or
 * the all-usage aggregate.
 *
 * The header names the scope, the way the organization screen's does. Profile
 * opens this screen beside a Credits card that follows the selected
 * organization, so a bare "Usage" title let the reader take these totals for
 * the organization's.
 */
export function PersonalUsageScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const organizations = useOrganizationsList().data ?? EMPTY_ORGANIZATIONS;
  const [selection, setSelection] = useState(PERSONAL_VIEW_PERSONAL_ONLY);
  const resolvedSelection = resolvePersonalScopeSelection(selection, organizations);
  if (resolvedSelection !== selection) {
    setSelection(resolvedSelection);
  }
  const scope = useMemo(
    () => personalUsageScopeForSelection(resolvedSelection, organizations),
    [resolvedSelection, organizations]
  );
  const choices = personalScopeChoices(organizations);
  const options = choices.map(choice => ({
    value: choice.value,
    label:
      choice.organizationName ??
      (choice.value === PERSONAL_VIEW_ALL_USAGE ? t('usage.scope.allUsage') : t('common.personal')),
  }));
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.personalTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {options.length > 0 && (
          <UsageScopePicker value={resolvedSelection} options={options} onChange={setSelection} />
        )}
        <UsageContent
          scope={scope}
          onOpenBreakdown={({ range, filters }) => {
            router.push(buildUsageBreakdownHref(scope, { range, dimension: 'none', filters }));
          }}
        />
      </DetailScreenScrollView>
    </View>
  );
}
