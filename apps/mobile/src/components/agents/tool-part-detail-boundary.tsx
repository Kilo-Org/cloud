import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import {
  readToolDetailMarker,
  type ToolDetailMarker,
  UNSCOPED_TOOL_DETAIL_QUERY_KEY,
} from '@kilocode/cloud-agent-sdk/tool-part-detail';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { trpcClient } from '@/lib/trpc';

import { useToolDetailScope } from './tool-detail-scope-context';
import {
  deriveToolDetailView,
  isTerminalToolDetailError,
  removeToolDetailQueries,
  shouldRetryToolDetail,
  toolDetailQueryKey,
  type ToolDetailState,
} from './tool-part-detail-state';

type ToolDetailContextValue = {
  marker: ToolDetailMarker;
  state: ToolDetailState;
  retry: () => void;
};

/** The preview state of the enclosing tool part, or null for complete data. */
const ToolDetailContext = createContext<ToolDetailContextValue | null>(null);

function useToolDetail(): ToolDetailContextValue | null {
  return useContext(ToolDetailContext);
}

/**
 * Renders a tool part, replacing a bounded preview with its complete stored
 * call once the sheet is visible. Closed previews never fetch, and complete
 * parts never mount the loader.
 */
export function ToolPartDetailBoundary({
  part,
  visible = true,
  untrusted = false,
  children,
}: {
  part: ToolPart;
  visible?: boolean;
  untrusted?: boolean;
  children: (part: ToolPart) => ReactNode;
}) {
  const marker = useMemo(() => readToolDetailMarker(part), [part]);
  if (marker === undefined) {
    return children(part);
  }
  return (
    <PreviewPartDetailLoader preview={part} marker={marker} visible={visible} untrusted={untrusted}>
      {children}
    </PreviewPartDetailLoader>
  );
}

function PreviewPartDetailLoader({
  preview,
  marker,
  visible,
  untrusted,
  children,
}: {
  preview: ToolPart;
  marker: ToolDetailMarker;
  visible: boolean;
  untrusted: boolean;
  children: (part: ToolPart) => ReactNode;
}) {
  const scope = useToolDetailScope();
  const queryClient = useQueryClient();
  const [opened, setOpened] = useState(visible);
  useEffect(() => {
    if (visible) {
      setOpened(true);
    }
  }, [visible]);
  const requested = opened || visible;
  const enabled = visible && scope !== null && !untrusted;
  const query = useQuery({
    queryKey: scope
      ? toolDetailQueryKey(scope, preview, marker.revision)
      : UNSCOPED_TOOL_DETAIL_QUERY_KEY,
    queryFn: async () => {
      if (!scope) {
        throw new Error('Tool detail scope is missing');
      }
      const input = {
        sessionId: scope.cloudAgentSessionId,
        kiloSessionId: preview.sessionID,
        messageId: preview.messageID,
        partId: preview.id,
        callId: preview.callID,
      };
      try {
        return scope.organizationId
          ? await trpcClient.organizations.cloudAgentNext.getSessionToolPartDetail.query({
              ...input,
              organizationId: scope.organizationId,
            })
          : await trpcClient.cloudAgentNext.getSessionToolPartDetail.query(input);
      } catch (error) {
        // A denied or missing session retires every detail fetched for it.
        if (isTerminalToolDetailError(error)) {
          removeToolDetailQueries(queryClient, preview.sessionID, 'inactive');
        }
        throw error;
      }
    },
    enabled,
    staleTime: Infinity,
    gcTime: 5 * 60_000,
    retry: shouldRetryToolDetail,
  });
  const scoped = scope !== null && !untrusted;
  const { status, data, error } = query;
  const view = useMemo(
    () =>
      deriveToolDetailView({
        preview,
        revision: marker.revision,
        requested,
        scoped,
        query: { status, data, error },
      }),
    [preview, marker.revision, requested, scoped, status, data, error]
  );
  const { refetch } = query;
  const retry = useCallback(() => {
    void refetch();
  }, [refetch]);
  const value = useMemo(() => ({ marker, state: view.state, retry }), [marker, view.state, retry]);
  return (
    <ToolDetailContext.Provider value={value}>{children(view.part)}</ToolDetailContext.Provider>
  );
}

/** Shown inside an expanded preview until its complete call is available. */
export function ToolDetailNotice() {
  const detail = useToolDetail();
  const { t } = useTranslation();
  if (!detail) {
    return null;
  }
  const { state, retry } = detail;
  return (
    <View className="min-h-9 flex-row items-center gap-3">
      {state.status === 'loading' ? (
        <>
          <ActivityIndicator size="small" />
          <AccessibleStatus
            tone="status"
            className="min-w-0 flex-1 text-sm leading-[1.25rem]"
            message={t('agentChat.partDetail.loadingFullOutput')}
          />
        </>
      ) : null}
      {state.status === 'unavailable' || state.status === 'error' ? (
        <>
          <AccessibleStatus
            tone="status"
            className="min-w-0 flex-1 text-sm leading-[1.25rem]"
            message={state.message}
          />
          {state.status === 'error' ? (
            <Button variant="outline" size="sm" onPress={retry}>
              <Text>{t('common.retry')}</Text>
            </Button>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
