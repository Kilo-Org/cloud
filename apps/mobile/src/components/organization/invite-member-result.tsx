import { useTranslation } from 'react-i18next';
import { Share, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { codeFieldTextStyle } from '@/lib/rtl-text';

import { getInviteSuccessMessage } from './invited-member-row-state';

type InviteMemberResultProps = {
  /** The one-time accept URL the invite mutation returned. */
  acceptInviteUrl: string;
  onDone: () => void;
};

/**
 * The saved-success state of the invite sheet: the created invitation's link,
 * with the one share action left to take. It replaces the form, so the sheet
 * holds no dirty state and Back closes it without a discard confirmation.
 *
 * The link is shown once and never reaches the member list again, so the copy
 * above it says a close ends the sender's only view of it, and the share
 * action is the sheet's filled primary rather than a quiet outline. The
 * selectable URL sits in its own box pinned to the left edge and a
 * left-to-right paragraph: the interface may be mirrored, but the address it
 * wraps reads in the one order it can be typed.
 */
export function InviteMemberResult({ acceptInviteUrl, onDone }: Readonly<InviteMemberResultProps>) {
  const { t } = useTranslation();
  const modalTopInset = useFormSheetHeaderTopInset();
  return (
    <>
      <SheetHeader
        title={t('organization.inviteMember.title')}
        variant="close"
        onDone={onDone}
        topInset={modalTopInset}
      />
      <SheetScrollView className="flex-1 bg-card" contentContainerClassName={SCREEN_BODY_CLASS}>
        <View className="gap-3">
          <Text className="text-sm text-foreground">{getInviteSuccessMessage()}</Text>
          <Text className="text-sm text-foreground">
            {t('organization.inviteMember.oneTimeLinkNote')}
          </Text>
          <View className="rounded-lg border border-border bg-background p-3">
            <Text className="text-sm text-foreground" selectable style={codeFieldTextStyle()}>
              {acceptInviteUrl}
            </Text>
          </View>
          <Button
            onPress={() => {
              void Share.share({ message: acceptInviteUrl });
            }}
          >
            {t('organization.members.shareInviteLink')}
          </Button>
        </View>
      </SheetScrollView>
    </>
  );
}
