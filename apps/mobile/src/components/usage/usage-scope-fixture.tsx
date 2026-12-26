/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  orgScopeOptions,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  personalScopeChoices,
  type UsageScopeOrganization,
} from '@/components/usage/usage-scope';
import { UsageScopeIndicator, UsageScopePicker } from '@/components/usage/usage-scope-picker';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const STATES = [
  'personal',
  'personal-sheet',
  'org-admin',
  'org-self',
  'org-sheet',
  'member-self',
] as const;
type FixtureState = (typeof STATES)[number];

const PARENT_ORGANIZATION: UsageScopeOrganization = {
  organizationId: 'org-fixture',
  organizationName: 'Acme',
};
const CHILD_ORGANIZATIONS: readonly UsageScopeOrganization[] = [
  { organizationId: 'org-fixture-labs', organizationName: 'Acme Labs' },
];
const PERSONAL_ORGANIZATIONS: readonly UsageScopeOrganization[] = [
  PARENT_ORGANIZATION,
  ...CHILD_ORGANIZATIONS,
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'personal';
}

function fixtureSelection(active: FixtureState): string {
  if (active === 'personal-sheet') {
    return PARENT_ORGANIZATION.organizationId;
  }
  if (active === 'org-admin') {
    return PARENT_ORGANIZATION.organizationId;
  }
  if (active === 'org-sheet') {
    return ORG_SCOPE_ALL_ORGS;
  }
  if (active === 'org-self' || active === 'member-self') {
    return ORG_SCOPE_SELF;
  }
  return PERSONAL_VIEW_PERSONAL_ONLY;
}

/**
 * Development-only renderer for the usage scope picker and indicator. Each
 * design-gate link selects one still state (`personal`, `personal-sheet`,
 * `org-admin`, `org-self`, `org-sheet`, `member-self`) without a backend.
 */
export function UsageScopeFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [selection, setSelection] = useState(() => fixtureSelection(active));
  const isPersonal = active === 'personal' || active === 'personal-sheet';
  const isOrgAdmin = active !== 'member-self';

  const personalOptionLabel = (choice: { value: string; organizationName?: string }): string => {
    if (choice.organizationName !== undefined) {
      return choice.organizationName;
    }
    if (choice.value === PERSONAL_VIEW_ALL_USAGE) {
      return t('usage.scope.allUsage');
    }
    return t('common.personal');
  };
  const orgOptionLabel = (choice: { value: string; organizationName?: string }): string => {
    if (choice.organizationName !== undefined) {
      return choice.organizationName;
    }
    if (choice.value === ORG_SCOPE_SELF) {
      return t('usage.scope.myUsage');
    }
    if (choice.value === ORG_SCOPE_ALL_ORGS) {
      return t('usage.scope.allOrganizations');
    }
    return t('common.organization');
  };
  const personalOptions = personalScopeChoices(PERSONAL_ORGANIZATIONS).map(choice => ({
    value: choice.value,
    label: personalOptionLabel(choice),
  }));
  const orgOptions = orgScopeOptions({
    pageOrganizationId: PARENT_ORGANIZATION.organizationId,
    pageOrganizationName: PARENT_ORGANIZATION.organizationName,
    children: CHILD_ORGANIZATIONS,
    isOrgAdmin,
  }).map(choice => ({
    value: choice.value,
    label: orgOptionLabel(choice),
  }));

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={isPersonal ? t('usage.personalTitle') : t('usage.orgTitle')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {isPersonal ? (
          <UsageScopePicker
            value={selection}
            options={personalOptions}
            onChange={setSelection}
            defaultOpen={active === 'personal-sheet'}
          />
        ) : (
          <>
            {(active === 'org-self' || active === 'member-self') && (
              <UsageScopeIndicator
                organizationName={PARENT_ORGANIZATION.organizationName}
                canSwitchToOrganization={active === 'org-self'}
                onSwitchToOrganization={
                  active === 'org-self'
                    ? () => {
                        setSelection(PARENT_ORGANIZATION.organizationId);
                      }
                    : undefined
                }
              />
            )}
            {isOrgAdmin && (
              <UsageScopePicker
                value={selection}
                options={orgOptions}
                onChange={setSelection}
                defaultOpen={active === 'org-sheet'}
              />
            )}
          </>
        )}
      </DetailScreenScrollView>
    </View>
  );
}
