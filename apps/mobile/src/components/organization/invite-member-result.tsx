import { useTranslation } from 'react-i18next';
import { Share, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { SelectableText } from '@/components/ui/selectable-text';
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
 * The link is on this screen for the sender to take now; a pending row can
 * re-share it only while the Phase 1 dual-write holds, so the copy asks to
 * share or copy it before closing whatever the rollout has dropped. The share
 * action is the sheet's filled primary rather than a quiet outline. The URL is
 * a `SelectableText`: iOS cannot deliver `Text selectable` copy in React Native
 * 0.86, and this screen's whole purpose is handing the address over. It sits
 * in its own box pinned to the left edge and a left-to-right paragraph: the
 * interface may be mirrored, but the address it wraps reads in the one order
 * it can be typed.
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
            <SelectableText className="text-sm text-foreground" style={codeFieldTextStyle()}>
              {acceptInviteUrl}
            </SelectableText>
          </View>
          <Button
            size="action"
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
