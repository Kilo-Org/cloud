/* eslint-disable max-lines -- the policy form owns its draft, validation, save states and the screen's loading/error boundaries together. */
import {
  canManageOrganization,
  ORGANIZATION_BROWSER_CONTROL_MODES,
} from '@kilocode/app-shared/organizations';
import { type TFunction } from 'i18next';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TextInput, View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { InputFrame } from '@/components/ui/input-frame';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useSaveOrgBrowserControl } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  inspectOrganizationBrowserPolicy,
  type OrganizationBrowserControl,
  type OrganizationBrowserOriginsParseResult,
  type OrganizationBrowserPolicy,
  parseOrganizationBrowserOriginsText,
  unreadableBrowserControlMessage,
} from '@/lib/organization/browser-control';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { cn } from '@/lib/utils';

const TITLE_KEY = 'organization.browserControl.title';

const CONTROL_OPTION_KEYS = {
  allow: {
    label: 'voiceInput.allow',
    description: 'organization.browserControl.optionAllowDescription',
  },
  playwright_only: {
    label: 'organization.browserControl.optionPlaywrightOnly',
    description: 'organization.browserControl.optionPlaywrightOnlyDescription',
  },
  off: {
    label: 'common.off',
    description: 'organization.browserControl.optionOffDescription',
  },
} as const satisfies Record<OrganizationBrowserControl, { label: string; description: string }>;

const SKELETON_ROWS = [0, 1, 2] as const;

/** The loading shape the loaded browser-control form replaces without moving. */
export function BrowserControlLoadingBody() {
  return (
    <View className="gap-6">
      <Skeleton className="h-10 w-full rounded-md bg-muted-soft" />
      <View className="gap-3">
        <Skeleton className="h-3.5 w-28 rounded bg-muted-soft" />
        <RowGroup>
          {SKELETON_ROWS.map(index => (
            <RowSkeleton key={index} subtitle />
          ))}
        </RowGroup>
      </View>
      <View className="gap-1.5">
        <Skeleton className="h-3.5 w-32 rounded bg-muted-soft" />
        <Skeleton className="h-24 w-full rounded-md bg-muted-soft" />
        <Skeleton className="h-3.5 w-56 max-w-full rounded bg-muted-soft" />
      </View>
    </View>
  );
}

function parseErrorMessage(
  t: TFunction,
  result: Exclude<OrganizationBrowserOriginsParseResult, { origins: string[] }>
): string {
  if (result.error === 'invalid') {
    return t('organization.browserControl.invalidOrigins', {
      origins: result.invalid.join(', '),
    });
  }
  return t('organization.browserControl.tooManyOrigins', { max: result.max });
}

type BrowserControlFormViewProps = Readonly<{
  settings: unknown;
  readonly?: boolean;
  isTrialReadOnly?: boolean;
  canManageBilling?: boolean;
  onSave: (
    input: OrganizationBrowserPolicy
  ) => Promise<OrganizationBrowserPolicy | undefined> | OrganizationBrowserPolicy | undefined;
}>;

/** The browser access policy form, with its draft, validation and save feedback. */
export function BrowserControlFormView({
  settings,
  readonly = false,
  isTrialReadOnly = false,
  canManageBilling = false,
  onSave,
}: BrowserControlFormViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const initial = inspectOrganizationBrowserPolicy({ settings });
  const [saved, setSaved] = useState(initial);
  const [draftControl, setDraftControl] = useState<OrganizationBrowserControl | null>(null);
  const originsInputRef = useRef<TextInput>(null);
  const originsRef = useRef(initial.policy.browserAllowedOrigins.join('\n'));
  const [originsDraft, setOriginsDraft] = useState(originsRef.current);
  const [inputGeneration, setInputGeneration] = useState(0);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const canEdit = !readonly && !isTrialReadOnly;
  const controlsDisabled = !canEdit || saving;
  const control = draftControl ?? saved.policy.browserControl;
  const savedOriginsText = saved.policy.browserAllowedOrigins.join('\n');
  const dirty =
    saved.storedControl === 'unreadable' ||
    control !== saved.policy.browserControl ||
    originsDraft !== savedOriginsText;

  async function submit() {
    if (controlsDisabled) {
      return;
    }
    const parsed = parseOrganizationBrowserOriginsText(originsRef.current);
    if ('error' in parsed) {
      setErrorMessage(parseErrorMessage(t, parsed));
      setSavedNotice(false);
      return;
    }
    const next: OrganizationBrowserPolicy = {
      browserControl: control,
      browserAllowedOrigins: parsed.origins,
    };
    setSaving(true);
    setErrorMessage(null);
    setSavedNotice(false);
    try {
      const result = await onSave(next);
      const savedPolicy = result ?? next;
      setSaved({
        policy: savedPolicy,
        storedControl: 'readable',
      });
      setDraftControl(null);
      originsRef.current = savedPolicy.browserAllowedOrigins.join('\n');
      setOriginsDraft(originsRef.current);
      setInputGeneration(generation => generation + 1);
      setSavedNotice(true);
    } catch (error) {
      setErrorMessage(
        knownServerErrorMessage(error, canManageBilling, 'absent') ??
          t('organizationGuardrails.statusFailed')
      );
    } finally {
      setSaving(false);
    }
  }

  const statusMessage =
    errorMessage ?? (savedNotice ? t('organizationGuardrails.statusSaved') : null);

  return (
    <View className="gap-6">
      <Text variant="muted" className="text-sm">
        {t('organization.browserControl.description')}
      </Text>

      {saved.storedControl === 'unreadable' ? (
        <Card className="gap-1 border border-destructive">
          <Text variant="heading" className="text-destructive">
            {t('organization.browserControl.unreadableTitle')}
          </Text>
          <AccessibleStatus
            message={unreadableBrowserControlMessage({ readonly, isTrialReadOnly })}
            tone="status"
            className="text-sm"
          />
        </Card>
      ) : null}

      <Section label={t('organization.browserControl.accessLabel')}>
        <RowGroup>
          {ORGANIZATION_BROWSER_CONTROL_MODES.map(mode => (
            <ChoiceRow
              key={mode}
              label={t(CONTROL_OPTION_KEYS[mode].label)}
              description={t(CONTROL_OPTION_KEYS[mode].description)}
              selected={control === mode}
              disabled={controlsDisabled}
              onPress={() => {
                if (controlsDisabled) {
                  return false;
                }
                setDraftControl(mode);
                setErrorMessage(null);
                setSavedNotice(false);
                return true;
              }}
            />
          ))}
        </RowGroup>
      </Section>

      <View className="gap-1.5">
        <FormFieldLabel label={t('organization.browserControl.originsLabel')} />
        <InputFrame>
          <TextInput
            key={inputGeneration}
            ref={originsInputRef}
            multiline
            defaultValue={originsRef.current}
            placeholderTextColor={colors.mutedForeground}
            editable={!controlsDisabled}
            textAlignVertical="top"
            accessibilityLabel={t('organization.browserControl.originsLabel')}
            onChangeText={value => {
              originsRef.current = value;
              setOriginsDraft(value);
              setErrorMessage(null);
              setSavedNotice(false);
            }}
            className={cn(
              'min-h-24 pl-3 pr-3 pt-2.5 pb-2.5 text-sm leading-[1.25rem] text-foreground',
              controlsDisabled && 'text-muted-foreground'
            )}
          />
        </InputFrame>
        <Text variant="caption">{t('organization.browserControl.originsHelp')}</Text>
      </View>

      <View className="min-h-5 justify-center">
        <AccessibleStatus
          message={saving ? t('organizationGuardrails.statusSaving') : statusMessage}
          tone={errorMessage === null ? 'status' : 'error'}
          className="text-sm"
        />
      </View>

      {canEdit ? (
        <Button
          loading={saving}
          disabled={!dirty || saving}
          onPress={() => {
            void submit();
          }}
        >
          <Text>{t('organization.browserControl.saveButton')}</Text>
        </Button>
      ) : (
        <Text variant="caption">
          {readonly ? t('organization.browserControl.readonly') : t('organization.hub.planEnded')}
        </Text>
      )}
    </View>
  );
}

function BrowserControlForm({
  organizationId,
  settings,
  readonly,
  isTrialReadOnly,
  canManageBilling,
}: Readonly<{
  organizationId: string;
  settings: unknown;
  readonly: boolean;
  isTrialReadOnly: boolean;
  canManageBilling: boolean;
}>) {
  const save = useSaveOrgBrowserControl(organizationId, canManageBilling);
  return (
    <BrowserControlFormView
      settings={settings}
      readonly={readonly}
      isTrialReadOnly={isTrialReadOnly}
      canManageBilling={canManageBilling}
      onSave={async input => {
        const result = await save.mutateAsync({ organizationId, ...input });
        return {
          browserControl: result.browserControl,
          browserAllowedOrigins: result.browserAllowedOrigins,
        };
      }}
    />
  );
}

/** The organization's browser access policy, natively, for every member. */
export function OrganizationBrowserControlScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} reserveSubtitle={isResolving} />;
  }

  const header = (
    <ScreenHeader
      title={t(TITLE_KEY)}
      subtitle={org.organizationName}
      backFallback={ORGANIZATION_HUB_PATH}
    />
  );

  if (membership.data == null) {
    if (membership.isError) {
      return (
        <View className="flex-1 bg-background">
          {header}
          <QueryError
            className="bg-background"
            message={t('organization.browserControl.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        </View>
      );
    }
    return (
      <View className="flex-1 bg-background">
        {header}
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
        >
          <BrowserControlLoadingBody />
        </TabScreenScrollView>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      {header}
      <TabScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <BrowserControlForm
          key={organizationId}
          organizationId={organizationId}
          settings={membership.data.settings}
          readonly={!canManageOrganization(role)}
          isTrialReadOnly={org.isTrialExpiredForEnforcement}
          canManageBilling={isMoneyRole(role)}
        />
      </TabScreenScrollView>
    </View>
  );
}
