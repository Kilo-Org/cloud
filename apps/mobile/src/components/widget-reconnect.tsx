import { useEffect, useRef, useState } from 'react';
import { Alert, View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { mobileUtsConfig } from '@/lib/auth/uts-config';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { widgetGrantOwner } from '@/lib/auth/uts-widget-grant';
import { widgetUtsSupported } from '@/lib/auth/uts-widget-key';
import { requestHomeWidgetRefresh } from '@/lib/glanceable/home-widget-refresh-request';

export function WidgetReconnect({ userId, epoch }: Readonly<{ userId: string; epoch: number }>) {
  const { t } = useTranslation();
  const { reauthorizeWidget } = useAuth();
  const [offer, setOffer] = useState(false);
  const [busy, setBusy] = useState(false);
  const attempt = useRef<AbortController | null>(null);

  useEffect(() => {
    let current = true;
    async function probe() {
      const supported = await widgetUtsSupported(mobileUtsConfig().environment);
      if (!current || !supported) {
        return;
      }
      try {
        setOffer(widgetGrantOwner(userId, epoch) === undefined);
      } catch {
        // The account stopped owning a grant during the capability probe.
      }
    }
    void probe();
    return () => {
      current = false;
      attempt.current?.abort();
    };
  }, [userId, epoch]);

  async function reconnect() {
    if (attempt.current !== null) {
      return;
    }
    const controller = new AbortController();
    attempt.current = controller;
    setBusy(true);
    try {
      if (await reauthorizeWidget(controller.signal)) {
        requestHomeWidgetRefresh();
        if (!controller.signal.aborted) {
          setOffer(false);
        }
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof MobileUtsError && error.code === 'superseded')
      ) {
        return;
      }
      Alert.alert(
        t('login.reconnectThisAccount'),
        error instanceof MobileUtsError && error.code === 'account_mismatch'
          ? t('login.reconnectWrongAccount')
          : t('glanceable.stale')
      );
    } finally {
      attempt.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
      }
    }
  }

  if (!offer) {
    return null;
  }
  return (
    <View className="gap-2 px-4 py-4">
      <Text className="font-semibold">{t('glanceable.channelName')}</Text>
      <Button variant="outline" loading={busy} onPress={() => void reconnect()}>
        <Text>{t('login.reconnectThisAccount')}</Text>
      </Button>
    </View>
  );
}
