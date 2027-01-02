import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import { Share, View } from 'react-native';
import { toast } from 'sonner-native';

import { COPY_TOAST_DURATION_MS } from '@/components/agents/copy-toast-duration';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Copy, Share2 } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

type SshPublicKeyBlockProps = Readonly<{
  /** The name the key was stored under, so the block says which key it is. */
  name: string;
  publicKey: string;
  fingerprint: string;
}>;

/** The key a person installs on their server, with the fingerprint they check it by. */
export function SshPublicKeyBlock({ name, publicKey, fingerprint }: SshPublicKeyBlockProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();

  async function copy() {
    let copied = false;
    try {
      copied = await Clipboard.setStringAsync(publicKey);
    } catch {
      toast.error(t('common.couldNotCopyToClipboard'));
      return;
    }
    if (!copied) {
      toast.error(t('common.couldNotCopyToClipboard'));
      return;
    }
    toast.success(t('ssh.keys.copied'), { duration: COPY_TOAST_DURATION_MS });
  }

  async function share() {
    try {
      await Share.share({ message: publicKey });
    } catch {
      toast.error(t('common.somethingWentWrong'));
    }
  }

  return (
    <Card padding="none">
      <View className="gap-2 p-3">
        <Text className="text-xs text-muted-foreground">{t('ssh.keys.name')}</Text>
        <Text className="text-xs text-foreground">{name}</Text>
        <Text className="mt-1 text-xs text-muted-foreground">{t('ssh.keys.fingerprint')}</Text>
        <Text variant="mono" className="text-xs text-foreground">
          {fingerprint}
        </Text>
        <Text className="mt-1 text-xs text-muted-foreground">{t('ssh.keys.publicKey')}</Text>
        <Text variant="mono" className="text-xs text-foreground">
          {publicKey}
        </Text>
        <View className="flex-row gap-2 pt-1">
          <Button variant="outline" size="sm" onPress={() => void copy()}>
            <Copy size={14} color={colors.foreground} />
            <Text>{t('ssh.keys.copyPublicKey')}</Text>
          </Button>
          <Button
            variant="outline"
            size="sm"
            onPress={() => {
              void share();
            }}
          >
            <Share2 size={14} color={colors.foreground} />
            <Text>{t('ssh.keys.share')}</Text>
          </Button>
        </View>
      </View>
    </Card>
  );
}
