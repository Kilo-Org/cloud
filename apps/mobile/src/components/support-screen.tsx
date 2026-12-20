import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Code, Download, Mail, Monitor, Plug, Terminal } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { openExternalUrl } from '@/lib/external-link';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { INSTALL_URLS, SUPPORT_MAILTO_URL } from '@/lib/support-links';

const INSTALL_ROWS = [
  {
    titleKey: 'support.desktopTitle',
    subtitleKey: 'support.desktopSubtitle',
    icon: Monitor,
    url: INSTALL_URLS.desktop,
  },
  {
    titleKey: 'support.vscodeTitle',
    subtitleKey: 'support.vscodeSubtitle',
    icon: Code,
    url: INSTALL_URLS.vscode,
  },
  {
    titleKey: 'support.jetbrainsTitle',
    subtitleKey: 'support.jetbrainsSubtitle',
    icon: Plug,
    url: INSTALL_URLS.jetbrains,
  },
  {
    titleKey: 'support.cliTitle',
    subtitleKey: 'support.cliSubtitle',
    icon: Terminal,
    url: INSTALL_URLS.cli,
  },
  {
    titleKey: 'support.allTitle',
    subtitleKey: 'support.allSubtitle',
    icon: Download,
    url: INSTALL_URLS.all,
  },
] as const;

/**
 * Native parity with the web Support card: contact support by email and open
 * the desktop, editor, and CLI install destinations in the system browser.
 */
export function SupportScreen() {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('support.title')} backFallback={PROFILE_TAB_HREF} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section label={t('support.contactSection')}>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={Mail}
              title={t('support.contactTitle')}
              subtitle={t('support.contactSubtitle', { supportEmail: SUPPORT_EMAIL })}
              subtitleNumberOfLines={2}
              hue="sage"
              onPress={() => {
                void openExternalUrl(SUPPORT_MAILTO_URL, {
                  label: t('support.contactTitle'),
                  retryOnError: true,
                });
              }}
            />
          </RowGroup>
        </Section>
        <Section label={t('support.installSection')}>
          <RowGroup leadingTile>
            {INSTALL_ROWS.map(row => (
              <ConfigureRow
                key={row.url}
                icon={row.icon}
                title={t(row.titleKey)}
                subtitle={t(row.subtitleKey)}
                subtitleNumberOfLines={2}
                hue="sage"
                onPress={() => {
                  void openExternalUrl(row.url, { label: t(row.titleKey) });
                }}
              />
            ))}
          </RowGroup>
        </Section>
      </DetailScreenScrollView>
    </View>
  );
}
