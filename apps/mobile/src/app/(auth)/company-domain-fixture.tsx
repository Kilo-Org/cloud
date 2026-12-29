/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { getCompanyDomainRowState } from '@/components/organization/company-domain-model';
import { CompanyDomainSheet } from '@/components/organization/company-domain-sheet';
import { CompanyDomainRow } from '@/components/organization/hub-screen';
import { RowGroup } from '@/components/ui/row-group';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'happy',
  'empty',
  'loading',
  'error',
  'validation-error',
  'readonly',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const COMPANY_DOMAIN = 'acme.com';

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const noop = () => undefined;

/**
 * Development-only route for the design gate: the company-domain hub row and
 * edit sheet in their loading, empty, error, validation, read-only and happy
 * states. A release build refuses the path outright.
 */
export default function CompanyDomainFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = fixtureState(state);
  const planEnded = active === 'readonly';
  const sheetVisible = active === 'happy' || active === 'validation-error';
  let rowState = getCompanyDomainRowState({
    data: { company_domain: active === 'empty' ? null : COMPANY_DOMAIN },
    unavailable: false,
    offline: false,
  });
  if (active === 'loading') {
    rowState = getCompanyDomainRowState({ data: undefined, unavailable: false, offline: false });
  } else if (active === 'error') {
    rowState = getCompanyDomainRowState({ data: undefined, unavailable: true, offline: true });
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.companyDomain.label')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <RowGroup>
          <CompanyDomainRow
            state={rowState}
            canEdit={!planEnded}
            planEnded={planEnded}
            onEdit={noop}
            onRetry={noop}
          />
        </RowGroup>
      </DetailScreenScrollView>
      {sheetVisible ? (
        <CompanyDomainSheet
          key={active}
          visible
          storedDomain={COMPANY_DOMAIN}
          planEnded={planEnded}
          pending={false}
          errorMessage={null}
          initialDraft={active === 'validation-error' ? 'not a domain' : undefined}
          onSubmit={noop}
          onClose={noop}
        />
      ) : null}
    </View>
  );
}
