/* eslint-disable max-lines -- the screen owns its loading, error, denied and editor states together */
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useTranslation } from 'react-i18next';
import { useRef, useState } from 'react';
import { View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { useSaveOrgBrowserControl } from '@/lib/hooks/use-org-settings-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  inspectOrganizationBrowserPolicy,
  type OrganizationBrowserControl,
  parseOrganizationBrowserOrigins,
} from '@/lib/organization/browser-policy';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { type SettingsSaveFailure, settingsSaveStatus } from '@/lib/organization/settings-save';
import { knownServerErrorMessage } from '@/lib/server-error-copy';

const TITLE_KEY = 'organizationBrowserControl.title';

type ControlOption = Readonly<{
  value: OrganizationBrowserControl;
  labelKey: string;
}>;

const CONTROL_OPTIONS: readonly ControlOption[] = [
  { value: 'allow', labelKey: 'voiceInput.allow' },
  { value: 'playwright_only', labelKey: 'organizationBrowserControl.bundledOnly' },
  { value: 'off', labelKey: 'common.off' },
];

const CONTROL_DESCRIPTION_KEYS = {
  allow: 'organizationBrowserControl.allowDescription',
  playwright_only: 'organizationBrowserControl.bundledOnlyDescription',
  off: 'organizationBrowserControl.offDescription',
} satisfies Record<OrganizationBrowserControl, string>;

type BrowserControlBaseline = Readonly<{
  control: OrganizationBrowserControl;
  origins: readonly string[];
  controlUnreadable: boolean;
}>;

function baselineFromSettings(settings: unknown): BrowserControlBaseline {
  const report = inspectOrganizationBrowserPolicy(settings);
  return {
    control: report.policy.browserControl,
    origins: report.policy.browserAllowedOrigins,
    controlUnreadable: report.storedControl === 'unreadable',
  };
}

function serverKeyOf(baseline: BrowserControlBaseline): string {
  return [
    baseline.control,
    baseline.controlUnreadable ? 'unreadable' : 'readable',
    baseline.origins.join('\n'),
  ].join('|');
}

/**
 * The browser automation editor: the same fail-closed policy contract the web
 * card edits. The stored policy seeds the form, and the save replaces it with
 * the normalized value the server returns.
 */
export function BrowserControlEditor({
  organizationId,
  settings,
  canManageBilling = false,
  guardUnsavedChanges = true,
}: Readonly<{
  organizationId: string;
  settings: unknown;
  canManageBilling?: boolean;
  guardUnsavedChanges?: boolean;
}>) {
  const { t } = useTranslation();
  const save = useSaveOrgBrowserControl(organizationId, canManageBilling);
  const { feedback, begin, clearWhere } = useSurfaceFeedback<SettingsSaveFailure>();

  const server = baselineFromSettings(settings);
  const serverKey = serverKeyOf(server);
  const [syncedKey, setSyncedKey] = useState(serverKey);
  const [baseline, setBaseline] = useState(server);
  const [control, setControl] = useState<OrganizationBrowserControl>(server.control);
  const originsRef = useRef(server.origins.join('\n'));
  const [originsText, setOriginsText] = useState(originsRef.current);
  const [formGeneration, setFormGeneration] = useState(0);

  const setOrigins = (next: string) => {
    originsRef.current = next;
    setOriginsText(next);
  };
  const resetDraft = (next: BrowserControlBaseline) => {
    setControl(next.control);
    setOrigins(next.origins.join('\n'));
    setFormGeneration(generation => generation + 1);
  };

  const baselineOriginsText = baseline.origins.join('\n');
  const matchesBaseline = control === baseline.control && originsText === baselineOriginsText;
  if (serverKey !== syncedKey) {
    setSyncedKey(serverKey);
    setBaseline(server);
    if (matchesBaseline) {
      resetDraft(server);
    }
  }

  const controlUnreadable = baseline.controlUnreadable;
  const dirty = !matchesBaseline;
  const canSave = controlUnreadable || dirty;
  const saving = feedback.status === 'pending';
  const guard = useMetadataLeaveGuard({
    enabled: guardUnsavedChanges,
    isDirty: () => dirty,
    saving,
  });

  const parsedOrigins = parseOrganizationBrowserOrigins(originsText);
  let originsError: string | null = null;
  if (parsedOrigins.kind === 'invalid') {
    originsError = t('organizationBrowserControl.invalidOrigin', {
      origins: parsedOrigins.entries.join(', '),
    });
  } else if (parsedOrigins.kind === 'too-many') {
    originsError = t('organizationBrowserControl.tooManyOrigins', {
      max: parsedOrigins.max,
    });
  }

  const onSave = async () => {
    const parsed = parseOrganizationBrowserOrigins(originsRef.current);
    if (parsed.kind !== 'ok') {
      return;
    }
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    try {
      const result = await save.mutateAsync({
        organizationId,
        browserControl: control,
        browserAllowedOrigins: parsed.origins,
      });
      if (!attempt.owns()) {
        return;
      }
      const saved: BrowserControlBaseline = {
        control: result.browserControl,
        origins: result.browserAllowedOrigins,
        controlUnreadable: false,
      };
      setSyncedKey(serverKeyOf(saved));
      setBaseline(saved);
      resetDraft(saved);
      attempt.succeed();
    } catch (error) {
      attempt.fail({
        kind: 'save-failed',
        message:
          knownServerErrorMessage(error, canManageBilling, 'absent') ??
          t('organizationGuardrails.statusFailed'),
      });
    }
  };

  const statusMessage = settingsSaveStatus({
    t,
    feedback,
    draftIsDirty: dirty,
    blockingIssue: null,
  });

  return (
    <View className="gap-6">
      {controlUnreadable ? (
        <Card className="gap-1 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organizationBrowserControl.unreadableTitle')}
          </Text>
          <Text variant="caption">{t('organizationBrowserControl.unreadableBody')}</Text>
        </Card>
      ) : null}
      <Text variant="muted">{t('organizationBrowserControl.intro')}</Text>
      <Section label={t('organizationBrowserControl.accessLabel')}>
        <View className="gap-2">
          <SegmentedControl
            options={CONTROL_OPTIONS.map(option => ({
              value: option.value,
              label: t(option.labelKey),
            }))}
            value={control}
            onChange={next => {
              clearWhere(() => true);
              setControl(next);
            }}
            accessibilityLabel={t('organizationBrowserControl.accessLabel')}
            disabled={saving}
          />
          <Text variant="caption">{t(CONTROL_DESCRIPTION_KEYS[control])}</Text>
        </View>
      </Section>
      <View className="gap-2">
        <FormField
          key={`origins-${formGeneration}`}
          label={t('organizationBrowserControl.allowedOrigins')}
          multiline
          textAlignVertical="top"
          className="min-h-24 leading-[1.25rem]"
          defaultValue={originsRef.current}
          disabled={saving}
          error={originsError ?? undefined}
          onChangeText={value => {
            clearWhere(() => true);
            setOrigins(value);
          }}
        />
        <Text variant="caption">{t('organizationBrowserControl.allowedOriginsHelp')}</Text>
      </View>
      <View className="gap-2">
        <View className="min-h-5 justify-center">
          <AccessibleStatus
            message={statusMessage}
            tone={feedback.status === 'failed' ? 'error' : 'status'}
            className="text-sm"
          />
        </View>
        <View className="flex-row gap-3">
          <Button
            variant="outline"
            className="flex-1"
            disabled={!dirty || saving}
            onPress={() => {
              clearWhere(() => true);
              resetDraft(baseline);
            }}
          >
            <Text>{t('common.cancel')}</Text>
          </Button>
          <Button
            className="flex-1"
            loading={saving}
            disabled={!canSave || saving || originsError !== null}
            onPress={() => void onSave()}
          >
            <Text>{t('common.save')}</Text>
          </Button>
        </View>
      </View>
      {guard.dialog}
    </View>
  );
}

/** The form's loading frame, matched to the editor's sections. */
export function BrowserControlSkeleton() {
  return (
    <View className={SCREEN_BODY_CLASS}>
      <Skeleton className="h-40 w-full rounded-lg bg-muted-soft" />
      <Skeleton className="h-64 w-full rounded-lg bg-muted-soft" />
    </View>
  );
}

export function OrganizationBrowserControlScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const allowed = canManageOrganization(role);
  const membership = useOrgWithMembers(organizationId, allowed);

  if (isResolving || organizationId == null || org == null) {
    return (
      <OrganizationBoundary
        title={t(TITLE_KEY)}
        reserveSubtitle={isResolving}
        backFallback={ORGANIZATION_HUB_PATH}
      />
    );
  }

  const header = (
    <ScreenHeader
      title={t(TITLE_KEY)}
      subtitle={org.organizationName}
      backFallback={ORGANIZATION_HUB_PATH}
    />
  );

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        {header}
        <PermissionDenied
          description={t('organizationBrowserControl.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  if (membership.data == null) {
    return (
      <View className="flex-1 bg-background">
        {header}
        {membership.isError ? (
          <QueryError
            className="bg-background"
            message={t('organizationBrowserControl.loadError')}
            onRetry={() => void membership.refetch()}
            isRetrying={membership.isFetching}
          />
        ) : (
          <BrowserControlSkeleton />
        )}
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
        <BrowserControlEditor
          key={organizationId}
          organizationId={organizationId}
          settings={membership.data.settings}
          canManageBilling={isMoneyRole(role)}
        />
      </TabScreenScrollView>
    </View>
  );
}
