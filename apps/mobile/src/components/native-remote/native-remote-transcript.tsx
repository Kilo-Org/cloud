import { useRef, useState } from 'react';
import { type TextInput, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { displaySafeText } from '@kilocode/app-shared/display-text';
import { UnreadableRequestNotices } from '@/components/agents/unreadable-request-notices';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { Skeleton } from '@/components/ui/skeleton';
import { formatNumber } from '@/lib/format';
import { isolateBidiText, isolateLtrBidiText } from '@/lib/bidi';
import { transcriptText } from '@/lib/native-remote/projections';
import { type NativeRemoteSession } from '@/lib/native-remote/use-native-session';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';
import { NativeRemoteQuestion } from './native-remote-question';
import { NativeRemoteMessages } from './native-remote-lists';
import { PersonalSessionChangesAction } from './personal-session-changes-action';

const connectionKeys = {
  connecting: 'common.starting',
  connected: 'common.connected',
  disconnected: 'common.notConnected',
} as const;
const commandKeys = {
  queued: 'common.queued',
  delivered: 'nativeRemote.delivered',
  expired: 'nativeRemote.expired',
} as const;

export function NativeRemoteTranscript({
  sessionID,
  remote,
  diffRefresh = 0,
  onViewChanges,
}: {
  sessionID: string;
  remote: NativeRemoteSession;
  diffRefresh?: number;
  onViewChanges?: (sessionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const { state, conversation, pending, canControl } = remote;
  const commandStatus = state?.commands[remote.commandID];
  const loading = !state || conversation?.loading;
  return (
    <View className="gap-3 border-t-[0.5px] border-hair-soft pt-4">
      <Text accessibilityRole="header" selectable className="font-mono text-sm">
        {sessionID}
      </Text>
      {onViewChanges ? (
        <PersonalSessionChangesAction
          sessionId={sessionID}
          revalidationKey={`${diffRefresh}:${state?.snapshot?.revision ?? ''}:${state?.snapshot?.position ?? ''}:${state?.session?.time.updated ?? ''}:${state?.messages.length ?? ''}`}
          onViewChanges={onViewChanges}
        />
      ) : null}
      <Text accessibilityLiveRegion="polite" variant="muted">
        {t('nativeRemote.status', {
          connection: t(connectionKeys[state?.connection ?? 'connecting']),
          runner: state?.runnerConnected ? t('common.online') : t('chat.botStatus.offline'),
        })}
      </Text>
      {loading && <Skeleton className="h-80 rounded-md" />}
      {!loading && conversation && conversation.recoveryGaps > 0 ? (
        <View className="gap-2 rounded-lg border border-border p-3">
          <Text accessibilityRole="alert">
            {t('nativeRemote.recoveryGaps', {
              count: conversation.recoveryGaps,
              displayCount: formatNumber(conversation.recoveryGaps, i18n.language),
            })}
          </Text>
          {/* Recovery reads the snapshot over the live socket; the runner's
              restart does not take it down, so this is a connection guard. */}
          <Button
            variant="outline"
            disabled={state.connection !== 'connected'}
            onPress={() => void remote.recover()}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        </View>
      ) : null}
      {!loading &&
        conversation?.session &&
        (conversation.messages.length > 0 || conversation.incompleteMessageIDs.length === 0) && (
          <NativeRemoteMessages messages={conversation.messages} />
        )}
      {/* No consent card and no answer card for these: the app never read the
          request's scope or its questions, so offering allow/deny or a choice
          would decide something nobody parsed. The notices point the user at
          the CLI, which can still answer them. One host covers both so the iOS
          announcement is read once instead of twice. The screen already pads
          this column, so the notices drop their own margin. */}
      <UnreadableRequestNotices
        hasPermissions={pending.unreadablePermissions.length > 0}
        hasQuestions={pending.unreadableQuestions.length > 0}
        inset={false}
      />
      {pending.permissions.map(permission => (
        <View key={permission.id} className="gap-2 rounded-lg border border-border p-3">
          <Text>{isolateLtrBidiText(displaySafeText(permission.action))}</Text>
          <View className="gap-1">
            {permission.resources.map((resource, index) => (
              <Text key={index} selectable>
                {'• '}
                {isolateLtrBidiText(displaySafeText(resource))}
              </Text>
            ))}
          </View>
          {permission.message ? (
            // The message is prose, so it keeps the direction of its own first
            // strong character; the action and resources are machine values and
            // stay pinned left to right.
            <Text>{isolateBidiText(displaySafeText(permission.message))}</Text>
          ) : null}
          <View className="flex-row flex-wrap gap-2">
            <Button
              disabled={!canControl}
              onPress={() =>
                void remote.run(connection => connection.respondPermission(permission.id, 'once'))
              }
            >
              <Text>{t('agentChat.permissionCard.allowOnce')}</Text>
            </Button>
            <Button
              variant="outline"
              disabled={!canControl}
              onPress={() =>
                void remote.run(connection => connection.respondPermission(permission.id, 'always'))
              }
            >
              <Text>{t('agentChat.permissionCard.alwaysAllow')}</Text>
            </Button>
            <Button
              variant="outline"
              disabled={!canControl}
              onPress={() =>
                void remote.run(connection => connection.respondPermission(permission.id, 'reject'))
              }
            >
              <Text>{t('agentChat.permissionCard.deny')}</Text>
            </Button>
          </View>
        </View>
      ))}
      {pending.questions.map(question => (
        <NativeRemoteQuestion
          key={`${question.id}:${JSON.stringify(question.fields)}`}
          question={question}
          disabled={!canControl}
          reply={answers =>
            void remote.run(connection => connection.replyQuestion(question.id, answers))
          }
          reject={() => void remote.run(connection => connection.rejectQuestion(question.id))}
        />
      ))}
      <NativeRemoteComposer remote={remote} />
      {remote.error || conversation?.error ? (
        <Text accessibilityRole="alert" className="text-destructive">
          {remote.error || conversation?.error}
        </Text>
      ) : null}
      {commandStatus ? (
        <Text accessibilityLiveRegion="polite">
          {t('nativeRemote.commandStatus', { status: t(commandKeys[commandStatus]) })}
        </Text>
      ) : null}
      {state?.events
        .filter(event => event.type === 'command.outcome')
        .map(event => (
          <Text key={event.seq} selectable variant="caption">
            {transcriptText(event.body)}
          </Text>
        ))}
    </View>
  );
}

function NativeRemoteComposer({ remote }: { remote: NativeRemoteSession }) {
  const { t } = useTranslation();
  const prompt = useRef('');
  const input = useRef<TextInput>(null);
  const [hasText, setHasText] = useState(false);
  const [queue, setQueue] = useState(false);
  async function submit() {
    const submitted = prompt.current;
    if (!submitted.trim()) {
      return;
    }
    const sent = await remote.send(submitted, queue);
    // Do not erase typing that happened while the command was being admitted.
    if (sent && prompt.current === submitted) {
      prompt.current = '';
      input.current?.clear();
      setHasText(false);
    }
  }
  return (
    <View className="gap-3">
      <Input
        ref={input}
        accessibilityLabel={t('nativeRemote.prompt')}
        placeholder={t('nativeRemote.prompt')}
        defaultValue=""
        multiline
        // Submit clears this field once the send confirms, so Android keeps
        // the framework suggestion popup off — it crashes against rewritten
        // text (see REWRITTEN_INPUT_AUTO_CORRECT).
        autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
        className="min-h-24 rounded-md border border-input bg-background leading-tight"
        autoCapitalize="sentences"
        onChangeText={text => {
          prompt.current = text;
          setHasText(Boolean(text.trim()));
        }}
      />
      <View className="flex-row items-center justify-between gap-3">
        <Text className="min-w-0 flex-1">{t('nativeRemote.queueIfOffline')}</Text>
        {renderRowTrailing({
          kind: 'switch',
          accessibilityLabel: t('nativeRemote.queueIfOffline'),
          value: queue,
          onValueChange: setQueue,
        })}
      </View>
      <View className="flex-row flex-wrap gap-2">
        <Button
          disabled={!hasText || remote.busy}
          loading={remote.busy}
          onPress={() => void submit()}
        >
          <Text>{t('common.sendMessage')}</Text>
        </Button>
        <Button
          variant="outline"
          disabled={!remote.canControl}
          onPress={() => void remote.run(connection => connection.interrupt())}
        >
          <Text>{t('nativeRemote.abort')}</Text>
        </Button>
        <Button
          variant="outline"
          onPress={() => {
            remote.clear();
          }}
        >
          <Text>{t('nativeRemote.localClear')}</Text>
        </Button>
      </View>
    </View>
  );
}
