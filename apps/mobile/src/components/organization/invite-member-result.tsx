import { useTranslation } from 'react-i18next';
import { Pressable, Share, View } from 'react-native';

import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Text } from '@/components/ui/text';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { cn } from '@/lib/utils';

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
          <Text className="text-sm text-foreground" selectable>
            {acceptInviteUrl}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              void Share.share({ message: acceptInviteUrl });
            }}
            className={cn(
              ROW_TARGET_CLASS,
              'items-center justify-center rounded-lg border border-border px-4 py-3 active:opacity-70'
            )}
          >
            <Text className="text-sm font-medium text-foreground">
              {t('organization.members.shareInviteLink')}
            </Text>
          </Pressable>
        </View>
      </SheetScrollView>
    </>
  );
}
