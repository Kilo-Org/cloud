import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner-native';

import { type ChatFlagName } from '@/lib/chat/chat-flag';
import { setChatFlag } from '@/lib/chat/registry';
import { type ChatPlace } from '@/lib/chat/scope';
import { snapshotOf, watchSettled } from '@/lib/chat/state';

export function useChatFlag(place: ChatPlace | null, sessionId: string, flagName: ChatFlagName) {
  const { t } = useTranslation();
  const flag = useSyncExternalStore(
    useCallback(listener => watchSettled(sessionId, listener), [sessionId]),
    useCallback(() => snapshotOf(sessionId)[flagName], [sessionId, flagName])
  );
  const setEnabled = useCallback(
    (next: boolean) => {
      void (async () => {
        try {
          await setChatFlag({ sessionId, place, flag: flagName, next });
        } catch (error) {
          toast.error(error instanceof Error ? error.message : t('common.somethingWentWrong'));
        }
      })();
    },
    [flagName, place, sessionId, t]
  );
  return { flag, setEnabled };
}
