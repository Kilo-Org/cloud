import { SUPPORT_EMAIL, SUPPORT_INSTALL_URLS } from '@kilocode/app-shared/support';
import { type ParseKeys } from 'i18next';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { ConfigureRow } from '@/components/ui/configure-row';
import { Code, Globe, Mail, Monitor, Terminal } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { openExternalUrl } from '@/lib/external-link';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

const INSTALL_ROWS = [
  {
    icon: Monitor,
    titleKey: 'support.desktop' as ParseKeys,
    subtitleKey: 'support.desktopSubtitle' as ParseKeys,
    subtitleNumberOfLines: 2,
    url: SUPPORT_INSTALL_URLS.desktop,
  },
  {
    icon: Code,
    titleKey: 'support.vscode' as ParseKeys,
    subtitleKey: 'support.vscodeSubtitle' as ParseKeys,
    subtitleNumberOfLines: 2,
    url: SUPPORT_INSTALL_URLS.vscode,
  },
  {
    icon: Code,
    titleKey: 'support.jetbrains' as ParseKeys,
    subtitleKey: 'support.jetbrainsSubtitle' as ParseKeys,
    subtitleNumberOfLines: 2,
    url: SUPPORT_INSTALL_URLS.jetbrains,
  },
  {
    icon: Terminal,
    titleKey: 'agentChat.sessionFilter.platformCli' as ParseKeys,
    subtitleKey: 'support.cliSubtitle' as ParseKeys,
    subtitleNumberOfLines: undefined,
    url: SUPPORT_INSTALL_URLS.cli,
  },
  {
    icon: Globe,
    titleKey: 'support.allOptions' as ParseKeys,
    subtitleKey: undefined,
    subtitleNumberOfLines: undefined,
    url: SUPPORT_INSTALL_URLS.allOptions,
  },
];

/**
 * Support and install options, matching the web SupportCard: a support email
 * action and links to the desktop, editor, and CLI installs.
 */
export function SupportScreen() {
  const { t } = useTranslation();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('support.title')} backFallback={PROFILE_TAB_HREF} />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <Card>
            <Text variant="muted">{t('support.helpDescription')}</Text>
          </Card>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={Mail}
              title={t('support.email')}
              subtitle={t('support.emailAddress', { email: SUPPORT_EMAIL })}
              hue="sage"
              onPress={() => {
                void openExternalUrl(`mailto:${SUPPORT_EMAIL}`, { label: SUPPORT_EMAIL });
              }}
            />
          </RowGroup>
        </Section>

        <Section label={t('support.installTitle')}>
          <RowGroup leadingTile>
            {INSTALL_ROWS.map(row => (
              <ConfigureRow
                key={row.titleKey}
                icon={row.icon}
                title={t(row.titleKey)}
                subtitle={row.subtitleKey ? t(row.subtitleKey) : undefined}
                subtitleNumberOfLines={row.subtitleNumberOfLines}
                hue="sage"
                onPress={() => {
                  void openExternalUrl(row.url, { label: t(row.titleKey) });
                }}
              />
            ))}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}
