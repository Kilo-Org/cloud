import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { personalSessionDiffQuery } from '@/lib/session-ingest-diff';

export function PersonalSessionChangesAction({
  sessionId,
  revalidationKey,
  onViewChanges,
}: Readonly<{
  sessionId: string;
  revalidationKey?: string;
  onViewChanges: (sessionId: string) => void;
}>) {
  const { t } = useTranslation();
  const { utsUserId } = useAuth();
  const queryClient = useQueryClient();
  const { data, isSuccess, refetch } = useQuery({
    ...personalSessionDiffQuery(utsUserId, sessionId),
    enabled: false,
  });
  const validationKey = `${utsUserId ?? ''}:${currentAuthEpoch()}:${sessionId}:${revalidationKey ?? ''}`;
  const [gate, setGate] = useState({ key: validationKey, validated: false });
  if (gate.key !== validationKey) {
    setGate({ key: validationKey, validated: false });
  }
  useEffect(() => {
    if (!utsUserId) {
      return undefined;
    }
    const { queryKey } = personalSessionDiffQuery(utsUserId, sessionId);
    const lifetime = new AbortController();
    void (async () => {
      try {
        await queryClient.cancelQueries({ queryKey, exact: true });
        if (lifetime.signal.aborted) {
          return;
        }
        const result = await refetch();
        if (!lifetime.signal.aborted && result.isSuccess) {
          setGate(previous =>
            previous.key === validationKey ? { key: validationKey, validated: true } : previous
          );
        }
      } catch {
        return;
      }
    })();
    return () => lifetime.abort();
  }, [utsUserId, sessionId, queryClient, refetch, validationKey]);

  const validated = gate.key === validationKey && gate.validated;
  if (!utsUserId || !validated || !isSuccess || data.kind === 'unavailable') {
    return null;
  }
  return (
    <Button
      variant="outline"
      testID="native-remote-view-changes"
      onPress={() => {
        onViewChanges(sessionId);
      }}
    >
      <Text>{t('agentChat.sessionChanges.viewChanges')}</Text>
    </Button>
  );
}
