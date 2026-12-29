import {
  Bot,
  CircleDot,
  GitBranch,
  GitCommit,
  GitMerge,
  type LucideIcon,
  MessageSquare,
} from '@/components/ui/icons';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { ConfigureRow } from '@/components/ui/configure-row';
import { RowChevron } from '@/components/ui/row-chevron';
import {
  renderRowTrailing,
  type RowTrailingSpec,
  TEXT_ACTION_PENDING_BAND_CLASS,
  TEXT_ACTION_SKELETON_CLASS,
} from '@/components/ui/row-trailing';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { type IntegrationRow } from '@/lib/integrations/integration-rows';
import {
  canManageProvider,
  type IntegrationProvider,
  type IntegrationScope,
  providerLabelKey,
} from '@/lib/integrations/provider-catalog';

/**
 * The app's icon set carries no brand glyphs, so each provider takes the
 * closest existing one: repository tools share the git family, and the chat and
 * tracker services take a message and an issue glyph.
 */
const PROVIDER_ICONS = {
  github: GitBranch,
  slack: MessageSquare,
  gitlab: GitMerge,
  discord: Bot,
  linear: CircleDot,
  bitbucket: GitCommit,
} satisfies Record<IntegrationProvider, LucideIcon>;

type IntegrationProviderRowProps = Readonly<{
  row: IntegrationRow;
  scope: IntegrationScope;
  /** The viewer's role in the organization; unused in the personal scope. */
  role: string | undefined;
  connecting: boolean;
  disconnecting: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  /** Opens the provider's organization page on the web: its controls, or its details. */
  onOpenOnWeb: () => void;
  /** Runs the read that names a connected row's connection again. */
  onRetryConnection: () => void;
  retryingConnection: boolean;
}>;

/**
 * One service in the hub: its connection state, the account it belongs to, and
 * the one action the viewer may take. The action is omitted rather than
 * disabled when the viewer's role cannot manage the organization's
 * connections, because the server would reject it.
 */
export function IntegrationProviderRow({
  row,
  scope,
  role,
  connecting,
  disconnecting,
  onConnect,
  onDisconnect,
  onOpenOnWeb,
  onRetryConnection,
  retryingConnection,
}: IntegrationProviderRowProps) {
  const { t } = useTranslation();
  const label = t(providerLabelKey(row.provider));
  const canConnect = canManageProvider({
    provider: row.provider,
    scope,
    role,
    action: 'connect',
  });
  const canDisconnect = canManageProvider({
    provider: row.provider,
    scope,
    role,
    action: 'disconnect',
  });
  // A row that offers Connect already says it is not connected, so it carries
  // no subtitle that repeats the action. A row the viewer cannot connect keeps
  // "Not connected", because nothing else on it names the state.
  let subtitle: string | undefined = t('common.connected');
  if (!row.installed) {
    subtitle = canConnect ? undefined : t('common.notConnected');
  } else if (row.accountLabel) {
    subtitle = t('integrations.connectedTo', { account: row.accountLabel });
  }
  // The row's one action is named with its provider, so a screen reader can tell
  // four Connect cells apart. The catalog's list joiner keeps the two apart: a
  // space or a sentence joiner glued a standalone verb onto the brand, which
  // reads as a broken phrase in languages that attach a connector to it.
  const namedAction = (action: string) => [label, action].join(t('common.listJoiner'));
  // The row's one action lives in its trailing cell: the contract allows one
  // primary action per screen, and a hub of four filled buttons read as four of
  // them. Connect is that cell's text action; a management action stays a
  // secondary button, because it is not the row's primary offer. An installed
  // row's body never starts a destructive action — that must not follow from a
  // stray tap — and a pending row has no action to offer yet.
  let action: RowTrailingSpec | undefined = undefined;
  if (row.actionPending) {
    // The connections read that decides between Disconnect and the web page has
    // not landed, so the row holds the settled cell's space instead of guessing.
    // Where a cell will land, the placeholder holds the compact button's own
    // 36pt frame, which is what the settled cell lays out, and marks the line
    // for the target: a stacked row must host the cell at the platform target,
    // and a stacked line sized to the compact frame alone would not deliver its
    // touches. The flat frame ignores the mark, so the row's own padding still
    // holds where the row does not stack. Every settled branch is gated on the
    // same permission, so a viewer who cannot disconnect settles with no cell
    // at all: that placeholder takes the row's 27pt content band instead, and
    // the row neither grows while pending nor shrinks when the read lands.
    action = {
      kind: 'node',
      target: canDisconnect,
      node: (
        <Skeleton
          className={canDisconnect ? TEXT_ACTION_SKELETON_CLASS : TEXT_ACTION_PENDING_BAND_CLASS}
        />
      ),
    };
  } else if (row.installed && row.webManaged) {
    action = canDisconnect
      ? {
          kind: 'node',
          // The cell keeps the base's compact label-sized frame; its reach is
          // the compact button's own `hitSlop`. The mark stays because a
          // stacked row must host the cell at the target for Android to deliver
          // its touches instead of clipping them to the row's line.
          target: true,
          node: (
            <Button
              size="sm"
              variant="outline"
              onPress={onOpenOnWeb}
              accessibilityLabel={namedAction(t('common.manageOnWeb'))}
            >
              <Text>{t('common.manageOnWeb')}</Text>
            </Button>
          ),
        }
      : undefined;
  } else if (row.installed && row.canDisconnectNatively) {
    action = canDisconnect
      ? {
          kind: 'node',
          // Compact like the web-managed cell, and marked for the same reason:
          // a stacked frame hosts it at the target.
          target: true,
          node: (
            <Button
              size="sm"
              variant="outline"
              loading={disconnecting}
              onPress={onDisconnect}
              accessibilityLabel={namedAction(t('integrations.disconnect'))}
            >
              <Text>{t('integrations.disconnect')}</Text>
            </Button>
          ),
        }
      : undefined;
  } else if (row.installed) {
    // An installed row is never inert: the app cannot name the connection it
    // would remove because the read that names it failed, so the row offers
    // that read again instead of a management action it cannot perform.
    action = canDisconnect
      ? {
          kind: 'node',
          // Compact like the other two cells, and marked for the same reason.
          target: true,
          node: (
            <Button
              size="sm"
              variant="outline"
              loading={retryingConnection}
              onPress={onRetryConnection}
              accessibilityLabel={namedAction(t('common.retry'))}
            >
              <Text>{t('common.retry')}</Text>
            </Button>
          ),
        }
      : undefined;
  } else if (canConnect) {
    // The browser hand-off is the one thing this row offers, and the cell is
    // its control: it keeps the action's name and its label while the browser
    // is on its way, refuses a second press, and announces the wait. Replacing
    // the control with a bare spinner dropped the name the tap had, so a
    // reader was told nothing while the row sat unanswerable. Every row of the
    // hub can offer Connect, so the label takes the neutral ink: four accent
    // labels were the strongest colour on the screen.
    action = {
      kind: 'action',
      label: t('common.connect'),
      tone: 'neutral',
      onPress: onConnect,
      disabled: connecting,
      accessibilityLabel: namedAction(t('common.connect')),
      accessibilityState: { disabled: connecting, busy: connecting },
    };
  }

  // An installed GitHub App row whose one connection the app can remove also
  // opens the provider's management page: the row body is the press, while the
  // trailing cell keeps the native Disconnect as its own control.
  const managesGitHubInShell =
    row.provider === 'github' &&
    row.installed &&
    !row.actionPending &&
    !row.webManaged &&
    row.canDisconnectNatively &&
    canDisconnect;
  // An installed Bitbucket row opens the app's own connection details from its
  // body, whether or not the viewer also gets a trailing Disconnect or Retry.
  // Read-only viewers have no trailing cell, so the whole row is the press.
  const opensBitbucketDetails = row.provider === 'bitbucket' && row.installed && !row.actionPending;
  const manageRowName = [t('common.manageOnWeb'), label, subtitle]
    .filter(Boolean)
    .join(t('common.sentenceJoiner'));
  const bitbucketDetailsName = [t('integrations.bitbucketDetails.openDetails'), label, subtitle]
    .filter(Boolean)
    .join(t('common.sentenceJoiner'));
  // A row the viewer's role leaves without a control still carries a press: it
  // opens the provider's page, which shows the connection details and names the
  // roles that can change them. That press leaves the app for the browser, as
  // Connect already does, so the hub reads as a list of destinations rather than
  // a list of labels. Its name repeats the subtitle, because the row's own name
  // replaces its visible text. Bitbucket's destinations are the app's own
  // screens, so their names claim no browser trip.
  const opensProviderPage = action === undefined;
  let blockedRowName = bitbucketDetailsName;
  if (!opensBitbucketDetails) {
    blockedRowName =
      row.provider === 'bitbucket'
        ? [label, subtitle].join(t('common.sentenceJoiner'))
        : [t('common.openInBrowser'), label, subtitle].join(t('common.sentenceJoiner'));
  }
  const hasRowBodyPress = managesGitHubInShell || opensBitbucketDetails;
  const contentPress = managesGitHubInShell || (opensBitbucketDetails && action !== undefined);
  const contentRowName = opensBitbucketDetails ? bitbucketDetailsName : manageRowName;
  return (
    <ConfigureRow
      icon={PROVIDER_ICONS[row.provider]}
      title={label}
      subtitle={subtitle}
      subtitleNumberOfLines={1}
      titleBadge={contentPress ? <RowChevron /> : undefined}
      trailing={action === undefined ? undefined : renderRowTrailing(action)}
      // The cell must reach the platform target in a stacked row, so a stacked
      // frame must host it there: an outline cell reaches it through its
      // compact button's `hitSlop`, a text action (Connect) through its own
      // pressable, and the pending placeholder reserves that same line.
      trailingIsTarget={
        action?.kind === 'action' || (action?.kind === 'node' && action.target === true)
      }
      pressTarget={contentPress ? 'content' : undefined}
      contentAccessibilityLabel={contentPress ? contentRowName : undefined}
      onPress={opensProviderPage || hasRowBodyPress ? onOpenOnWeb : undefined}
      accessibilityLabel={opensProviderPage ? blockedRowName : undefined}
    />
  );
}
