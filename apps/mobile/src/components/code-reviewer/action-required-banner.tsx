import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { resolveActionRequiredPresentation } from '@/components/code-reviewer/action-required-keys';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { appShellHandoffUrl } from '@/lib/app-shell-handoff';
import { providerKeyScope, providerKeysHref } from '@/lib/byok/provider-key-scope';
import { openExternalUrl } from '@/lib/external-link';
import { PERSONAL_SCOPE } from '@/lib/hooks/use-code-reviewer';
import { launchConnectGateBrowser } from '@/lib/pr-review/connect-gate-platform';

/**
 * The needs-attention banner for a reviewer the server disabled. The recovery
 * label is the instruction's control: pressing it opens the fix for that
 * reason, and coming back re-reads the config so a fixed reviewer clears the
 * banner — from the browser for the integration reasons, and on the next focus
 * of this screen for the key edited in the app. A member who cannot edit the
 * config keeps the label as plain text — the screen's who-can-fix note explains
 * who can act.
 */
export function ActionRequiredBanner({
  scope,
  reason,
  canEdit,
  onRefreshConfig,
  onOpenModelPicker,
}: Readonly<{
  scope: string;
  reason: string;
  canEdit: boolean;
  onRefreshConfig: () => void;
  onOpenModelPicker: () => void;
}>) {
  const { t } = useTranslation();
  const router = useRouter();
  const [opening, setOpening] = useState(false);
  const { keys, recoveryKind } = resolveActionRequiredPresentation(reason);
  const recoveryLabel = t(keys.recoveryLabel);
  const organizationId = scope === PERSONAL_SCOPE ? undefined : scope;

  // The key is fixed on the app's provider-keys screen, so nothing leaves the
  // app and there is no browser return to wait on. The banner records the push
  // and reads the config again when this screen regains focus, which is the
  // moment a fixed key can clear it. The callback goes through a ref so the
  // focus effect does not resubscribe on every render of the parent's arrow.
  const awaitingFixRef = useRef(false);
  const browserAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => browserAbortRef.current?.abort(), []);
  const refreshConfigRef = useRef(onRefreshConfig);
  refreshConfigRef.current = onRefreshConfig;
  useFocusEffect(
    useCallback(() => {
      if (!awaitingFixRef.current) {
        return;
      }
      awaitingFixRef.current = false;
      refreshConfigRef.current();
    }, [])
  );

  const recoveryUrl = (): Promise<string> => {
    if (recoveryKind === 'github-app') {
      return appShellHandoffUrl({
        page: 'github-app',
        ...(organizationId ? { organizationId } : {}),
      });
    }
    return appShellHandoffUrl({
      page: 'integration',
      platform: 'gitlab',
      ...(organizationId ? { organizationId } : {}),
    });
  };

  const openBrowser = async () => {
    browserAbortRef.current?.abort();
    const controller = new AbortController();
    browserAbortRef.current = controller;
    const isAborted = () => controller.signal.aborted;
    setOpening(true);
    try {
      const url = await recoveryUrl();
      if (isAborted()) {
        return;
      }
      await launchConnectGateBrowser(url, {
        signal: controller.signal,
        onOpenFailure: () => {
          if (!isAborted()) {
            toast.error(t('authErrors.couldNotOpenBrowser'));
          }
        },
        // Back from the browser: the fix may be in place, so re-read the config.
        onReturn: () => {
          if (!isAborted()) {
            onRefreshConfig();
          }
          return Promise.resolve();
        },
      });
    } catch {
      if (!isAborted()) {
        toast.error(t('authErrors.couldNotOpenBrowser'));
      }
    } finally {
      if (!isAborted()) {
        setOpening(false);
      }
    }
  };

  const recover = async () => {
    const kind = recoveryKind;
    if (kind === 'model') {
      onOpenModelPicker();
      return;
    }
    if (kind === 'support') {
      await openExternalUrl(`mailto:${SUPPORT_EMAIL}`, { label: SUPPORT_EMAIL });
      return;
    }
    if (kind === 'byok') {
      awaitingFixRef.current = true;
      router.push(providerKeysHref(providerKeyScope(organizationId)));
      return;
    }
    await openBrowser();
  };

  return (
    <View className="rounded-lg bg-warn-tile-bg p-4">
      <Text className="text-sm font-medium">{t(keys.title)}</Text>
      {keys.description !== undefined ? (
        <Text variant="muted" className="text-xs">
          {t(keys.description)}
        </Text>
      ) : null}
      {canEdit ? (
        <Button
          variant="link"
          size="sm"
          className="mt-1 self-start px-0"
          accessibilityLabel={recoveryLabel}
          disabled={opening}
          onPress={recover}
        >
          <Text>{recoveryLabel}</Text>
        </Button>
      ) : (
        <Text className="mt-1 text-xs font-medium">{recoveryLabel}</Text>
      )}
    </View>
  );
}
