/* eslint-disable max-lines -- One screen owns the editable browser policy form, its mutation phase, and the loading frame. */
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { type TFunction } from 'i18next';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useUpdateOrgBrowserControl } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import {
  type BrowserControlMode,
  type BrowserControlValues,
  browserControlValues,
  type BrowserOriginLineError,
  parseBrowserOriginLines,
} from '@/lib/organization/browser-control';
import { type SettingsSaveFailure } from '@/lib/organization/settings-save';
import { codeFieldTextStyle } from '@/lib/rtl-text';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { cn } from '@/lib/utils';

type ControlOption = Readonly<{
  value: BrowserControlMode;
  labelKey: string;
  descriptionKey: string;
}>;

const CONTROL_OPTIONS: readonly ControlOption[] = [
  {
    value: 'allow',
    labelKey: 'organization.browserControl.options.allowLabel',
    descriptionKey: 'organization.browserControl.options.allowDescription',
  },
  {
    value: 'playwright_only',
    labelKey: 'organization.browserControl.options.playwrightOnlyLabel',
    descriptionKey: 'organization.browserControl.options.playwrightOnlyDescription',
  },
  {
    value: 'off',
    labelKey: 'common.off',
    descriptionKey: 'organization.browserControl.options.offDescription',
  },
];

/**
 * Splits the two-sentence unreadable-policy notice at its sentence boundary so
 * each sentence renders as its own text node. Long alerts once dropped the
 * trailing repair sentence on the wide base/dark cells; giving it a node of its
 * own keeps the full copy visible in every layout.
 */
const NOTICE_SENTENCE_BREAK = /^([\s\S]*?[.!?。！？।۔։።។])\s*([\s\S]+)$/;

function noticeSentences(text: string): string[] {
  const match = NOTICE_SENTENCE_BREAK.exec(text);
  return match === null ? [text] : [match[1] ?? '', match[2] ?? ''];
}

function originErrorText(t: TFunction, error: BrowserOriginLineError): string {
  if (error.kind === 'limit') {
    return t('organization.browserControl.tooManyOrigins', { max: error.max });
  }
  return t('organization.browserControl.invalidOrigins', {
    entries: error.entries.join(', '),
  });
}

type BrowserControlSaveInput = Readonly<{
  browserControl: BrowserControlMode;
  browserAllowedOrigins: string[];
}>;

type BrowserControlEditorProps = Readonly<{
  savedControl: BrowserControlMode;
  savedOrigins: readonly string[];
  controlUnreadable: boolean;
  saving: boolean;
  statusMessage: string | null;
  statusIsError: boolean;
  onSave: (input: BrowserControlSaveInput) => void;
}>;

/**
 * The browser control form fields and save action, without a data layer: the
 * screen wraps it with the mutation and the design-gate fixture renders the
 * same geometry with static values.
 */
export function BrowserControlEditor({
  savedControl,
  savedOrigins,
  controlUnreadable,
  saving,
  statusMessage,
  statusIsError,
  onSave,
}: BrowserControlEditorProps) {
  const { t } = useTranslation();
  const savedOriginsText = savedOrigins.join('\n');
  // iOS reads `defaultValue` once; the text lives in a ref and every change
  // writes it before the save reads it.
  const originsRef = useRef(savedOriginsText);
  const [control, setControl] = useState<BrowserControlMode>(savedControl);
  const [originsDirty, setOriginsDirty] = useState(false);
  const [originsError, setOriginsError] = useState<string | null>(null);
  const dirty = controlUnreadable || control !== savedControl || originsDirty;
  const saveDisabled = !dirty || saving;

  const save = () => {
    if (saving) {
      return;
    }
    const parsed = parseBrowserOriginLines(originsRef.current);
    if (!parsed.ok) {
      setOriginsError(originErrorText(t, parsed.error));
      return;
    }
    setOriginsError(null);
    onSave({
      browserControl: control,
      browserAllowedOrigins: parsed.origins,
    });
  };

  return (
    <>
      <Text variant="muted">{t('organization.browserControl.description')}</Text>
      {controlUnreadable ? (
        <Card className="gap-1 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organization.browserControl.unreadableTitle')}
          </Text>
          {noticeSentences(t('organization.browserControl.unreadableBody')).map(sentence => (
            <Text key={sentence} variant="caption">
              {sentence}
            </Text>
          ))}
        </Card>
      ) : null}
      <View className="gap-1.5">
        <FormFieldLabel label={t('organization.browserControl.policyLabel')} />
        <RowGroup>
          {CONTROL_OPTIONS.map(option => (
            <ChoiceRow
              key={option.value}
              label={t(option.labelKey)}
              description={t(option.descriptionKey)}
              selected={control === option.value}
              disabled={saving}
              onPress={() => {
                setControl(option.value);
              }}
            />
          ))}
        </RowGroup>
      </View>
      <View className="gap-1.5">
        <FormField
          label={t('organization.browserControl.allowedOriginsLabel')}
          multiline
          textAlignVertical="top"
          // Origin lines are URLs: keep them left-aligned and left-to-right in
          // every interface direction so they stay easy to scan and edit.
          style={codeFieldTextStyle()}
          className="min-h-24 leading-[1.25rem]"
          defaultValue={originsRef.current}
          placeholder={t('organization.browserControl.allowedOriginsPlaceholder')}
          disabled={saving}
          error={originsError ?? undefined}
          onChangeText={value => {
            originsRef.current = value;
            setOriginsDirty(value !== savedOriginsText);
            if (originsError !== null) {
              setOriginsError(null);
            }
          }}
        />
        <Text variant="caption">{t('organization.browserControl.allowedOriginsHint')}</Text>
      </View>
      <View className="gap-2">
        <View className="min-h-5 justify-center">
          <AccessibleStatus
            message={statusMessage}
            tone={statusIsError ? 'error' : 'status'}
            className="text-sm"
          />
        </View>
        <Button loading={saving} disabled={saveDisabled} onPress={save}>
          <Text>{t('common.save')}</Text>
        </Button>
      </View>
    </>
  );
}

/** The loading frame: the loaded screen's description, choice rows, field, and save button. */
export function BrowserControlLoadingView() {
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
      showsVerticalScrollIndicator={false}
    >
      <Skeleton className="h-4 w-full" />
      <RowGroup>
        <RowSkeleton subtitle rowFrame />
        <RowSkeleton subtitle rowFrame />
        <RowSkeleton subtitle rowFrame />
      </RowGroup>
      <View className="gap-1.5">
        <Skeleton className="h-3.5 w-28" />
        <Skeleton className="min-h-24 w-full rounded-md" />
      </View>
      <Skeleton className="h-11 w-full rounded-md" />
    </TabScreenScrollView>
  );
}

type BrowserControlFormProps = Readonly<{
  organizationId: string;
  savedControl: BrowserControlMode;
  savedOrigins: readonly string[];
  controlUnreadable: boolean;
  canManageBilling: boolean;
}>;

function BrowserControlForm({
  organizationId,
  savedControl,
  savedOrigins,
  controlUnreadable,
  canManageBilling,
}: BrowserControlFormProps) {
  const { t } = useTranslation();
  const update = useUpdateOrgBrowserControl(organizationId, canManageBilling);
  const { feedback, begin } = useSurfaceFeedback<SettingsSaveFailure>();
  const [saved, setSaved] = useState<BrowserControlValues>(() => ({
    browserControl: savedControl,
    browserAllowedOrigins: [...savedOrigins],
    controlUnreadable,
  }));
  const [editorGeneration, setEditorGeneration] = useState(0);
  const saving = feedback.status === 'pending';

  const onSave = (input: BrowserControlSaveInput) => {
    void (async () => {
      const attempt = begin();
      if (attempt === null) {
        return;
      }
      try {
        const result = await update.mutateAsync({
          organizationId,
          browserControl: input.browserControl,
          browserAllowedOrigins: input.browserAllowedOrigins,
        });
        if (!attempt.owns()) {
          return;
        }
        setSaved({
          browserControl: result.browserControl,
          browserAllowedOrigins: result.browserAllowedOrigins,
          controlUnreadable: false,
        });
        setEditorGeneration(generation => generation + 1);
        attempt.succeed();
      } catch (error) {
        attempt.fail({
          kind: 'save-failed',
          message:
            knownServerErrorMessage(error, canManageBilling, 'absent') ??
            t('organizationGuardrails.statusFailed'),
        });
      }
    })();
  };

  let statusMessage: string | null = null;
  if (feedback.status === 'pending') {
    statusMessage = t('organizationGuardrails.statusSaving');
  } else if (feedback.status === 'succeeded') {
    statusMessage = t('organizationGuardrails.statusSaved');
  } else if (feedback.status === 'failed') {
    statusMessage = feedback.failure.message;
  }

  return (
    <BrowserControlEditor
      key={editorGeneration}
      savedControl={saved.browserControl}
      savedOrigins={saved.browserAllowedOrigins}
      controlUnreadable={saved.controlUnreadable}
      saving={saving}
      statusMessage={statusMessage}
      statusIsError={feedback.status === 'failed'}
      onSave={onSave}
    />
  );
}

/**
 * The organization's browser automation policy and allowed origins, natively:
 * the settings the web dashboard's Browser control card edits, gated to the
 * owner and admin roles its mutation procedure enforces.
 */
export function BrowserControlScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const allowed = canManageOrganization(role);
  const title = t('organization.browserControl.title');

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={title}
        reserveSubtitle={isResolving}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        <PermissionDenied
          description={t('organization.browserControl.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  if (membership.data == null) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader
          title={title}
          subtitle={org.organizationName}
          backFallback={ORGANIZATION_HUB_PATH}
        />
        {membership.isError ? (
          <QueryError
            className="bg-background"
            message={t('organization.browserControl.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <BrowserControlLoadingView />
        )}
      </View>
    );
  }

  const values: BrowserControlValues = browserControlValues(membership.data.settings);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        subtitle={org.organizationName}
        backFallback={ORGANIZATION_HUB_PATH}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <BrowserControlForm
          key={organizationId}
          organizationId={organizationId}
          savedControl={values.browserControl}
          savedOrigins={values.browserAllowedOrigins}
          controlUnreadable={values.controlUnreadable}
          canManageBilling={isMoneyRole(role)}
        />
      </TabScreenScrollView>
    </View>
  );
}
