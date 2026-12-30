import { type TerminalViewHandle } from '../../../../modules/kilo-ssh/src';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';

import {
  namedSessionTitle,
  useUserSessionTitlesRevision,
} from '@/components/agents/session-detail-rename-state';
import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { SnippetsSheet } from '@/components/ssh/snippets/snippets-sheet';
import { SshSessionNotice } from '@/components/ssh/session/ssh-session-notice';
import { TerminalKeyBar } from '@/components/ssh/session/terminal-key-bar';
import { blurShell, sendToShell } from '@/components/ssh/session/terminal-input';
import { useTerminalPaste } from '@/components/ssh/session/terminal-paste';
import { TerminalSurface } from '@/components/ssh/session/terminal-surface';
import { Button } from '@/components/ui/button';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import { RefreshCw, Terminal, WifiOff } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import {
  type CachedActiveSessionsData,
  CLOUD_AGENT_CONNECTION_ID,
} from '@/lib/active-sessions-live';
import { useActiveSessions } from '@/lib/active-sessions-query';
import { openExternalUrl } from '@/lib/external-link';
import { useTerminalFontSize } from '@/lib/hooks/use-terminal-font-size';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { type TerminalFailureReason } from '@/lib/ssh/cloud-agent/terminal-connection';
import { useSandboxTerminal } from '@/lib/ssh/cloud-agent/use-sandbox-terminal';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { useOrganization } from '@/lib/organization-context';
import { SSH_HOSTS_ROUTE, SSH_SNIPPETS_ROUTE } from '@/lib/ssh/routes';
import { type SshSnippet } from '@/lib/ssh/snippets';

type SandboxTerminalScreenProps = Readonly<{
  cloudAgentSessionId: string;
  organizationId?: string;
  /** The session's title; the shell's own title replaces it when it reports one. */
  sessionTitle?: string;
}>;

/**
 * A terminal in a Cloud Agent sandbox: the Worker's pty over a JavaScript
 * socket, drawn by the native view the SSH sessions use. The screen owns the
 * four ways a terminal can end — a retryable reconnect, a sleeping sandbox, a
 * shell that exited, and a refusal — and leaves the pty's own lifecycle to the
 * connection.
 */
export function SandboxTerminalScreen({
  cloudAgentSessionId,
  organizationId,
  sessionTitle,
}: SandboxTerminalScreenProps) {
  const { t } = useTranslation();
  const titlesRevision = useUserSessionTitlesRevision();
  const router = useRouter();
  const stackSafeRouter = useStackSafeReplace();
  const colors = useThemeColors();
  const { fontSize, setFontSize } = useTerminalFontSize();
  const { organizationId: selectedOrganizationId } = useOrganization();
  // Match the selected context's cache, which is the scope the app-level live
  // sync attaches to, so the header follows socket updates and floor polls. A
  // route opened outside that context falls back to its route props below.
  const selectLiveSession = useCallback(
    (data: CachedActiveSessionsData) =>
      data.sessions.find(
        session =>
          session.connectionId === CLOUD_AGENT_CONNECTION_ID &&
          session.cloudAgentSessionId === cloudAgentSessionId
      ),
    [cloudAgentSessionId]
  );
  const activeSessions = useActiveSessions({
    organizationId: selectedOrganizationId,
    select: selectLiveSession,
  });
  const liveSession = activeSessions.data;
  // A live row is authoritative for both scope and name. The route props stay
  // accepted as fallbacks for deep links and sessions that have ended.
  const effectiveOrganizationId = liveSession
    ? (liveSession.organizationId ?? undefined)
    : organizationId;
  const title = useMemo(
    () =>
      liveSession
        ? (namedSessionTitle(liveSession.title, liveSession.id) ?? t('ssh.sandboxes.unnamed'))
        : (sessionTitle ?? t('ssh.sandboxes.unnamed')),
    // eslint-disable-next-line react/exhaustive-deps -- the titles revision is a real input: `namedSessionTitle` reads the recorded-titles store, so the header must re-derive when it ticks.
    [liveSession, sessionTitle, t, titlesRevision]
  );
  const { sourceId, state, retry } = useSandboxTerminal({
    cloudAgentSessionId,
    organizationId: effectiveOrganizationId,
  });
  const terminalRef = useRef<TerminalViewHandle>(null);
  const [shellTitle, setShellTitle] = useState<string | null>(null);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const paste = useTerminalPaste(terminalRef);

  // A reconnect keeps the buffer and puts its status in the strip above, where
  // the keyboard would only cover it.
  useEffect(() => {
    if (state.kind === 'reconnecting' || state.kind === 'stopped') {
      void blurShell(terminalRef.current);
    }
  }, [state.kind]);

  async function sendSnippet(snippet: SshSnippet) {
    setSnippetsOpen(false);
    const terminal = terminalRef.current;
    await sendToShell(terminal, snippet.command);
    if (snippet.appendNewline) {
      await sendToShell(terminal, '\r');
    }
  }

  const terminalArea =
    sourceId === null ? null : (
      <TerminalSurface
        handleRef={terminalRef}
        sourceId={sourceId}
        autoFocus
        fontSize={fontSize}
        onLinkPress={url => {
          void openExternalUrl(url);
        }}
        onTitleChange={setShellTitle}
        onFontSizeChange={setFontSize}
        onPasteRequest={() => {
          void paste.pasteFromClipboard();
        }}
      />
    );

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={title}
        subtitle={shellTitle ?? t('ssh.sandbox.subtitle')}
        backFallback={SSH_HOSTS_ROUTE}
      />

      {state.kind === 'connecting' ? (
        <SshSessionNotice
          tone="warn"
          icon={Terminal}
          title={t('ssh.sandbox.connectingTitle')}
          message={t('ssh.sandbox.connectingMessage')}
        />
      ) : null}

      {state.kind === 'reconnecting' ? (
        <SshSessionNotice
          tone="warn"
          icon={WifiOff}
          title={t('ssh.session.reconnectingTitle', { attempt: state.attempt })}
          message={t('ssh.sandbox.reconnectingMessage')}
          action={
            <Button variant="outline" size="sm" className="self-start" onPress={retry}>
              <RefreshCw size={14} color={colors.foreground} />
              <Text>{t('ssh.session.retryNow')}</Text>
            </Button>
          }
        />
      ) : null}

      {state.kind === 'stopped' ? (
        <SshSessionNotice
          tone="warn"
          icon={Terminal}
          title={t('ssh.sandbox.stoppedTitle')}
          message={t('ssh.sandbox.stoppedMessage')}
          action={
            <Button variant="outline" size="sm" className="self-start" onPress={retry}>
              <RefreshCw size={14} color={colors.foreground} />
              <Text>{t('common.retry')}</Text>
            </Button>
          }
        />
      ) : null}

      {state.kind === 'exited' ? (
        <SshSessionNotice
          tone="warn"
          icon={Terminal}
          title={t('common.sessionExited')}
          message={t('ssh.sandbox.exitedMessage')}
          action={
            <Button variant="outline" size="sm" className="self-start" onPress={retry}>
              <RefreshCw size={14} color={colors.foreground} />
              <Text>{t('ssh.sandbox.newTerminal')}</Text>
            </Button>
          }
        />
      ) : null}

      {state.kind === 'failed' ? (
        <EmptyState
          icon={Terminal}
          title={t(FAILURE_COPY[state.reason].title)}
          description={t(FAILURE_COPY[state.reason].message)}
          action={
            <StateAction
              label={t('ssh.session.backToHosts')}
              icon={DirectionalArrowLeft}
              emphasis="quiet"
              onPress={() => {
                stackSafeRouter.replace(SSH_HOSTS_ROUTE);
              }}
            />
          }
        />
      ) : (
        <KeyboardAvoidingView className="flex-1" behavior="padding">
          <View className="flex-1 bg-background">{terminalArea}</View>
          <TerminalKeyBar
            disabled={state.kind !== 'connected'}
            onSend={text => {
              void sendToShell(terminalRef.current, text);
            }}
            onPaste={() => {
              void paste.pasteFromClipboard();
            }}
            onSnippets={() => {
              setSnippetsOpen(true);
            }}
            onHideKeyboard={() => {
              void blurShell(terminalRef.current);
            }}
          />
        </KeyboardAvoidingView>
      )}

      {paste.sheet}

      <SnippetsSheet
        visible={snippetsOpen}
        hostId={null}
        onSelect={snippet => {
          void sendSnippet(snippet);
        }}
        onManage={() => {
          setSnippetsOpen(false);
          router.push(SSH_SNIPPETS_ROUTE);
        }}
        onClose={() => {
          setSnippetsOpen(false);
        }}
      />
    </View>
  );
}

/**
 * The copy a refusal reads as. A reason is one of the four the connection can
 * report, and each is final: none of them is retried from this screen.
 */
const FAILURE_COPY = {
  'not-found': {
    title: 'common.notFound',
    message: 'ssh.sandbox.notFoundMessage',
  },
  forbidden: {
    title: 'common.accessDenied',
    message: 'ssh.sandbox.forbiddenMessage',
  },
  unavailable: {
    title: 'ssh.sandbox.unavailableTitle',
    message: 'ssh.sandbox.unavailableMessage',
  },
  disconnected: {
    title: 'ssh.sandbox.disconnectedTitle',
    message: 'ssh.sandbox.disconnectedMessage',
  },
} satisfies Record<TerminalFailureReason, { title: string; message: string }>;
