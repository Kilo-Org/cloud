import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfigureRow } from '@/components/ui/configure-row';
import { UserRound } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { type GitHubIdentityStatus } from '@/lib/integrations/integration-rows';
import { providerLabelKey } from '@/lib/integrations/provider-catalog';

type GitHubIdentityRowProps = Readonly<{
  state: GitHubIdentityStatus | 'error';
  pending?: boolean;
  onReconnect?: () => void;
  onRetry?: () => void;
}>;

/**
 * The personal GitHub identity row. It is its own grouped row so the identity
 * action never competes with the GitHub App installation row's single trailing
 * action slot.
 */
export function GitHubIdentityRow({
  state,
  pending = false,
  onReconnect,
  onRetry,
}: GitHubIdentityRowProps) {
  const { t } = useTranslation();
  if (state === 'error') {
    return (
      <ConfigureRow
        icon={UserRound}
        title={t('integrations.githubIdentityErrorTitle')}
        subtitle={t('integrations.githubIdentityErrorDescription')}
        subtitleNumberOfLines="all"
        variant="action"
        trailingIsTarget
        trailing={
          <Button
            variant="outline"
            size="sm"
            accessibilityLabel={[t(providerLabelKey('github')), t('common.retry')].join(
              t('common.listJoiner')
            )}
            onPress={onRetry}
          >
            <Text>{t('common.retry')}</Text>
          </Button>
        }
      />
    );
  }
  if (state === 'connected') {
    return (
      <ConfigureRow
        icon={UserRound}
        title={t('integrations.githubIdentityConnectedTitle')}
        subtitle={t('integrations.githubIdentityConnectedDescription')}
        subtitleNumberOfLines="all"
        variant="action"
      />
    );
  }
  return (
    <ConfigureRow
      icon={UserRound}
      title={t('integrations.githubIdentityReconnectTitle')}
      subtitle={t('integrations.githubIdentityReconnectDescription')}
      subtitleNumberOfLines="all"
      variant="action"
      trailingIsTarget
      trailing={
        <Button
          variant="outline"
          size="sm"
          loading={pending}
          accessibilityLabel={[
            t(providerLabelKey('github')),
            t('integrations.githubIdentityReconnectTitle'),
          ].join(t('common.listJoiner'))}
          onPress={onReconnect}
        >
          <Text>{t('integrations.githubIdentityReconnectAction')}</Text>
        </Button>
      }
    />
  );
}

type PersonalGitHubIdentityRowProps = Readonly<{
  status: GitHubIdentityStatus | undefined;
  failed: boolean;
  pending: boolean;
  onReconnect: () => void;
  onRetry: () => void;
}>;

/**
 * Personal GitHub identity slot. A failed status read gets a compact retry row
 * without hiding or replacing the main integrations list.
 */
export function PersonalGitHubIdentityRow({
  status,
  failed,
  pending,
  onReconnect,
  onRetry,
}: PersonalGitHubIdentityRowProps) {
  if (failed) {
    return (
      <RowGroup leadingTile>
        <GitHubIdentityRow state="error" onRetry={onRetry} />
      </RowGroup>
    );
  }
  if (!status) {
    return null;
  }
  return (
    <RowGroup leadingTile>
      <GitHubIdentityRow state={status} pending={pending} onReconnect={onReconnect} />
    </RowGroup>
  );
}
