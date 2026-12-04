import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { personalSessionDiffQuery, SessionDiffRetryableError } from '@/lib/session-ingest-diff';

const DIFF_READ_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000];

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal.reason);
  };
  const timer = setTimeout(() => {
    signal.removeEventListener('abort', onAbort);
    resolve(undefined);
  }, delayMs);
  signal.addEventListener('abort', onAbort, { once: true });
  return promise;
}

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
    retry: false,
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
    async function validate(attempt: number): Promise<void> {
      const delay = DIFF_READ_DELAYS_MS.at(attempt);
      if (delay === undefined) {
        return;
      }
      if (delay > 0) {
        await waitForRetry(delay, lifetime.signal);
      }
      lifetime.signal.throwIfAborted();
      await queryClient.cancelQueries({ queryKey, exact: true });
      lifetime.signal.throwIfAborted();
      const result = await refetch();
      if (lifetime.signal.aborted) {
        return;
      }
      if (!result.isSuccess) {
        if (result.error instanceof SessionDiffRetryableError) {
          return validate(attempt + 1);
        }
        return;
      }
      if (result.data.kind === 'unavailable') {
        return validate(attempt + 1);
      }
      setGate(previous =>
        previous.key === validationKey ? { key: validationKey, validated: true } : previous
      );
    }
    void (async () => {
      try {
        await validate(0);
      } catch {
        return;
      }
    })();
    return () => {
      lifetime.abort();
    };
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
