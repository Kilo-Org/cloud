import { useMutation, useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { toast } from 'sonner-native';

import { SheetHeader } from '@/components/sheet-header';
import { RowChevron } from '@/components/ui/row-chevron';
import { SectionHeader } from '@/components/ui/section-header';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { openExternalUrl } from '@/lib/external-link';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { isCloudAgentSessionId } from '@/lib/session-compute-total';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import { SessionPageSheet } from './session-page-sheet';
import { SessionPreviewManualPortSection } from './session-preview-manual-port';
import {
  isManualPreviewUnavailable,
  previewOpenErrorMessage,
  type PreviewOpeningTarget,
  type PreviewState,
  type PreviewUnavailableStatus,
  selectPreviewState,
} from './session-preview-services-state';

/**
 * The sentence a sandbox state answers. A stopped, not-ready or unsupported
 * sandbox is not a failure the reader can retry their way out of, so each names
 * what is actually true instead of the shared failure copy.
 */
function sandboxStateMessage(status: PreviewUnavailableStatus): string {
  if (status === 'not_running') {
    return i18n.t('cloudAgent.preview.notRunning');
  }
  if (status === 'not_ready') {
    return i18n.t('cloudAgent.preview.notReady');
  }
  return i18n.t('cloudAgent.preview.unsupported');
}

type SessionPreviewRowProps = {
  /** The viewed session's Cloud Agent id; only a `workspace_` id has a preview. */
  cloudAgentSessionId?: string | null;
  /** Set for an organization-owned session, which previews through its own router. */
  organizationId?: string;
};

/**
 * Session-level entry to the sandbox's listening services. A legacy `agent_*`
 * session has no preview at all (the control plane would only answer 404), so
 * the row is absent rather than disabled.
 */
export function SessionPreviewRow({
  cloudAgentSessionId,
  organizationId,
}: Readonly<SessionPreviewRowProps>) {
  const { t } = useTranslation();
  const [visible, setVisible] = useState(false);
  if (!isCloudAgentSessionId(cloudAgentSessionId)) {
    return null;
  }
  const label = t('cloudAgent.preview.title');
  return (
    <>
      <Pressable
        onPress={() => {
          setVisible(true);
        }}
        accessibilityRole="button"
        accessibilityLabel={label}
        className={cn(
          ROW_TARGET_CLASS,
          'flex-row items-center justify-between gap-3 active:opacity-70'
        )}
        testID="session-context-sheet-preview"
      >
        <Text className="text-base font-medium text-foreground">{label}</Text>
        <RowChevron />
      </Pressable>
      <SessionPreviewSheet
        visible={visible}
        onClose={() => {
          setVisible(false);
        }}
        cloudAgentSessionId={cloudAgentSessionId}
        organizationId={organizationId}
      />
    </>
  );
}

type SessionPreviewSheetProps = {
  visible: boolean;
  onClose: () => void;
  cloudAgentSessionId: `workspace_${string}`;
  organizationId: string | undefined;
};

/**
 * The services the session's sandbox is listening on. Opening one mints a
 * short-lived preview URL and hands it to the in-app browser, so the browser
 * never carries the user's session credential.
 *
 * A scan that fails is reported with a retry; a sandbox that is stopped, not
 * ready, or not supported answers its own sentence, because none of those is a
 * failure the user can retry their way out of.
 */
function SessionPreviewSheet({
  visible,
  onClose,
  cloudAgentSessionId,
  organizationId,
}: Readonly<SessionPreviewSheetProps>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const trpc = useTRPC();
  const [opening, setOpening] = useState<PreviewOpeningTarget>(null);

  const personal = useQuery(
    trpc.cloudAgentNext.listPreviewServices.queryOptions(
      { cloudAgentSessionId },
      { enabled: visible && organizationId === undefined, retry: false }
    )
  );
  const organization = useQuery(
    trpc.organizations.cloudAgentNext.listPreviewServices.queryOptions(
      { organizationId: organizationId ?? '', cloudAgentSessionId },
      { enabled: visible && organizationId !== undefined, retry: false }
    )
  );
  const services = organizationId === undefined ? personal : organization;
  const state = selectPreviewState(services);

  const personalPreview = useMutation(
    trpc.cloudAgentNext.createPreview.mutationOptions({
      onError: error => {
        toast.error(previewOpenErrorMessage(error));
      },
    })
  );
  const organizationPreview = useMutation(
    trpc.organizations.cloudAgentNext.createPreview.mutationOptions({
      onError: error => {
        toast.error(previewOpenErrorMessage(error));
      },
    })
  );

  const openPort = async (port: number, label: string, source: 'service' | 'manual') => {
    setOpening({ source, port });
    try {
      const result =
        organizationId === undefined
          ? await personalPreview.mutateAsync({ cloudAgentSessionId, port })
          : await organizationPreview.mutateAsync({ organizationId, cloudAgentSessionId, port });
      await openExternalUrl(result.url, { label, retryOnError: true });
    } catch {
      // The mutation's onError already surfaced the reason with the same toast.
    } finally {
      setOpening(null);
    }
  };

  const refetch = () => {
    void services.refetch();
  };

  return (
    <SessionPageSheet visible={visible} onClose={onClose} dismissible>
      <SheetHeader
        title={t('cloudAgent.preview.title')}
        onDone={onClose}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-6')}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <SessionPreviewSheetBody
          state={state}
          opening={opening}
          onOpenPort={(port, label, source) => {
            void openPort(port, label, source);
          }}
          onRefresh={refetch}
        />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
    </SessionPageSheet>
  );
}

type SessionPreviewSheetBodyProps = {
  state: PreviewState;
  opening: PreviewOpeningTarget;
  onOpenPort: (port: number, label: string, source: 'service' | 'manual') => void;
  onRefresh: () => void;
  /** Initial content for the development-only fixture states. */
  manualInitialPort?: string;
  manualInitialError?: string | null;
};

/**
 * The sheet's scrolling body: the discovered services and the manual port
 * fallback. Shared with the development-only fixture so every state the sheet
 * paints stays inspectable without a backend.
 */
export function SessionPreviewSheetBody({
  state,
  opening,
  onOpenPort,
  onRefresh,
  manualInitialPort,
  manualInitialError,
}: Readonly<SessionPreviewSheetBodyProps>) {
  const { t } = useTranslation();
  const openingAny = opening !== null;

  let body: ReactNode = null;
  if (state.kind === 'loading') {
    body = (
      <View className="min-h-36 flex-row items-center justify-center gap-2">
        <ActivityIndicator />
        <Text className="text-sm text-muted-foreground">{t('common.loading')}</Text>
      </View>
    );
  } else if (state.kind === 'failed') {
    body = (
      <StateBlock
        message={t('cloudAgent.preview.failed')}
        actionLabel={t('common.retry')}
        onAction={onRefresh}
      />
    );
  } else if (state.kind === 'unavailable') {
    body = (
      <StateBlock
        message={sandboxStateMessage(state.status)}
        actionLabel={t('common.refresh')}
        onAction={onRefresh}
      />
    );
  } else if (state.kind === 'empty') {
    body = (
      <StateBlock
        message={t('cloudAgent.preview.empty')}
        actionLabel={t('common.refresh')}
        onAction={onRefresh}
      />
    );
  } else {
    body = (
      <View className="gap-2">
        {state.services.map(service => (
          <Pressable
            key={service.port}
            onPress={() => {
              onOpenPort(service.port, service.name, 'service');
            }}
            disabled={openingAny}
            accessibilityRole="button"
            accessibilityLabel={t('cloudAgent.preview.openService', {
              name: service.name,
              port: service.port,
            })}
            className="min-h-14 flex-row items-center gap-3 rounded-md border border-border px-3 py-3 active:opacity-70"
          >
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
                {service.name}
              </Text>
              {service.description ? (
                <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                  {service.description}
                </Text>
              ) : null}
              <Text variant="mono" className="text-xs text-muted-foreground">
                {t('cloudAgent.preview.portLabel', { port: service.port })}
              </Text>
            </View>
            {opening !== null && opening.source === 'service' && opening.port === service.port ? (
              <ActivityIndicator />
            ) : (
              <RowChevron />
            )}
          </Pressable>
        ))}
      </View>
    );
  }

  return (
    <>
      <View>
        <SectionHeader
          label={t('cloudAgent.preview.listeningServices')}
          actionLabel={t('common.refresh')}
          onActionPress={onRefresh}
          // A port being opened keeps the action in place and inert instead
          // of removing it, so the label row never reflows mid-open.
          actionDisabled={openingAny}
          actionTestID="session-preview-refresh"
        />
        <View className="pt-2">{body}</View>
      </View>
      <View className="border-t-[0.5px] border-hair-soft pt-3">
        <SessionPreviewManualPortSection
          disabled={isManualPreviewUnavailable(state) || openingAny}
          opening={opening?.source === 'manual'}
          onOpenPort={(port, label) => {
            onOpenPort(port, label, 'manual');
          }}
          initialPort={manualInitialPort}
          initialError={manualInitialError}
        />
      </View>
    </>
  );
}

function StateBlock({
  message,
  actionLabel,
  onAction,
}: Readonly<{ message: string; actionLabel: string; onAction: () => void }>) {
  return (
    <View className="gap-3 rounded-md border border-border p-4">
      <Text className="text-sm text-muted-foreground">{message}</Text>
      <Pressable
        onPress={onAction}
        accessibilityRole="button"
        accessibilityLabel={actionLabel}
        className={cn(ROW_TARGET_CLASS, 'justify-center active:opacity-70')}
      >
        <Text className="text-sm font-medium text-primary">{actionLabel}</Text>
      </Pressable>
    </View>
  );
}
