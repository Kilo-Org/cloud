import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { personalSessionDiffQuery } from '@/lib/session-ingest-diff';

export function PersonalSessionChangesAction({
  sessionId,
  onViewChanges,
}: Readonly<{ sessionId: string; onViewChanges: (sessionId: string) => void }>) {
  const { t } = useTranslation();
  const { utsUserId } = useAuth();
  const { data, isSuccess } = useQuery(personalSessionDiffQuery(utsUserId, sessionId));
  if (!utsUserId || !isSuccess || data.kind === 'unavailable') {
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
