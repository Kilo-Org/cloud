import { MODE_NAME_MAX_LENGTH, MODE_SLUG_MAX_LENGTH } from '@kilocode/app-shared/organizations';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { builtInOrgMode, partitionOrgModes } from '@/components/organization/default-modes';
import { OrgFormActions } from '@/components/organization/org-form-actions';
import { type OrgMode, orgModeFormValues } from '@/components/organization/org-mode-form-model';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { ScreenHeader } from '@/components/screen-header';
import { FormField } from '@/components/ui/form-field';
import { RowGroup } from '@/components/ui/row-group';
import { ScreenFooter } from '@/components/ui/screen-footer';
import { Section } from '@/components/ui/section';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

const FIXTURE_STATES = ['list', 'override-create', 'overridden-edit'] as const;
type OrgModesFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgModesFixtureState(value: string | undefined): value is OrgModesFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

/** The fixture's built-in prose is English in every locale, so pin it left to right. */
const ENGLISH_FIELD_STYLE = { ...LTR_TEXT_DIRECTION, textAlign: 'left' } as const;

function fixtureStoredMode(id: string, name: string, slug: string): OrgMode {
  return {
    id,
    organization_id: FIXTURE_ORGANIZATION_ID,
    name,
    slug,
    created_by: 'user-fixture',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    config: {
      roleDefinition: `You are the ${name} mode.`,
      description: '',
      groups: ['read'],
    },
  };
}

const FIXTURE_OVERRIDE = fixtureStoredMode(
  '00000000-0000-4000-8000-000000000002',
  'Architect',
  'architect'
);
const FIXTURE_CUSTOM_MODE = fixtureStoredMode(
  '00000000-0000-4000-8000-000000000003',
  'Reviewer',
  'reviewer'
);

function ModesFixtureList() {
  const { t } = useTranslation();
  const { builtInModes, customModes } = partitionOrgModes([FIXTURE_OVERRIDE, FIXTURE_CUSTOM_MODE]);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.modePicker.customModes')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('organization.modes.builtInTitle')}>
          <RowGroup>
            {builtInModes.map(entry => {
              const mode = entry.override ?? entry.definition;
              const status = t(
                entry.isOverridden
                  ? 'organization.modes.builtInStatusOverridden'
                  : 'organization.modes.builtInStatusDefault'
              );
              return (
                <OrgRecordRow
                  key={entry.definition.slug}
                  title={mode.name}
                  meta={`${entry.definition.slug} · ${status}`}
                  description={mode.config.description}
                  accessibilityLabel={[mode.name, entry.definition.slug].join(', ')}
                  onPress={() => undefined}
                />
              );
            })}
          </RowGroup>
        </Section>
        <Section label={t('agentChat.modePicker.customModes')}>
          <RowGroup>
            {customModes.map(mode => (
              <OrgRecordRow
                key={mode.id}
                title={mode.name}
                meta={mode.slug}
                description={mode.config.description}
                accessibilityLabel={[mode.name, mode.slug].join(', ')}
                onPress={() => undefined}
              />
            ))}
          </RowGroup>
        </Section>
      </DetailScreenScrollView>
    </View>
  );
}

function ModeFormFixture({ state }: Readonly<{ state: 'override-create' | 'overridden-edit' }>) {
  const { t } = useTranslation();
  const builtIn = builtInOrgMode('architect');
  if (builtIn === undefined) {
    return null;
  }
  const reverting = state === 'overridden-edit';
  const values = orgModeFormValues(reverting ? FIXTURE_OVERRIDE : builtIn);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={
          reverting ? values.name : t('organization.modes.overrideTitle', { name: builtIn.name })
        }
      />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <FormField
          label={t('organization.modes.nameLabel')}
          required
          defaultValue={values.name}
          maxLength={MODE_NAME_MAX_LENGTH}
          style={ENGLISH_FIELD_STYLE}
          className="dark:opacity-80"
          disabled
          onChangeText={() => undefined}
        />
        <FormField
          label={t('organization.modes.identifierLabel')}
          required
          defaultValue={values.slug}
          maxLength={MODE_SLUG_MAX_LENGTH}
          autoCapitalize="none"
          autoCorrect={false}
          style={ENGLISH_FIELD_STYLE}
          className="dark:opacity-80"
          disabled
          onChangeText={() => undefined}
        />
        <FormField
          label={t('organization.modes.roleLabel')}
          required
          defaultValue={values.roleDefinition}
          multiline
          textAlignVertical="top"
          className="min-h-28 leading-[1.25rem]"
          style={ENGLISH_FIELD_STYLE}
          onChangeText={() => undefined}
        />
        <FormField
          label={t('organization.modes.descriptionLabel')}
          defaultValue={values.description}
          style={ENGLISH_FIELD_STYLE}
          onChangeText={() => undefined}
        />
        <FormField
          label={t('organization.modes.whenToUseLabel')}
          defaultValue={values.whenToUse}
          multiline
          textAlignVertical="top"
          className="min-h-20 leading-[1.25rem]"
          style={ENGLISH_FIELD_STYLE}
          onChangeText={() => undefined}
        />
        <FormField
          label={t('codeReviewer.instructions.title')}
          defaultValue={values.customInstructions}
          multiline
          textAlignVertical="top"
          className="min-h-32 leading-[1.25rem]"
          style={ENGLISH_FIELD_STYLE}
          onChangeText={() => undefined}
        />
      </DetailScreenScrollView>
      <ScreenFooter className="pt-1">
        <OrgFormActions
          saving={false}
          removing={false}
          disabled={false}
          deleteLabel={reverting ? t('organization.modes.revertAction') : undefined}
          onSave={() => undefined}
          onDelete={reverting ? () => undefined : undefined}
        />
      </ScreenFooter>
    </View>
  );
}

/**
 * Development-only route for the design gate: the organization modes list with
 * a built-in override beside custom modes, the override create form seeded from
 * a built-in definition, and the overridden built-in edit form with its revert
 * action. The development fixture path in `design-gate-fixture-route.ts` maps
 * to it, and a release build refuses the path outright.
 */
export default function OrgModesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const fixtureState: OrgModesFixtureState = isOrgModesFixtureState(state) ? state : 'list';
  if (fixtureState === 'list') {
    return <ModesFixtureList />;
  }
  return <ModeFormFixture state={fixtureState} />;
}
