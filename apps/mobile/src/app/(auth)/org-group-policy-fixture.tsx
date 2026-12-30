import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { GroupDefaultPolicyView } from '@/components/organization/group-default-policy-screen';
import { GroupModelAccessEditorView } from '@/components/organization/group-model-access-editor';
import {
  groupModelAccessDraft,
  type ModelAccessCatalog,
  type OrgGroupModelAccessPolicy,
} from '@/components/organization/group-model-access-model';
import { GroupDefaultsSection } from '@/components/organization/groups-screen';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { RowGroup } from '@/components/ui/row-group';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = [
  'defaults-loading',
  'defaults-error',
  'defaults-happy',
  'defaults-readonly',
  'editor-selected',
  'groups-with-defaults',
] as const;

type OrgGroupPolicyFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgGroupPolicyFixtureState(
  value: string | undefined
): value is OrgGroupPolicyFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_CATALOG: ModelAccessCatalog = {
  providers: [
    {
      slug: 'openai',
      displayName: 'OpenAI',
      models: [
        { slug: 'openai/gpt-4o', name: 'GPT-4o', endpoint: {} },
        { slug: 'openai/gpt-4o-mini', name: 'GPT-4o mini', endpoint: {} },
      ],
    },
    {
      slug: 'anthropic',
      displayName: 'Anthropic',
      models: [{ slug: 'anthropic/claude-sonnet', name: 'Claude Sonnet', endpoint: {} }],
    },
    {
      slug: 'virtual',
      displayName: 'Virtual',
      models: [{ slug: 'kilo-auto/frontier', name: 'Frontier', endpoint: {} }],
    },
  ],
};

const FIXTURE_POLICY: OrgGroupModelAccessPolicy = {
  type: 'model_access',
  data: {
    mode: 'selected',
    model_allow_list: ['anthropic/claude-sonnet', 'openai/gpt-4o'],
    provider_allow_list: ['openai'],
  },
};

const FIXTURE_DRAFT: ReturnType<typeof groupModelAccessDraft> =
  groupModelAccessDraft(FIXTURE_POLICY);

const FIXTURE_GROUPS = [
  { id: '00000000-0000-4000-8000-000000000101', name: 'Design', description: 'Designers' },
  { id: '00000000-0000-4000-8000-000000000102', name: 'Engineering', description: 'Engineers' },
] as const;

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR' } } as const;

const noop = () => undefined;

/**
 * Development-only route for the design gate: the organization default
 * model-access policy states, the selected-mode editor and the Groups screen
 * with its Defaults section. A release build refuses the path outright.
 */
export default function OrgGroupPolicyFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: OrgGroupPolicyFixtureState = isOrgGroupPolicyFixtureState(state)
    ? state
    : 'defaults-happy';

  if (fixtureState === 'defaults-loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.groups.defaultModelAccess')} />
        <GroupDefaultPolicyView kind="loading" />
      </View>
    );
  }

  if (fixtureState === 'defaults-error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.groups.defaultModelAccess')} />
        <GroupDefaultPolicyView
          kind="error"
          error={FIXTURE_ERROR}
          isRetrying={false}
          onRetry={noop}
        />
      </View>
    );
  }

  if (fixtureState === 'defaults-happy' || fixtureState === 'defaults-readonly') {
    const draft = groupModelAccessDraft(FIXTURE_POLICY);
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.groups.defaultModelAccess')} />
        <GroupDefaultPolicyView
          kind="ready"
          savedPolicy={FIXTURE_POLICY}
          draft={draft}
          onDraftChange={noop}
          canEdit={fixtureState === 'defaults-happy'}
          catalog={FIXTURE_CATALOG}
          catalogIsPending={false}
          catalogIsError={false}
          catalogError={undefined}
          catalogIsRetrying={false}
          onRetryCatalog={noop}
          saving={false}
          onSave={noop}
          footerClearance="safe-area"
        />
      </View>
    );
  }

  if (fixtureState === 'editor-selected') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('organization.groups.modelAccessLabel')} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <GroupModelAccessEditorView
            target="group"
            draft={FIXTURE_DRAFT}
            onChangeDraft={noop}
            catalog={FIXTURE_CATALOG}
            isPending={false}
            isError={false}
            error={undefined}
            isRetrying={false}
            onRetry={noop}
          />
        </TabScreenScrollView>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.settingsOnWeb.groups')} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <GroupDefaultsSection
          defaultPolicy={FIXTURE_POLICY}
          isPending={false}
          isError={false}
          error={undefined}
          isRetrying={false}
          onRetry={noop}
          onPress={noop}
        />
        <RowGroup>
          {FIXTURE_GROUPS.map(group => (
            <OrgRecordRow
              key={group.id}
              title={group.name}
              description={group.description}
              accessibilityLabel={group.name}
              onPress={noop}
            />
          ))}
        </RowGroup>
      </TabScreenScrollView>
    </View>
  );
}
