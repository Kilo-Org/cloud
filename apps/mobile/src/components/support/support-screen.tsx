import { type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { ConfigureRow } from '@/components/ui/configure-row';
import {
  Code,
  Download,
  type LucideProps,
  Mail,
  Monitor,
  Terminal,
  Wrench,
} from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { openExternalUrl } from '@/lib/external-link';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import {
  SUPPORT_INSTALL_LINKS,
  SUPPORT_MAILTO_URL,
  type SupportInstallLink,
} from '@/lib/support-links';

const INSTALL_LINK_ICONS = {
  desktop: Monitor,
  vscode: Code,
  jetbrains: Wrench,
  cli: Terminal,
  all: Download,
} as const satisfies Record<SupportInstallLink['id'], ComponentType<LucideProps>>;

/**
 * The native Support screen: a support contact row plus the desktop, IDE, CLI
 * and full install-options destinations that mirror the web Support card.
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
        <Text variant="muted">{t('support.intro')}</Text>
        <Section label={t('support.contactSection')}>
          <RowGroup leadingTile>
            <ConfigureRow
              icon={Mail}
              title={t('support.email')}
              onPress={() => {
                void openExternalUrl(SUPPORT_MAILTO_URL, {
                  label: t('support.email'),
                  retryOnError: true,
                });
              }}
            />
          </RowGroup>
        </Section>
        <Section label={t('support.installSection')}>
          <RowGroup leadingTile>
            {SUPPORT_INSTALL_LINKS.map(link => (
              <ConfigureRow
                key={link.id}
                icon={INSTALL_LINK_ICONS[link.id]}
                title={t(link.labelKey)}
                subtitle={link.id === 'desktop' ? t('support.desktopSubtitle') : undefined}
                onPress={() => {
                  void openExternalUrl(link.url, {
                    label: t(link.labelKey),
                    retryOnError: true,
                  });
                }}
              />
            ))}
          </RowGroup>
        </Section>
      </TabScreenScrollView>
    </View>
  );
}
