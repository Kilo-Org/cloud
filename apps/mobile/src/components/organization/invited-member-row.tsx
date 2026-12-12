import { useActionSheet } from '@expo/react-native-action-sheet';
import { useTranslation } from 'react-i18next';
import { Pressable, Share, View } from 'react-native';

import { useConfirmDialog } from '@/components/ui/dialog';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { formatDate } from '@/lib/format';
import { useOrganizationMutations } from '@/lib/hooks/use-organization-mutations';
import { type InvitedOrgMember } from '@/lib/hooks/use-organization-queries';
import { useThemedActionSheetOptions } from '@/lib/hooks/use-themed-action-sheet';
import { cn, parseTimestamp } from '@/lib/utils';

import {
  emailStatusLabel,
  invitedMemberActionOptions,
  useResendInvite,
} from './invited-member-row-state';
import { roleLabel } from './member-row';

type InvitedMemberRowProps = {
  invite: InvitedOrgMember;
  /** Caller may revoke or resend: management role, and owner only for an owner invite. */
  canManage: boolean;
  organizationId: string;
};

function inviteDateLabel(inviteDate: string | null): string | null {
  if (inviteDate == null) {
    return null;
  }
  return i18n.t('organization.members.invitedDate', {
    date: formatDate(parseTimestamp(inviteDate), i18n.language),
  });
}

export function InvitedMemberRow({
  invite,
  canManage,
  organizationId,
}: Readonly<InvitedMemberRowProps>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const { showActionSheetWithOptions } = useActionSheet();
  const themedSheet = useThemedActionSheetOptions();
  const mutations = useOrganizationMutations(organizationId);
  const resendInvite = useResendInvite(organizationId);
  const dateLabel = inviteDateLabel(invite.inviteDate);
  const statusLabel = emailStatusLabel(invite.emailStatus);

  function confirmRevoke() {
    confirm({
      title: t('organization.members.revokeInvitation'),
      message: t('organization.members.revokeInvitationMessage', { email: invite.email }),
      confirmLabel: t('organization.members.revokeConfirm'),
      onConfirm: () => {
        mutations.deleteInvite.mutate({ inviteId: invite.inviteId });
      },
    });
  }

  function openActions() {
    const hasInviteUrl = 'inviteUrl' in invite && invite.inviteUrl !== undefined;
    const shareLabel = t('organization.members.shareInviteLink');
    const resendLabel = t('organization.members.resendInvite');
    const revokeLabel = t('organization.members.revokeInvitation');
    const options = invitedMemberActionOptions(invite.emailStatus, hasInviteUrl);
    showActionSheetWithOptions(
      {
        ...themedSheet,
        // The row truncates the address in the middle, and more than one
        // invitation can be pending: the sheet names the one its actions
        // change, in full, so a sender never revokes the wrong row.
        title: invite.email,
        options,
        cancelButtonIndex: options.length - 1,
        destructiveButtonIndex: options.length - 2,
      },
      index => {
        const label = index !== undefined ? options[index] : undefined;
        if (label === shareLabel) {
          if ('inviteUrl' in invite && invite.inviteUrl !== undefined) {
            void Share.share({ message: invite.inviteUrl });
          }
        } else if (label === resendLabel) {
          resendInvite.mutate({ inviteId: invite.inviteId });
        } else if (label === revokeLabel) {
          confirmRevoke();
        }
      }
    );
  }

  const inner = (
    <View className={cn(ROW_TARGET_CLASS, 'flex-row items-center justify-between gap-3 px-4 py-3')}>
      <View className="min-w-0 flex-1">
        <Text
          className="text-sm font-medium text-foreground"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {invite.email}
        </Text>
        {dateLabel && (
          <Text variant="caption" className="mt-0.5" numberOfLines={1}>
            {dateLabel}
          </Text>
        )}
        {statusLabel && (
          <Text
            variant="caption"
            className={cn('mt-0.5', invite.emailStatus === 'failed' && 'text-destructive')}
            numberOfLines={1}
          >
            {statusLabel}
          </Text>
        )}
      </View>
      {/* Same chip weight as MemberRow's role label; the reason lives there. A
          manageable row carries the trailing disclosure mark its sibling record
          rows do, so a failed invitation reads as a row whose actions open
          rather than a static note; a read-only row keeps the chip alone. */}
      <View className="flex-row items-center gap-2">
        <View className="rounded-full bg-muted px-2 py-0.5">
          <Text variant="caption" className="font-semibold">
            {roleLabel(invite.role)}
          </Text>
        </View>
        {canManage ? <RowChevron /> : null}
      </View>
    </View>
  );

  if (!canManage) {
    return (
      <View>
        {inner}
        {dialog}
      </View>
    );
  }

  return (
    <Pressable
      onPress={openActions}
      accessibilityRole="button"
      accessibilityLabel={t('organization.members.manageInvitationA11y', { email: invite.email })}
      className="active:opacity-70"
    >
      {inner}
      {dialog}
    </Pressable>
  );
}
