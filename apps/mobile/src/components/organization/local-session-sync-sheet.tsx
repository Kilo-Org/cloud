/* eslint-disable max-lines -- one sheet owns loading, error, switch, repair and save feedback states for one setting. */
import {
  type OrganizationLocalSessionSyncPolicy,
  resolveOrganizationLocalSessionSyncPolicy,
} from '@kilocode/app-shared/organizations';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useWindowDimensions, View } from 'react-native';

import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Info } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Sheet } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useUpdateOrgLocalSessionSync } from '@/lib/hooks/use-org-settings-queries';
import { useOrgWithMembers } from '@/lib/hooks/use-organization-queries';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS, SCREEN_SECTION_GAP_CLASS } from '@/lib/layout';
import { type SettingsSaveFailure } from '@/lib/organization/settings-save';
import { organizationErrorMessage } from '@/lib/server-error-copy';
import { type SurfaceFeedback } from '@/lib/surface-feedback';

/** The share of the window the scrolling body may fill before it scrolls inside the sheet. */
const SHEET_BODY_MAX_WINDOW_FRACTION = 0.82;
const SKELETON_PARAGRAPH_LINES = [0, 1, 2, 3] as const;

type LocalSessionSyncSaveStatus =
  | Readonly<{ kind: 'idle' }>
  | Readonly<{ kind: 'saving' }>
  | Readonly<{ kind: 'saved' }>
  | Readonly<{ kind: 'error'; message: string }>;
type LocalSessionSyncPhase =
  | Readonly<{ kind: 'loading' }>
  | Readonly<{ kind: 'error'; isRetrying: boolean; onRetry: () => void }>
  | Readonly<{
      kind: 'ready';
      localSessionSync: unknown;
      isTrialReadOnly: boolean;
      saveStatus: LocalSessionSyncSaveStatus;
      onPolicyChange: (policy: OrganizationLocalSessionSyncPolicy) => void;
    }>;

type LocalSessionSyncSheetViewProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  phase: LocalSessionSyncPhase;
}>;

function LocalSessionSyncReadyBody({
  localSessionSync,
  isTrialReadOnly,
  saveStatus,
  onPolicyChange,
}: Omit<Extract<LocalSessionSyncPhase, { kind: 'ready' }>, 'kind'>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const policy = resolveOrganizationLocalSessionSyncPolicy(localSessionSync);
  const unreadable = policy === null;
  const enabled = !unreadable && policy === 'allow';
  const controlsDisabled = isTrialReadOnly || saveStatus.kind === 'saving';

  let statusMessage: string | null = null;
  const statusTone: 'error' | 'status' = saveStatus.kind === 'error' ? 'error' : 'status';
  if (saveStatus.kind === 'saving') {
    statusMessage = t('organization.localSessionSync.saving');
  } else if (saveStatus.kind === 'saved') {
    statusMessage = t('organization.localSessionSync.saved');
  } else if (saveStatus.kind === 'error') {
    statusMessage = t('organization.localSessionSync.saveError', {
      message: saveStatus.message,
    });
  }

  return (
    <View className="gap-3">
      {unreadable ? (
        <View className="gap-3 rounded-lg border border-danger-tile-border bg-danger-tile-bg p-3">
          <Text className="text-sm font-medium text-foreground">
            {t('organization.localSessionSync.invalidTitle')}
          </Text>
          <Text className="text-xs text-muted-foreground">
            {t(
              isTrialReadOnly
                ? 'organization.localSessionSync.invalidMessageTrialReadonly'
                : 'organization.localSessionSync.invalidMessage'
            )}
          </Text>
          <View className="flex-row gap-3">
            <Button
              variant="outline"
              className="flex-1"
              disabled={controlsDisabled}
              onPress={() => {
                onPolicyChange('deny');
              }}
            >
              <Text>{t('organization.localSessionSync.keepOff')}</Text>
            </Button>
            <Button
              variant="default"
              className="flex-1"
              disabled={controlsDisabled}
              onPress={() => {
                onPolicyChange('allow');
              }}
            >
              <Text>{t('organization.localSessionSync.allow')}</Text>
            </Button>
          </View>
        </View>
      ) : null}
      <RowGroup>
        <PreferenceRow
          title={t('organization.localSessionSync.switchTitle')}
          subtitle={t('organization.localSessionSync.offDescription')}
          value={enabled}
          disabled={controlsDisabled || unreadable}
          mirrorSwitchInRtl
          onValueChange={checked => {
            onPolicyChange(checked ? 'allow' : 'deny');
          }}
        />
      </RowGroup>
      <Text variant="caption">{t('organization.localSessionSync.propagation')}</Text>
      {isTrialReadOnly && !unreadable ? (
        <View className="flex-row items-start gap-2.5 rounded-lg border border-info-tile-border bg-info-tile-bg px-3 py-2.5">
          <Info size={16} color={colors.mutedForeground} />
          <Text className="flex-1 text-sm text-foreground">
            {t('organization.localSessionSync.trialReadonly')}
          </Text>
        </View>
      ) : null}
      <View className="min-h-5 justify-center">
        <AccessibleStatus message={statusMessage} tone={statusTone} className="text-sm" />
      </View>
    </View>
  );
}

export function LocalSessionSyncSheetView({
  visible,
  onClose,
  phase,
}: LocalSessionSyncSheetViewProps) {
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const bodyMaxHeight =
    windowHeight > 0 ? Math.round(windowHeight * SHEET_BODY_MAX_WINDOW_FRACTION) : undefined;

  return (
    <Sheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('organization.localSessionSync.title')}
        variant="close"
        onDone={onClose}
        topInset="never"
        underHandle
        surfaceClassName="bg-card border-b-0"
      />
      <View className="h-px bg-border" />
      {phase.kind === 'error' ? (
        <QueryError
          className="flex-1 bg-card"
          onRetry={() => {
            phase.onRetry();
          }}
          isRetrying={phase.isRetrying}
        />
      ) : (
        <SheetScrollView
          className="bg-card"
          contentContainerClassName={SCREEN_BODY_CLASS}
          style={bodyMaxHeight === undefined ? undefined : { maxHeight: bodyMaxHeight }}
        >
          {phase.kind === 'loading' ? (
            <View className={SCREEN_SECTION_GAP_CLASS}>
              <RowGroup>
                <RowSkeleton lines={3} rowFrame trailing="switch" />
              </RowGroup>
              <View className="gap-2">
                {SKELETON_PARAGRAPH_LINES.map(line => (
                  <Skeleton key={line} className="h-4 w-full bg-muted-soft" />
                ))}
                <Skeleton className="h-4 w-2/3 bg-muted-soft" />
              </View>
              <View className="min-h-5" />
            </View>
          ) : (
            <LocalSessionSyncReadyBody
              localSessionSync={phase.localSessionSync}
              isTrialReadOnly={phase.isTrialReadOnly}
              saveStatus={phase.saveStatus}
              onPolicyChange={policy => {
                phase.onPolicyChange(policy);
              }}
            />
          )}
        </SheetScrollView>
      )}
    </Sheet>
  );
}

function saveStatusFor(feedback: SurfaceFeedback<SettingsSaveFailure>): LocalSessionSyncSaveStatus {
  if (feedback.status === 'pending') {
    return { kind: 'saving' };
  }
  if (feedback.status === 'succeeded') {
    return { kind: 'saved' };
  }
  if (feedback.status === 'failed') {
    return { kind: 'error', message: feedback.failure.message };
  }
  return { kind: 'idle' };
}

type LocalSessionSyncSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  organizationId: string;
  canManageBilling: boolean;
  isTrialReadOnly: boolean;
}>;
export function LocalSessionSyncSheet({
  visible,
  onClose,
  organizationId,
  canManageBilling,
  isTrialReadOnly,
}: LocalSessionSyncSheetProps) {
  const orgWithMembers = useOrgWithMembers(organizationId);
  const update = useUpdateOrgLocalSessionSync(organizationId, canManageBilling);
  const { feedback, begin, invalidateAll } = useSurfaceFeedback<SettingsSaveFailure>();
  const saveStatus = saveStatusFor(feedback);

  useEffect(() => {
    if (!visible) {
      invalidateAll();
    }
  }, [visible, invalidateAll]);

  useEffect(
    () => () => {
      invalidateAll();
    },
    [organizationId, invalidateAll]
  );

  const submitPolicy = (policy: OrganizationLocalSessionSyncPolicy) => {
    const attempt = begin();
    if (attempt === null) {
      return;
    }
    update.mutate(
      { organizationId, localSessionSync: policy },
      {
        onSuccess: () => {
          attempt.succeed();
        },
        onError: error => {
          attempt.fail({
            kind: 'save-failed',
            message: organizationErrorMessage(error, canManageBilling, 'absent'),
          });
        },
      }
    );
  };

  const phase = resolveLocalSessionSyncPhase({
    data: orgWithMembers.data,
    isError: orgWithMembers.isError,
    isFetching: orgWithMembers.isFetching,
    refetch: orgWithMembers.refetch,
    isTrialReadOnly,
    saveStatus,
    onPolicyChange: submitPolicy,
  });

  return <LocalSessionSyncSheetView visible={visible} onClose={onClose} phase={phase} />;
}

function resolveLocalSessionSyncPhase({
  data,
  isError,
  isFetching,
  refetch,
  isTrialReadOnly,
  saveStatus,
  onPolicyChange,
}: Readonly<{
  data: ReturnType<typeof useOrgWithMembers>['data'];
  isError: boolean;
  isFetching: boolean;
  refetch: ReturnType<typeof useOrgWithMembers>['refetch'];
  isTrialReadOnly: boolean;
  saveStatus: LocalSessionSyncSaveStatus;
  onPolicyChange: (policy: OrganizationLocalSessionSyncPolicy) => void;
}>): LocalSessionSyncPhase {
  if (data === undefined) {
    if (isError) {
      return {
        kind: 'error',
        isRetrying: isFetching,
        onRetry: () => {
          void refetch();
        },
      };
    }
    return { kind: 'loading' };
  }
  return {
    kind: 'ready',
    localSessionSync: data.settings.localSessionSync,
    isTrialReadOnly,
    saveStatus,
    onPolicyChange,
  };
}
