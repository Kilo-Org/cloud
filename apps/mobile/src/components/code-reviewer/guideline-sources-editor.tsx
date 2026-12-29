import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { InputAccessoryView, Keyboard, Pressable, View } from 'react-native';
import Animated, { FadeOut } from 'react-native-reanimated';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { Input } from '@/components/ui/input';
import { InputFrame } from '@/components/ui/input-frame';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import { guidelineSourcePlaceholder } from '@/lib/code-reviewer-guideline-sources';
import { codeFieldTextStyle } from '@/lib/rtl-text';

// One id per mounted editor: iOS binds an accessory to the first matching text
// input in the window, so a shared constant id lets one mounted editor take
// another's Done bar.
const GUIDELINE_SOURCES_DONE_ACCESSORY_ID = 'guideline-sources-editor-done';

// Multiline fields keep physical padding and an explicit line height inside
// the shared bordered surface (apps/mobile/AGENTS.md "Text inputs").
const GUIDELINE_SOURCES_FIELD_CLASS =
  'min-h-32 max-h-56 pl-3 pr-3 pt-2.5 pb-2.5 text-sm leading-[1.25rem] text-foreground';

/** Loading placeholder for the guideline sources editor at its loaded geometry. */
export function GuidelineSourcesSkeleton() {
  const { reducedMotion } = useMotionPolicy();
  return (
    <Animated.View
      exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(150))}
      className="gap-4"
    >
      <View className="gap-3">
        <View className="gap-1">
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
          <Skeleton className="h-4 w-full rounded bg-muted-soft" />
          <Skeleton className="h-4 w-2/3 rounded bg-muted-soft" />
        </View>
        <View className="gap-1.5">
          <Skeleton className="h-4 w-52 max-w-full rounded bg-muted-soft" />
          <Skeleton className="h-32 w-full rounded-md bg-muted-soft" />
        </View>
      </View>
      <Skeleton className="h-12 w-full rounded-md bg-muted-soft" />
    </Animated.View>
  );
}

export function GuidelineSourcesEditor({
  initial,
  error,
  showEmptyHint,
  pending,
  onChangeText,
  onSave,
  draftRef,
}: Readonly<{
  // Uncontrolled defaultValue plus a caller-owned draft ref; only derived
  // dirty/valid/empty state reaches React state.
  initial: string;
  error: string | null;
  showEmptyHint: boolean;
  pending: boolean;
  onChangeText: (text: string) => void;
  onSave: () => void;
  draftRef: { current: string };
}>) {
  const { t } = useTranslation();
  const accessoryId = `${GUIDELINE_SOURCES_DONE_ACCESSORY_ID}${useId()}`;
  const placeholder = guidelineSourcePlaceholder(t('codeReviewer.guidelineSources.placeholder'));

  return (
    // No entrance animation on the loaded body: an overwritten/cancelled
    // Reanimated entrance can leave the field mounted at opacity 0.
    <View className="gap-4">
      <View className="gap-3">
        <Text variant="muted" className="text-left">
          {t('codeReviewer.guidelineSources.description')}
        </Text>
        <View className="gap-1.5">
          <FormFieldLabel label={t('codeReviewer.guidelineSources.fieldLabel')} />
          <InputFrame className={error !== null ? 'border-destructive' : undefined}>
            <Input
              className={GUIDELINE_SOURCES_FIELD_CLASS}
              style={codeFieldTextStyle()}
              accessibilityLabel={t('codeReviewer.guidelineSources.fieldLabel')}
              multiline
              textAlignVertical="top"
              inputAccessoryViewID={accessoryId}
              placeholder={placeholder}
              defaultValue={initial}
              onChangeText={text => {
                draftRef.current = text;
                onChangeText(text);
              }}
            />
          </InputFrame>
          {error !== null ? (
            <AccessibleStatus message={error} tone="error" className="text-left" />
          ) : null}
          {error === null && showEmptyHint ? (
            <Text variant="muted" className="text-left">
              {t('codeReviewer.guidelineSources.emptyHint')}
            </Text>
          ) : null}
        </View>
      </View>
      {/* eslint-disable-next-line typescript-eslint/no-deprecated -- the iOS Done bar needs the keyboard accessory view this SDK still exports */}
      <InputAccessoryView nativeID={accessoryId}>
        <View className="flex-row justify-end bg-background px-4 py-2">
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('common.done')}
            onPress={() => {
              Keyboard.dismiss();
            }}
            className="px-3 py-2 active:opacity-70"
          >
            <Text className="text-sm font-medium text-primary">{t('common.done')}</Text>
          </Pressable>
        </View>
      </InputAccessoryView>
      <Button disabled={pending} onPress={onSave}>
        <Text>{t('common.save')}</Text>
      </Button>
    </View>
  );
}
