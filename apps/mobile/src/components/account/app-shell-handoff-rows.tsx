import { useTranslation } from 'react-i18next';

import { SettingsTarget } from '@/components/settings-search/settings-target';
import { ConfigureRow } from '@/components/ui/configure-row';
import { KeyRound, Monitor } from '@/components/ui/icons';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { ACCOUNT_SETTINGS } from '@/lib/settings-search/preference-sources';

/**
 * The Account settings rows whose destination is an app-shell page on the web.
 * The screen and the development handoff fixture both render these rows so the
 * two cannot drift. Each row is its own element because `RowGroup` draws the
 * hairline between its direct children.
 */
export function PersonalAccessTokensRow() {
  const { t } = useTranslation();

  return (
    <SettingsTarget item={ACCOUNT_SETTINGS.personalAccessTokens}>
      <ConfigureRow
        icon={KeyRound}
        title={t(ACCOUNT_SETTINGS.personalAccessTokens.label)}
        subtitle={t('profile.personalAccessTokens.rowSubtitle')}
        onPress={() => {
          void openAppShellHandoff(
            { page: 'personal-access-tokens' },
            {
              label: t(ACCOUNT_SETTINGS.personalAccessTokens.label),
              retryOnError: true,
            }
          );
        }}
      />
    </SettingsTarget>
  );
}

export function SignedInDevicesRow() {
  const { t } = useTranslation();

  return (
    <SettingsTarget item={ACCOUNT_SETTINGS.signedInDevices}>
      <ConfigureRow
        icon={Monitor}
        title={t(ACCOUNT_SETTINGS.signedInDevices.label)}
        subtitle={t('profile.signedInDevices.rowSubtitle')}
        onPress={() => {
          void openAppShellHandoff(
            { page: 'signed-in-devices' },
            {
              label: t(ACCOUNT_SETTINGS.signedInDevices.label),
              retryOnError: true,
            }
          );
        }}
      />
    </SettingsTarget>
  );
}
