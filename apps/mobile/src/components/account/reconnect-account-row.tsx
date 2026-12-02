import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Lock } from '@/components/ui/icons';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { useAuth } from '@/lib/auth/auth-context';
import { MobileUtsError } from '@/lib/auth/uts-error';

export function ReconnectAccountRow() {
  const { token, isSigningOut, reconnectWithUts } = useAuth();
  const { t } = useTranslation();
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => pending.current?.abort(), []);

  if (!token || isSigningOut) {
    return null;
  }

  async function reconnect() {
    if (pending.current) {
      return;
    }
    const attempt = new AbortController();
    pending.current = attempt;
    setBusy(true);
    try {
      await reconnectWithUts(attempt.signal);
    } catch (error) {
      if (!attempt.signal.aborted) {
        announcingToast.error(
          t(
            error instanceof MobileUtsError && error.code === 'account_mismatch'
              ? 'login.reconnectWrongAccount'
              : 'login.couldNotCompleteSignIn'
          )
        );
      }
    } finally {
      pending.current = null;
      if (!attempt.signal.aborted) {
        setBusy(false);
      }
    }
  }

  return (
    <ConfigureRow
      icon={Lock}
      title={t('login.reconnectThisAccount')}
      subtitle={t('login.openSignInPageInBrowser')}
      subtitleNumberOfLines={2}
      disabled={busy}
      accessibilityLabel={busy ? t('login.startingSignIn') : undefined}
      trailing={<ActivityIndicator animating={busy} />}
      variant="action"
      onPress={() => {
        void reconnect();
      }}
    />
  );
}
