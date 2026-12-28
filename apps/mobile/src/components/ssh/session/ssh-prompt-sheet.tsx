import { useRouter } from 'expo-router';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { PickerSheet } from '@/components/picker-sheet';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { Text } from '@/components/ui/text';
import {
  closeSession,
  decideHostKey,
  submitPassphrase,
  submitPassword,
  submitPrompts,
} from '@/lib/ssh/session/manager';
import { needsPrompt, type SshSessionPhase } from '@/lib/ssh/session/types';
import { useSshSession } from '@/lib/ssh/session/use-sessions';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';

/**
 * The questions a connection asks before it is live: an unknown host key, a
 * password the host does not store, a key's passphrase, and the server's own
 * keyboard-interactive rounds. They are one route because they are one place in
 * the connection, and only one of them can be waiting at a time.
 */
export function SshPromptSheet({ sessionId }: Readonly<{ sessionId: string }>) {
  const router = useRouter();
  const stackSafeRouter = useStackSafeReplace();
  const session = useSshSession(sessionId);
  const phase = session?.phase ?? null;
  const waiting = phase !== null && needsPrompt(phase);

  useEffect(() => {
    if (waiting) {
      return;
    }
    if (router.canGoBack()) {
      router.back();
      return;
    }
    stackSafeRouter.replace(SSH_HOSTS_ROUTE);
  }, [waiting, router, stackSafeRouter]);

  if (phase === null || !waiting) {
    return null;
  }
  switch (phase.kind) {
    case 'awaiting-host-key': {
      return <HostKeyForm sessionId={sessionId} phase={phase} />;
    }
    case 'awaiting-password':
    case 'awaiting-passphrase': {
      return (
        <SecretForm
          sessionId={sessionId}
          phase={phase}
          hostLabel={session?.label ?? ''}
          hopLabel={phase.kind === 'awaiting-password' ? phase.label : null}
        />
      );
    }
    case 'awaiting-prompts': {
      return (
        <PromptsForm
          sessionId={sessionId}
          phase={phase}
          hostTarget={session?.target ?? ''}
          hostLabel={session?.label ?? ''}
        />
      );
    }
    case 'connecting':
    case 'connected':
    case 'reconnecting':
    case 'closed': {
      return null;
    }
    default: {
      return null;
    }
  }
}

function HostKeyForm({
  sessionId,
  phase,
}: Readonly<{
  sessionId: string;
  phase: Extract<SshSessionPhase, { kind: 'awaiting-host-key' }>;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  const { hostKey } = phase;

  return (
    <PickerSheet
      topInset={headerTopInset}
      title={t('ssh.session.hostKeyTitle')}
      // The header carries no decision here: both answers are body buttons, so
      // a header submit, if one is ever rendered, refuses the key.
      onDone={() => {
        decideHostKey(sessionId, 'cancel');
      }}
      onCancel={() => {
        decideHostKey(sessionId, 'cancel');
      }}
      onHardwareBack={() => {
        decideHostKey(sessionId, 'cancel');
        return true;
      }}
    >
      <View className="gap-4 px-4 pt-2">
        <Text className="text-sm text-muted-foreground">
          {t('ssh.session.hostKeyBody', { pattern: hostKey.hostPattern })}
        </Text>
        <Card padding="none">
          <View className="gap-1 p-3">
            <Text className="text-xs text-muted-foreground">{hostKey.algorithm}</Text>
            <Text variant="mono" className="text-xs text-foreground">
              {hostKey.fingerprintSha256}
            </Text>
          </View>
        </Card>
        {/* The permanent choice is the primary one; trusting this key once is
            the smaller commitment and reads as the alternative. */}
        <Button
          className={STATE_ACTION_CLASS}
          onPress={() => {
            decideHostKey(sessionId, 'save');
          }}
        >
          <Text>{t('ssh.session.trustAndSave')}</Text>
        </Button>
        <Button
          variant="outline"
          className={STATE_ACTION_CLASS}
          onPress={() => {
            decideHostKey(sessionId, 'once');
          }}
        >
          <Text>{t('ssh.session.trustOnce')}</Text>
        </Button>
      </View>
    </PickerSheet>
  );
}

function SecretForm({
  sessionId,
  phase,
  hostLabel,
  hopLabel,
}: Readonly<{
  sessionId: string;
  /** The host the session is for: the sheet names it in its body copy. */
  hostLabel: string;
  /** The jump host that asked, when the target is reached through one. */
  hopLabel: string | null;
  phase: Extract<SshSessionPhase, { kind: 'awaiting-password' | 'awaiting-passphrase' }>;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  const value = useRef('');
  const password = phase.kind === 'awaiting-password';
  const title = password ? t('ssh.editor.password') : t('ssh.session.passphraseTitle');
  const label = password ? t('ssh.editor.password') : t('ssh.session.passphrase');

  function submit() {
    if (password) {
      submitPassword(sessionId, value.current);
      return;
    }
    submitPassphrase(sessionId, value.current);
  }

  function cancel() {
    void closeSession(sessionId);
  }

  return (
    <PickerSheet
      topInset={headerTopInset}
      title={title}
      doneLabel={password ? t('common.connect') : t('ssh.session.unlock')}
      onDone={submit}
      onCancel={cancel}
      onHardwareBack={() => {
        cancel();
        return true;
      }}
    >
      <View className="gap-4 px-4 pt-2">
        <Text className="text-sm text-muted-foreground">
          {password
            ? t('ssh.session.passwordBody', { label: hopLabel ?? hostLabel })
            : t('ssh.session.passphraseBody', { label: t('ssh.editor.privateKey') })}
        </Text>
        {phase.failed ? (
          <Text className="text-sm text-destructive">
            {password
              ? t('ssh.session.reason.authFailed')
              : t('ssh.session.reason.wrongPassphrase')}
          </Text>
        ) : null}
        <FormField
          label={label}
          autoFocus
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          onChangeText={next => {
            value.current = next;
          }}
        />
      </View>
    </PickerSheet>
  );
}

function PromptsForm({
  sessionId,
  phase,
  hostTarget,
  hostLabel,
}: Readonly<{
  sessionId: string;
  phase: Extract<SshSessionPhase, { kind: 'awaiting-prompts' }>;
  /** The session's client-verified `user@host:port`. */
  hostTarget: string;
  /** The stored host's label, used when no target is available. */
  hostLabel: string;
}>) {
  const { t } = useTranslation();
  const headerTopInset = useFormSheetHeaderTopInset();
  const answers = useRef<string[]>(phase.prompts.prompts.map(() => ''));
  const serverName = phase.prompts.name.trim();
  const serverInstructions = phase.prompts.instructions.trim();
  // The title is client chrome and never comes from the server. The eyebrow
  // names the hop the client actually connected to, so a prompt from a jump
  // host or a compromised target cannot masquerade as another server.
  const attribution = phase.prompts.hostTarget ?? (hostTarget || hostLabel);
  const hasServerContent = serverName.length > 0 || serverInstructions.length > 0;

  function submit() {
    submitPrompts(
      sessionId,
      phase.prompts.prompts.map((_, index) => answers.current[index] ?? '')
    );
  }

  function cancel() {
    submitPrompts(sessionId, null);
  }

  return (
    <PickerSheet
      topInset={headerTopInset}
      title={t('ssh.session.promptTitle')}
      eyebrow={attribution}
      doneLabel={t('ssh.session.promptsSubmit')}
      onDone={submit}
      onCancel={cancel}
      onHardwareBack={() => {
        cancel();
        return true;
      }}
    >
      <View className="gap-4 px-4 pt-2">
        {hasServerContent ? (
          <Card padding="none">
            <View className="gap-1 p-3">
              <Text variant="caption">{attribution}</Text>
              {serverName.length === 0 ? null : (
                <Text className="text-sm font-medium">{serverName}</Text>
              )}
              {serverInstructions.length === 0 ? null : (
                <Text className="text-sm text-muted-foreground">{serverInstructions}</Text>
              )}
            </View>
          </Card>
        ) : null}
        {phase.prompts.prompts.map((prompt, index) => {
          const label =
            prompt.text.trim().replace(/:$/, '') ||
            t('ssh.session.promptLabel', { index: index + 1 });
          return (
            <FormField
              key={`${prompt.text}-${index}`}
              label={label}
              autoFocus={index === 0}
              secureTextEntry={!prompt.echo}
              {...(prompt.echo
                ? { textContentType: 'oneTimeCode' as const, autoComplete: 'sms-otp' as const }
                : {})}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              onChangeText={next => {
                answers.current[index] = next;
              }}
            />
          );
        })}
      </View>
    </PickerSheet>
  );
}
