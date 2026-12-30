import * as DocumentPicker from 'expo-document-picker';
import { File } from 'expo-file-system';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';
import { toast } from 'sonner-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SshConfigImportPreview } from '@/components/ssh/import-preview';
import { SshStorageError } from '@/components/ssh/ssh-storage-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { FileText } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import {
  MAX_SSH_CONFIG_CHARACTERS,
  planSshConfigImport,
  type SshConfigPlan,
} from '@/lib/ssh/config-import';
import { type SshHost } from '@/lib/ssh/hosts';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { SSH_HOSTS_ROUTE } from '@/lib/ssh/routes';
import { useSshConfigImport, useSshHosts } from '@/lib/ssh/use-ssh';
import { cn } from '@/lib/utils';

/** The pasted config's text box: eight visible lines above the fold. */
const SOURCE_LINES = 8;

export function SshConfigImportScreen() {
  const { t } = useTranslation();
  const router = useRouter();
  const stackSafeRouter = useStackSafeReplace();
  const hosts = useSshHosts();
  const importHosts = useSshConfigImport();
  const textRef = useRef('');
  const inputRef = useRef<TextInput | null>(null);
  const [hasText, setHasText] = useState(false);
  const [previewed, setPreviewed] = useState<Readonly<{
    plan: SshConfigPlan;
    hosts: readonly SshHost[];
  }> | null>(null);
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const [fileFailed, setFileFailed] = useState(false);
  // A plan is only valid for the exact stored-host snapshot it was planned
  // against. A later host edit or refetch makes it stale, so it is hidden and
  // cannot be imported until the person previews again.
  const shownPlan = previewed !== null && previewed.hosts === hosts.data ? previewed.plan : null;
  // `runImport` can be invoked from a callback captured by an earlier render, so
  // it reads the plan validity from a ref rather than its render closure.
  const shownPlanRef = useRef(shownPlan);
  shownPlanRef.current = shownPlan;

  const leave = () => {
    if (router.canGoBack()) {
      router.back();
      return;
    }
    stackSafeRouter.replace(SSH_HOSTS_ROUTE);
  };

  async function pickFile() {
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
      // A character is at most four bytes, so a larger file cannot be planned.
      if (file.size > MAX_SSH_CONFIG_CHARACTERS * 4) {
        setFileFailed(true);
        return;
      }
      const text = await file.text();
      textRef.current = text;
      inputRef.current?.setNativeProps({ text });
      setHasText(text.trim().length > 0);
      setPreviewed(null);
      setFileFailed(false);
    } catch {
      setFileFailed(true);
    }
  }

  const toggle = useCallback((alias: string) => {
    setUnchecked(current => {
      const next = new Set(current);
      if (next.has(alias)) {
        next.delete(alias);
      } else {
        next.add(alias);
      }
      return next;
    });
  }, []);

  function preview() {
    const currentHosts = hosts.data;
    if (currentHosts === undefined) {
      return;
    }
    try {
      setPreviewed({
        plan: planSshConfigImport(textRef.current, currentHosts),
        hosts: currentHosts,
      });
      setUnchecked(new Set());
    } catch {
      // The only refusal is a config past the import's limits.
      toast.error(t('ssh.import.importFailed'));
    }
  }

  function runImport() {
    const plan = shownPlanRef.current;
    if (plan === null) {
      return;
    }
    const kept = plan.hosts.filter(draft => !unchecked.has(draft.alias));
    importHosts.mutate(
      { ...plan, hosts: kept },
      {
        onSuccess: () => {
          announcingToast.success(t('ssh.import.imported'));
          leave();
        },
        onError: () => {
          toast.error(t('ssh.import.importFailed'));
        },
      }
    );
  }

  const form = (
    <>
      <Text className="text-sm text-muted-foreground">{t('ssh.import.description')}</Text>

      <View className="gap-1.5">
        <FormFieldLabel label={t('ssh.import.sourceLabel')} />
        <Input
          ref={inputRef}
          defaultValue={textRef.current}
          multiline
          numberOfLines={SOURCE_LINES}
          textAlignVertical="top"
          autoCapitalize="none"
          autoCorrect={false}
          className="min-h-48 rounded-md border border-input bg-background text-sm text-foreground dark:bg-[#FFFFFF0A]"
          onChangeText={value => {
            textRef.current = value;
            setHasText(value.trim().length > 0);
            setPreviewed(null);
          }}
        />
        <AccessibleStatus
          message={fileFailed ? t('ssh.import.unreadableFile') : null}
          className="text-sm"
        />
      </View>

      <View className="flex-row gap-2">
        <Button
          variant="outline"
          className={cn(STATE_ACTION_CLASS, 'flex-1')}
          onPress={() => void pickFile()}
        >
          <FileText size={16} />
          <Text>{t('ssh.import.chooseFile')}</Text>
        </Button>
        <Button
          className={cn(STATE_ACTION_CLASS, 'flex-1')}
          disabled={!hasText || hosts.data === undefined}
          onPress={preview}
        >
          <Text>{t('ssh.import.preview')}</Text>
        </Button>
      </View>
    </>
  );

  let content: ReactNode = null;
  if (hosts.data === undefined && hosts.isError) {
    content = (
      <SshStorageError
        error={hosts.error}
        onRetry={() => void hosts.refetch()}
        isRetrying={hosts.isFetching}
      />
    );
  } else if (shownPlan !== null && shownPlan.hosts.length > 0) {
    content = (
      <SshConfigImportPreview
        plan={shownPlan}
        unchecked={unchecked}
        onToggle={toggle}
        importing={importHosts.isPending}
        canImport={shownPlan.hosts.some(draft => !unchecked.has(draft.alias))}
        onImport={runImport}
        header={form}
      />
    );
  } else {
    content = (
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {form}
        {shownPlan === null ? null : (
          <SshConfigImportPreview
            plan={shownPlan}
            unchecked={unchecked}
            onToggle={toggle}
            importing={importHosts.isPending}
            canImport={shownPlan.hosts.some(draft => !unchecked.has(draft.alias))}
            onImport={runImport}
          />
        )}
      </DetailScreenScrollView>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('ssh.import.title')} backFallback={SSH_HOSTS_ROUTE} />
      {content}
    </View>
  );
}
