/* eslint-disable max-lines -- the parts module holds the skeleton and the settled form in one place, so the placeholder and the form it stands in for cannot drift apart. */
import { type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';

import {
  PrFormSheetFooter,
  useFormSheetKeyboardVisible,
} from '@/components/pr-review/pr-form-sheet-chrome';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { SEGMENTED_FRAME_HEIGHT_CLASS } from '@/components/ui/segmented-control';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';
import { type AllowedMergeMethod } from '@/lib/pr-review/merge/merge-blocked-reasons';
import { type MergeMethodOption } from '@/components/pr-review/merge/pr-merge-icons';
import { PrReviewReconnectNotice } from '@/components/pr-review/pr-review-reconnect-notice';
import { MethodPicker } from '@/components/pr-review/merge/pr-merge-method-picker';

function CommitTitleField({
  titleRef,
  inputRef,
  placeholder,
  isDisabled,
}: Readonly<{
  titleRef: RefObject<string>;
  inputRef: RefObject<TextInput | null>;
  placeholder: string;
  isDisabled: boolean;
}>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  return (
    <View className="gap-1.5">
      <Text className="text-sm font-medium text-foreground">{t('prReview.merge.commitTitle')}</Text>
      <Input
        ref={inputRef}
        defaultValue={titleRef.current}
        editable={!isDisabled}
        placeholder={placeholder}
        placeholderTextColor={colors.mutedForeground}
        accessibilityLabel={t('prReview.merge.commitTitle')}
        onChangeText={value => {
          titleRef.current = value;
        }}
        // `min-h-11` measured 38.9 dp at NativeWind's 14pt rem; the explicit
        // 44 dp floor is the target it meant.
        className={cn(
          TOUCH_TARGET_CLASS,
          'rounded-md border border-input bg-background text-sm leading-[1.25rem] text-foreground',
          'focus:border-ring'
        )}
        multiline
      />
    </View>
  );
}

function CommitMessageField({
  messageRef,
  inputRef,
  isDisabled,
  /** Half-detent / keyboard-open: keep a single-line-ish field so footer CTAs fit. */
  compact = false,
}: Readonly<{
  messageRef: RefObject<string>;
  inputRef: RefObject<TextInput | null>;
  isDisabled: boolean;
  compact?: boolean;
}>) {
  const colors = useThemeColors();
  const { t } = useTranslation();
  const keyboardVisible = useFormSheetKeyboardVisible();
  const tight = compact || keyboardVisible;
  return (
    <View className="gap-1.5">
      <Text className="text-sm font-medium text-foreground">
        {t('prReview.merge.commitMessage')}
      </Text>
      <Input
        ref={inputRef}
        defaultValue={messageRef.current}
        editable={!isDisabled}
        placeholder={t('prReview.merge.commitMessagePlaceholder')}
        placeholderTextColor={colors.mutedForeground}
        accessibilityLabel={t('prReview.merge.commitMessage')}
        onChangeText={value => {
          messageRef.current = value;
        }}
        className={cn(
          'rounded-md border border-input bg-background text-sm leading-[1.25rem] text-foreground',
          'focus:border-ring',
          tight ? 'max-h-16 min-h-11' : 'min-h-24 max-h-40'
        )}
        multiline
        textAlignVertical="top"
      />
    </View>
  );
}

function DeleteBranchToggle({
  value,
  onChange,
  isDisabled,
  /** Hidden on half-detent and while the keyboard is open (footer room). */
  hidden = false,
}: Readonly<{
  value: boolean;
  onChange: (next: boolean) => void;
  isDisabled: boolean;
  hidden?: boolean;
}>) {
  const keyboardVisible = useFormSheetKeyboardVisible();
  const { t } = useTranslation();
  if (hidden || keyboardVisible) {
    return null;
  }
  return (
    // The body already carries the page gutter, so the row is a grouped row
    // like every other switch row: the group draws its own surface and the
    // primitive owns the switch's haptic and 48pt target.
    <RowGroup>
      <PreferenceRow
        title={t('prReview.merge.deleteBranch')}
        value={value}
        disabled={isDisabled}
        onValueChange={onChange}
        accessibilityLabel={t('prReview.merge.deleteBranchAfterMerge')}
      />
    </RowGroup>
  );
}

/**
 * Stand-in for the form while the account's draft read settles.
 *
 * `PrMergeSheet` keeps the uncontrolled fields unmounted until the stored
 * draft is known, so without this the sheet presents with an empty body under
 * a finished header and the whole form then arrives in one frame. The
 * placeholder repeats the form's own gutters and settled row heights, so the
 * sheet reads as loading and the form replaces it in place.
 */
export function MergeSheetFormSkeleton(props: {
  methodOptions: MergeMethodOption[];
  showTitle: boolean;
  showDeleteBranchToggle: boolean;
}): ReactNode {
  const sideInsetStyle = useSideInsetStyle();
  return (
    <>
      <View style={sideInsetStyle}>
        <View className={SCREEN_BODY_CLASS}>
          <View className="gap-1.5">
            <Skeleton className="h-5 w-16" />
            {props.methodOptions.length === 0 ? (
              <Skeleton className="h-11 rounded-md" />
            ) : (
              <Skeleton className={cn(SEGMENTED_FRAME_HEIGHT_CLASS, 'rounded-lg')} />
            )}
          </View>
          {props.showTitle ? (
            <View className="gap-1.5">
              <Skeleton className="h-5 w-24" />
              <Skeleton className={TOUCH_TARGET_CLASS} />
            </View>
          ) : null}
          <View className="gap-1.5">
            <Skeleton className="h-5 w-28" />
            <Skeleton className="h-24" />
          </View>
          {props.showDeleteBranchToggle ? (
            <RowGroup>
              <RowSkeleton trailing="switch" />
            </RowGroup>
          ) : null}
        </View>
      </View>
      <PrFormSheetFooter>
        <Skeleton className="h-11" />
        <Skeleton className="mt-2 h-11" />
      </PrFormSheetFooter>
    </>
  );
}

/** Compact form body + footer for half-detent CTA fit. */
export function MergeSheetFormBody(props: {
  noMethodsAllowed: boolean;
  methodOptions: MergeMethodOption[];
  method: AllowedMergeMethod;
  isMutating: boolean;
  onMethodChange: (next: AllowedMergeMethod) => void;
  titleRef: RefObject<string>;
  titleInputRef: RefObject<TextInput | null>;
  titlePlaceholder: string;
  /**
   * False on the Bitbucket merge arm (s6f): the provider merge takes only
   * the message, so no commit-title input exists whose value would be
   * silently dropped on submit.
   */
  showTitle: boolean;
  messageRef: RefObject<string>;
  messageInputRef: RefObject<TextInput | null>;
  isHalfDetent: boolean;
  showDeleteBranchToggle: boolean;
  deleteBranch: boolean;
  onDeleteBranchChange: (next: boolean) => void;
  inlineError: string | null;
  inlineErrorKind: 'retryable' | 'non-retryable' | 'reconnect' | null;
  headChangedNotice?: string | null;
  /** Clears the sheet's latch once the notice's check confirms the provider. */
  onConnectionRestored: () => void;
  submitLabel: string;
  onConfirm: () => void;
  onDismiss: () => void;
}): ReactNode {
  const {
    noMethodsAllowed,
    methodOptions,
    method,
    isMutating,
    onMethodChange,
    titleRef,
    titleInputRef,
    titlePlaceholder,
    showTitle,
    messageRef,
    messageInputRef,
    isHalfDetent,
    showDeleteBranchToggle,
    deleteBranch,
    onDeleteBranchChange,
    inlineError,
    inlineErrorKind,
    headChangedNotice,
    onConnectionRestored,
    submitLabel,
    onConfirm,
    onDismiss,
  } = props;

  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();

  return (
    <>
      <View style={sideInsetStyle}>
        <View className={SCREEN_BODY_CLASS}>
          {noMethodsAllowed ? (
            <Card className="gap-2">
              <AccessibleStatus
                message={t('prReview.merge.noEnabledMethods')}
                tone="status"
                className="text-sm"
              />
            </Card>
          ) : (
            <MethodPicker
              methodOptions={methodOptions}
              method={method}
              isDisabled={isMutating}
              onChange={onMethodChange}
            />
          )}
          {showTitle ? (
            <CommitTitleField
              titleRef={titleRef}
              inputRef={titleInputRef}
              placeholder={titlePlaceholder}
              isDisabled={isMutating}
            />
          ) : null}
          <CommitMessageField
            messageRef={messageRef}
            inputRef={messageInputRef}
            isDisabled={isMutating}
            compact={isHalfDetent}
          />
          {showDeleteBranchToggle ? (
            <DeleteBranchToggle
              value={deleteBranch}
              onChange={onDeleteBranchChange}
              isDisabled={isMutating}
              hidden={isHalfDetent}
            />
          ) : null}
          {headChangedNotice ? (
            <View className="rounded-md border border-destructive bg-red-50 dark:bg-red-950 px-2.5 py-1.5">
              <Text className="text-xs text-destructive">{headChangedNotice}</Text>
            </View>
          ) : null}
          {!headChangedNotice && inlineError && inlineErrorKind !== 'reconnect' ? (
            <View className="rounded-md border border-destructive bg-red-50 dark:bg-red-950 px-2.5 py-1.5">
              <Text className="text-xs text-destructive">{inlineError}</Text>
            </View>
          ) : null}
          {inlineErrorKind === 'reconnect' ? (
            <>
              <AccessibleStatus message={inlineError} tone="status" className="text-xs" />
              <PrReviewReconnectNotice onConnectionRestored={onConnectionRestored} />
            </>
          ) : null}
        </View>
      </View>

      <PrFormSheetFooter>
        <Button
          onPress={onConfirm}
          loading={isMutating}
          disabled={
            noMethodsAllowed ||
            Boolean(headChangedNotice) ||
            inlineErrorKind === 'non-retryable' ||
            inlineErrorKind === 'reconnect'
          }
          accessibilityLabel={submitLabel}
        >
          <Text>{submitLabel}</Text>
        </Button>
        <Button
          variant="ghost"
          onPress={onDismiss}
          disabled={isMutating}
          className="mt-2"
          accessibilityLabel={t('common.discard')}
        >
          <Text>{t('common.discard')}</Text>
        </Button>
      </PrFormSheetFooter>
    </>
  );
}
