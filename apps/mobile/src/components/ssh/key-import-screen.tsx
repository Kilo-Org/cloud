import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SshPublicKeyBlock } from '@/components/ssh/public-key-block';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { FileText } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { setCreatedKeyId } from '@/lib/ssh/created-key';
import { importedKeyInput } from '@/lib/ssh/key-input';
import { nativeErrorCode, sshPackage } from '@/lib/ssh/native';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';
import { useSshKeyMutations } from '@/lib/ssh/use-ssh';
import { registerTempFile } from '@/lib/temp-file-registry';

const PEM_LINES = 8;
type ImportMessageKey =
  | 'ssh.keys.unsupported'
  | 'ssh.keys.unreadable'
  | 'ssh.import.unreadableFile';
type ImportFailure =
  | { readonly kind: 'wrongPassphrase' }
  | { readonly kind: 'unreadable'; readonly messageKey: ImportMessageKey };

type ReadyKey = { readonly publicKey: string; readonly fingerprint: string };
function failureMessageKey(failure: ImportFailure | null): string | null {
  return failure !== null && failure.kind !== 'wrongPassphrase' ? failure.messageKey : null;
}

/**
 * Reads an OpenSSH or PEM private key with the native core and stores it.
 *
 * The passphrase field only appears once the core has said the key is
 * encrypted: asking for one up front would be a guess, and a wrong guess is
 * indistinguishable from a wrong key until it is tried.
 */
export function SshKeyImportScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const stackSafeRouter = useStackSafeReplace();
  const { create } = useSshKeyMutations();
  const pemRef = useRef('');
  const labelRef = useRef('');
  const passphraseRef = useRef('');
  const inputRef = useRef<TextInput | null>(null);
  const pickSequenceRef = useRef(0);
  const pickingRef = useRef(false);
  const aliveRef = useRef(true);
  const importAction = useSurfaceFeedback<ImportFailure>();
  const [picking, setPicking] = useState(false);
  const [hasText, setHasText] = useState(false);
  const [ready, setReady] = useState<ReadyKey | null>(null);
  const [passphraseRequested, setPassphraseRequested] = useState(false);
  const failure = importAction.failure;
  const failureMessage = failureMessageKey(failure);
  const statusMessage = failureMessage === null ? null : t(failureMessage);
  const importBusy = importAction.feedback.status === 'pending' || create.isPending;
  const busy = importBusy || picking;
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  function recordFailure(value: ImportFailure) {
    importAction.begin()?.fail(value);
  }

  function leave() {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    stackSafeRouter.replace(SSH_HOSTS_ROUTE);
  }

  async function pickFile() {
    if (busy || pickingRef.current) {
      return;
    }
    pickingRef.current = true;
    setPicking(true);
    pickSequenceRef.current += 1;
    const sequence = pickSequenceRef.current;
    const authEpoch = currentAuthEpoch();
    const isCurrent = () =>
      sequence === pickSequenceRef.current && aliveRef.current && isCurrentAuthEpoch(authEpoch);
    try {
      const result = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        type: '*/*',
      });
      const asset = result.canceled ? undefined : result.assets[0];
      if (asset === undefined) {
        return;
      }
      const file = new File(asset.uri);
      try {
        if (!isCurrent()) {
          return;
        }
        const text = await file.text();
        if (!isCurrent()) {
          return;
        }
        pemRef.current = text;
        passphraseRef.current = '';
        inputRef.current?.setNativeProps({ text });
        setHasText(text.trim().length > 0);
        setReady(null);
        setPassphraseRequested(false);
        importAction.clearWhere(() => true);
      } catch {
        if (isCurrent()) {
          recordFailure({ kind: 'unreadable', messageKey: 'ssh.import.unreadableFile' });
        }
      } finally {
        try {
          file.delete();
        } catch {
          registerTempFile(asset.uri);
        }
      }
    } catch {
      if (isCurrent()) {
        recordFailure({ kind: 'unreadable', messageKey: 'ssh.import.unreadableFile' });
      }
    } finally {
      pickingRef.current = false;
      setPicking(false);
    }
  }

  async function runImport() {
    const pem = pemRef.current.trim();
    if (pem.length === 0) {
      return;
    }
    const attempt = importAction.begin();
    if (attempt === null) {
      return;
    }
    pickSequenceRef.current += 1;
    const authEpoch = currentAuthEpoch();
    const isCurrent = () => attempt.owns() && aliveRef.current && isCurrentAuthEpoch(authEpoch);
    try {
      const ssh = await sshPackage();
      if (!isCurrent()) {
        attempt.abandon();
        return;
      }
      const passphrase = passphraseRef.current.length === 0 ? null : passphraseRef.current;
      const parsed = await ssh.parsePrivateKey(pem, passphrase);
      if (!isCurrent()) {
        attempt.abandon();
        return;
      }
      const name = labelRef.current.trim() || t('ssh.editor.key');
      const input = importedKeyInput({ label: name, pem, parsed, passphrase });
      const created = await create.mutateAsync(input);
      if (!isCurrent()) {
        attempt.abandon();
        return;
      }
      setCreatedKeyId(created.id);
      setReady({
        publicKey: created.publicKeyOpenssh,
        fingerprint: created.fingerprintSha256,
      });
      attempt.succeed();
    } catch (error) {
      if (!isCurrent()) {
        attempt.abandon();
        return;
      }
      if (nativeErrorCode(error) === 'WrongPassphrase') {
        setPassphraseRequested(true);
        attempt.fail({ kind: 'wrongPassphrase' });
        return;
      }
      attempt.fail({
        kind: 'unreadable',
        messageKey:
          nativeErrorCode(error) === 'UnsupportedAlgorithm'
            ? 'ssh.keys.unsupported'
            : 'ssh.keys.unreadable',
      });
    }
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('ssh.keys.importTitle')} backFallback={SSH_HOSTS_ROUTE} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <Text className="text-sm text-muted-foreground">{t('ssh.keys.importDescription')}</Text>
        {ready !== null ? (
          <SshPublicKeyBlock
            name={labelRef.current.trim()}
            publicKey={ready.publicKey}
            fingerprint={ready.fingerprint}
          />
        ) : (
          <>
            <FormField
              label={t('ssh.keys.name')}
              placeholder={t('ssh.editor.key')}
              defaultValue=""
              disabled={importBusy}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={value => {
                if (importBusy) {
                  return;
                }
                labelRef.current = value;
              }}
            />
            <View className="gap-1.5">
              <FormFieldLabel label={t('ssh.editor.privateKey')} />
              <Input
                ref={inputRef}
                multiline
                numberOfLines={PEM_LINES}
                textAlignVertical="top"
                autoCapitalize="none"
                autoCorrect={false}
                editable={!importBusy}
                className="min-h-40 rounded-md border border-input bg-background text-sm text-foreground dark:bg-[#FFFFFF0A]"
                onChangeText={value => {
                  if (importBusy) {
                    return;
                  }
                  pickSequenceRef.current += 1;
                  pemRef.current = value;
                  passphraseRef.current = '';
                  setHasText(value.trim().length > 0);
                  setPassphraseRequested(false);
                  importAction.clearWhere(() => true);
                }}
              />
            </View>
            {passphraseRequested ? (
              <FormField
                label={t('ssh.session.passphrase')}
                placeholder={t('ssh.session.passphrase')}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                disabled={importBusy}
                error={
                  failure?.kind === 'wrongPassphrase'
                    ? t('ssh.session.reason.wrongPassphrase')
                    : undefined
                }
                onChangeText={value => {
                  if (importBusy) {
                    return;
                  }
                  passphraseRef.current = value;
                }}
              />
            ) : null}
            <AccessibleStatus message={statusMessage} className="text-sm" />
            <Button
              variant="outline"
              className={STATE_ACTION_CLASS}
              disabled={busy}
              onPress={() => void pickFile()}
            >
              <FileText size={16} />
              <Text>{t('ssh.import.chooseFile')}</Text>
            </Button>
          </>
        )}
      </DetailScreenScrollView>

      <View className="gap-2 px-4 pb-4 pt-3">
        {ready !== null ? (
          <Button className={STATE_ACTION_CLASS} onPress={leave}>
            <Text>{t('common.done')}</Text>
          </Button>
        ) : (
          <Button
            className={STATE_ACTION_CLASS}
            loading={busy}
            disabled={busy || !hasText}
            onPress={() => void runImport()}
          >
            <Text>{failure !== null ? t('common.tryAgain') : t('ssh.keys.import')}</Text>
          </Button>
        )}
      </View>
    </View>
  );
}
