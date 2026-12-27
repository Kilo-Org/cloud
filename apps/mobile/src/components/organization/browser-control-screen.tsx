import {
  canManageOrganization,
  inspectOrganizationBrowserPolicy,
  MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
  type OrganizationBrowserControl,
  parseOrganizationBrowserOriginLines,
} from '@kilocode/app-shared/organizations';
import { type Href } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';

import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { RowGroup } from '@/components/ui/row-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useSaveOrgBrowserControl } from '@/lib/hooks/use-org-settings-queries';
import {
  isMoneyRole,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { codeFieldTextStyle } from '@/lib/rtl-text';

const TITLE_KEY = 'organizationBrowserControl.title';

const CONTROL_OPTIONS = [
  {
    value: 'allow',
    labelKey: 'organizationBrowserControl.optionAllowLabel',
    descriptionKey: 'organizationBrowserControl.optionAllowDescription',
  },
  {
    value: 'playwright_only',
    labelKey: 'organizationBrowserControl.optionPlaywrightLabel',
    descriptionKey: 'organizationBrowserControl.optionPlaywrightDescription',
  },
  {
    value: 'off',
    labelKey: 'common.off',
    descriptionKey: 'organizationBrowserControl.optionOffDescription',
  },
] as const satisfies readonly {
  value: OrganizationBrowserControl;
  labelKey: string;
  descriptionKey: string;
}[];

type BrowserControlSaveInput = {
  browserControl: OrganizationBrowserControl;
  browserAllowedOrigins: string[];
};

function viewStateFor(hasData: boolean, isError: boolean): 'ready' | 'loading' | 'error' {
  if (hasData) {
    return 'ready';
  }
  return isError ? 'error' : 'loading';
}

type BrowserControlViewProps = Readonly<{
  title: string;
  subtitle?: string;
  backFallback?: Href;
  allowed: boolean;
  state: 'ready' | 'loading' | 'error';
  settings?: unknown;
  onRetry?: () => void;
  isRetrying?: boolean;
  saving?: boolean;
  onSave: (input: BrowserControlSaveInput) => Promise<void>;
}>;

function BrowserControlForm({
  settings,
  saving,
  onSave,
}: Readonly<{
  settings: unknown;
  saving: boolean;
  onSave: (input: BrowserControlSaveInput) => Promise<void>;
}>) {
  const { t } = useTranslation();
  const report = inspectOrganizationBrowserPolicy({ settings });
  const savedControl = report.policy.browserControl;
  const savedText = report.policy.browserAllowedOrigins.join('\n');
  const controlUnreadable = report.storedControl === 'unreadable';

  const [draftControl, setDraftControl] = useState<OrganizationBrowserControl | null>(null);
  const [originsText, setOriginsText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputGeneration, setInputGeneration] = useState(0);
  const originsInputRef = useRef<TextInput>(null);

  const control = draftControl ?? savedControl;
  const originsValue = originsText ?? savedText;
  const dirty = controlUnreadable || control !== savedControl || originsValue !== savedText;

  const save = async () => {
    const parsed = parseOrganizationBrowserOriginLines(originsValue);
    if (parsed.kind === 'invalid') {
      setError(
        t('organizationBrowserControl.invalidOrigins', { origins: parsed.entries.join(', ') })
      );
      return;
    }
    if (parsed.kind === 'too-many') {
      setError(
        t('organizationBrowserControl.tooManyOrigins', {
          max: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
        })
      );
      return;
    }
    setError(null);
    try {
      await onSave({ browserControl: control, browserAllowedOrigins: parsed.origins });
      setDraftControl(null);
      setOriginsText(null);
      setInputGeneration(generation => generation + 1);
    } catch {
      setError(t('organizationBrowserControl.saveError'));
    }
  };

  return (
    <View className="gap-6">
      <Text variant="muted" className="text-sm">
        {t('organizationBrowserControl.description')}
      </Text>

      {controlUnreadable ? (
        <Card className="gap-1 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organizationBrowserControl.unreadableTitle')}
          </Text>
          <Text variant="caption">{t('organizationBrowserControl.unreadableBody')}</Text>
        </Card>
      ) : null}

      <View className="gap-2">
        <Text className="text-sm font-medium text-foreground">
          {t('organizationBrowserControl.browserAccess')}
        </Text>
        <RowGroup>
          {CONTROL_OPTIONS.map(option => (
            <ChoiceRow
              key={option.value}
              label={t(option.labelKey)}
              description={t(option.descriptionKey)}
              selected={control === option.value}
              disabled={saving}
              onPress={() => {
                if (saving) {
                  return false;
                }
                setDraftControl(option.value);
                setError(null);
                return true;
              }}
            />
          ))}
        </RowGroup>
      </View>

      <FormField
        key={`origins-${inputGeneration}`}
        ref={originsInputRef}
        label={t('organizationBrowserControl.originsLabel')}
        defaultValue={originsValue}
        onChangeText={value => {
          setOriginsText(value);
          if (error !== null) {
            setError(null);
          }
        }}
        multiline
        numberOfLines={4}
        textAlignVertical="top"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        className="min-h-32 leading-[1.25rem]"
        style={codeFieldTextStyle()}
        disabled={saving}
        error={error ?? undefined}
        placeholder={t('organizationBrowserControl.originsPlaceholder')}
      />
      <Text variant="muted" className="text-xs">
        {t('organizationBrowserControl.originsHelp')}
      </Text>

      <Button
        disabled={!dirty || saving}
        loading={saving}
        onPress={() => {
          void save();
        }}
      >
        <Text>
          {saving ? t('organizationBrowserControl.saving') : t('organizationBrowserControl.save')}
        </Text>
      </Button>
    </View>
  );
}

/**
 * The Browser Control surface, shared by the route and its development fixture.
 * Owners and admins choose the organization's browser automation policy and
 * allowed origins; members see the same denial the server would return.
 */
export function BrowserControlView({
  title,
  subtitle,
  backFallback,
  allowed,
  state,
  settings,
  onRetry,
  isRetrying = false,
  saving = false,
  onSave,
}: BrowserControlViewProps) {
  const { t } = useTranslation();

  if (!allowed) {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} backFallback={backFallback} />
        <PermissionDenied
          description={t('organizationBrowserControl.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  if (state === 'loading') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} backFallback={backFallback} />
        <View className="gap-4 px-4 pt-3">
          <Skeleton className="h-4 w-3/4 rounded" />
          <Skeleton className="h-4 w-32 rounded" />
          <Skeleton className="h-44 w-full rounded-lg" />
          <Skeleton className="h-4 w-28 rounded" />
          <Skeleton className="h-32 w-full rounded-md" />
          <Skeleton className="h-11 w-full rounded-md" />
        </View>
      </View>
    );
  }

  if (state === 'error') {
    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} subtitle={subtitle} backFallback={backFallback} />
        <QueryError
          className="bg-background"
          message={t('organizationBrowserControl.loadError')}
          onRetry={onRetry}
          isRetrying={isRetrying}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} subtitle={subtitle} backFallback={backFallback} />
      <TabScreenScrollView
        automaticallyAdjustKeyboardInsets
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <BrowserControlForm settings={settings} saving={saving} onSave={onSave} />
      </TabScreenScrollView>
    </View>
  );
}

/**
 * The organization's browser automation policy, natively: the same control mode
 * and allowed origins the web dashboard configures.
 */
export function OrganizationBrowserControlScreen() {
  const { t } = useTranslation();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const membership = useOrgWithMembers(organizationId);
  const allowed = canManageOrganization(role);
  const save = useSaveOrgBrowserControl(organizationId, isMoneyRole(role));

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t(TITLE_KEY)} reserveSubtitle={isResolving} />;
  }

  return (
    <BrowserControlView
      title={t(TITLE_KEY)}
      subtitle={org.organizationName}
      backFallback={ORGANIZATION_HUB_PATH}
      allowed={allowed}
      state={viewStateFor(membership.data != null, membership.isError)}
      settings={membership.data?.settings}
      onRetry={() => void membership.refetch()}
      isRetrying={membership.isFetching}
      saving={save.isPending}
      onSave={async input => {
        await save.mutateAsync({
          organizationId,
          browserControl: input.browserControl,
          browserAllowedOrigins: input.browserAllowedOrigins,
        });
      }}
    />
  );
}
