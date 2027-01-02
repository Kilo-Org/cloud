import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { BitbucketSetupRecovery } from '@/components/code-reviewer/bitbucket-setup-recovery';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { GitMerge } from '@/components/ui/icons';
import { Text } from '@/components/ui/text';
import { type BitbucketConnection, isWebManagedConnection } from '@/lib/code-reviewer-bitbucket';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';

/**
 * The body the repositories screen paints for a Bitbucket connection that holds
 * no repository snapshot. The readiness read models workspace access tokens
 * only, so the connection decided here also carries the OAuth authorization:
 * that connection has no token to re-read, which is why the notice says where it
 * is managed instead of offering a recovery form the server would refuse.
 */
export function BitbucketRepositoriesState({
  scope,
  connection,
  onRetry,
  placement = 'screen',
}: Readonly<{
  scope: string;
  /** The connection both reads decide. */
  connection: BitbucketConnection;
  /** A retry re-reads the repository snapshot with the connection. */
  onRetry: () => void;
  /**
   * `screen` centers the state in the full body; `header` renders it top-placed
   * inside a list header, where a centered viewport would collapse.
   */
  placement?: 'screen' | 'header';
}>) {
  const { t } = useTranslation();
  // The body names the organization the web page manages the connection for,
  // and the recovery card's role sentence names it too, from the same membership
  // row the rest of the screen uses. The managed-on-web line is left off when
  // the row has not resolved, rather than putting a stand-alone label where the
  // name belongs; the card falls back to the generic stand-in so its sentence
  // still reads as one claim.
  const orgBoundary = useOrgBoundary(scope);
  const organizationName = orgBoundary.org?.organizationName;

  if (connection.kind === 'error') {
    return (
      <QueryError
        variant={connection.variant}
        placement={placement === 'screen' ? 'center' : 'top'}
        onRetry={
          connection.permanent
            ? undefined
            : () => {
                connection.refetch();
                onRetry();
              }
        }
        isRetrying={connection.isRetrying}
      />
    );
  }

  if (isWebManagedConnection(connection)) {
    // The connection is read-only here, so the state says where it lives rather
    // than offering a token form the server would refuse. It draws through the
    // shared state so the glyph, the heading and the muted body keep the same
    // metrics and contrast as the screen's other states.
    return (
      <EmptyState
        placement={placement === 'screen' ? 'center' : 'top'}
        icon={GitMerge}
        iconSize={28}
        title={t('codeReviewer.bitbucketConnect.managedOnWebTitle')}
        description={
          organizationName
            ? t('codeReviewer.bitbucketConnect.managedOnWebRepositories', {
                organization: organizationName,
              })
            : undefined
        }
      />
    );
  }

  const readiness =
    connection.kind === 'token-connected' || connection.kind === 'not-connected'
      ? connection.readiness
      : null;
  const content = readiness ? (
    <BitbucketSetupRecovery
      scope={scope}
      readiness={readiness}
      /* An unresolved membership read keeps the same generic stand-in the
         overview header paints, so the role sentence still reads as one
         claim about one organization. */
      organizationName={organizationName ?? t('common.organization')}
      message={t('common.couldNotLoadRepositories')}
    />
  ) : (
    <View className="px-2">
      <Text variant="muted" className="text-center text-xs">
        {t('common.couldNotLoadRepositories')}
      </Text>
    </View>
  );

  if (placement === 'header') {
    return content;
  }

  return <CenteredState contentContainerClassName="px-4">{content}</CenteredState>;
}
