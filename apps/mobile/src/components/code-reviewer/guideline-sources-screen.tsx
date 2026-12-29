import { type TFunction } from 'i18next';
import { useRouter } from 'expo-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { InputAccessoryView, Keyboard, Pressable, View } from 'react-native';
import Animated, { FadeOut, LinearTransition } from 'react-native-reanimated';

import { QueryError } from '@/components/query-error';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { Input } from '@/components/ui/input';
import { InputFrame } from '@/components/ui/input-frame';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import {
  type GuidelineSourceParseResult,
  MAX_GUIDELINE_SOURCE_REPOSITORIES,
  parseGuidelineSourceRepositories,
} from '@/lib/code-reviewer-guideline-sources';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { useReviewConfig, useSaveReviewConfig } from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import {
  type SettingsBackGuardSaveOutcome,
  useSettingsBackGuard,
} from '@/lib/hooks/use-settings-back-guard';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const GUIDELINE_SOURCES_FIELD_CLASS =
  'min-h-32 max-h-56 pl-3 pr-3 pt-2.5 pb-2.5 text-sm leading-[1.25rem] text-foreground';

function validationMessage(result: GuidelineSourceParseResult, t: TFunction): string | null {
  if (result.success) {
    return null;
  }
  if (result.reason === 'tooMany') {
    return t('codeReviewer.guidelineSources.tooMany', {
      entered: result.count,
      max: MAX_GUIDELINE_SOURCE_REPOSITORIES,
    });
  }
  return t('codeReviewer.guidelineSources.invalid', { repository: result.preview });
}

function sameRepositories(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function draftIsDirty({
  draft,
  initial,
  text,
  initialText,
}: Readonly<{
  draft: GuidelineSourceParseResult;
  initial: GuidelineSourceParseResult;
  text: string;
  initialText: string;
}>): boolean {
  if (draft.success && initial.success) {
    return !sameRepositories(draft.data, initial.data);
  }
  return text.trim() !== initialText.trim();
}

export function GuidelineSourcesSkeleton() {
  const { reducedMotion } = useMotionPolicy();
  return (
    <Animated.View
      exiting={selectReducedMotionEntrance(reducedMotion, FadeOut.duration(150))}
      className="gap-6"
    >
      <Skeleton className="h-32 w-full rounded-md bg-muted-soft" />
      <Skeleton className="h-12 w-full rounded-md bg-muted-soft" />
    </Animated.View>
  );
}

export function GuidelineSourcesEditor({
  initialValue,
  pending,
  draftRef,
  onStateChange,
  onSave,
}: Readonly<{
  initialValue: string;
  pending: boolean;
  draftRef: { current: string };
  onStateChange: (state: { dirty: boolean; valid: boolean }) => void;
  onSave: () => void;
}>) {
  const { t } = useTranslation();
  const accessoryId = `guideline-sources-done-${useId()}`;
  const [initialResult] = useState(() => parseGuidelineSourceRepositories(initialValue));
  const [dirty, setDirty] = useState(false);
  const [valid, setValid] = useState(initialResult.success);
  const [error, setError] = useState<string | null>(() => validationMessage(initialResult, t));
  const errorVisibleRef = useRef(!initialResult.success);

  const publish = (nextDirty: boolean, nextValid: boolean) => {
    setDirty(nextDirty);
    setValid(nextValid);
    onStateChange({ dirty: nextDirty, valid: nextValid });
  };

  const handleChangeText = (text: string) => {
    draftRef.current = text;
    const parsed = parseGuidelineSourceRepositories(text);
    publish(
      draftIsDirty({ draft: parsed, initial: initialResult, text, initialText: initialValue }),
      parsed.success
    );
    if (parsed.success) {
      errorVisibleRef.current = false;
      setError(null);
    } else if (errorVisibleRef.current) {
      setError(validationMessage(parsed, t));
    }
  };

  const handleBlur = () => {
    const parsed = parseGuidelineSourceRepositories(draftRef.current);
    publish(
      draftIsDirty({
        draft: parsed,
        initial: initialResult,
        text: draftRef.current,
        initialText: initialValue,
      }),
      parsed.success
    );
    if (parsed.success) {
      errorVisibleRef.current = false;
      setError(null);
    } else {
      errorVisibleRef.current = true;
      setError(validationMessage(parsed, t));
    }
  };

  const handleSave = () => {
    const parsed = parseGuidelineSourceRepositories(draftRef.current);
    if (!parsed.success) {
      errorVisibleRef.current = true;
      setError(validationMessage(parsed, t));
      publish(dirty, false);
      return;
    }
    onSave();
  };

  return (
    <View className="gap-4">
      <View className="gap-1.5">
        <FormFieldLabel label={t('codeReviewer.guidelineSources.title')} />
        <InputFrame>
          <Input
            className={GUIDELINE_SOURCES_FIELD_CLASS}
            accessibilityLabel={t('codeReviewer.guidelineSources.title')}
            multiline
            textAlignVertical="top"
            inputAccessoryViewID={accessoryId}
            placeholder={t('codeReviewer.guidelineSources.placeholder')}
            defaultValue={initialValue}
            editable={!pending}
            onChangeText={handleChangeText}
            onBlur={handleBlur}
          />
        </InputFrame>
        <Text variant="muted">{t('codeReviewer.guidelineSources.help')}</Text>
        <AccessibleStatus message={error} className="text-sm" />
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
      <Button disabled={pending || !valid} onPress={handleSave}>
        <Text>{t('common.save')}</Text>
      </Button>
    </View>
  );
}

export function GuidelineSourcesScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const router = useRouter();
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const { data } = config;
  const failure = queryBodyFailure(configBody, config.isFetching);
  const save = useSaveReviewConfig(scope, platform);
  const { reducedMotion } = useMotionPolicy();
  const { t } = useTranslation();
  const [dirty, setDirty] = useState(false);
  const [valid, setValid] = useState(true);
  const hydratedRef = useRef(false);
  const draftRef = useRef('');

  useEffect(() => {
    if (hydratedRef.current || data == null) {
      return;
    }
    hydratedRef.current = true;
    const initialText = data.reviewGuidelineSourceRepositories.join('\n');
    draftRef.current = initialText;
    setValid(parseGuidelineSourceRepositories(initialText).success);
  }, [data]);

  const handleSave = async (): Promise<SettingsBackGuardSaveOutcome> => {
    const parsed = parseGuidelineSourceRepositories(draftRef.current);
    if (!parsed.success) {
      return 'declined';
    }
    await save.mutateAsync({ reviewGuidelineSourceRepositories: parsed.data });
    setDirty(false);
    setValid(true);
    return 'saved';
  };

  const { onBack, skipNextGuardRef, dialog } = useSettingsBackGuard({
    dirty,
    valid,
    onSave: handleSave,
  });

  const handlePressSave = () => {
    void (async () => {
      try {
        if ((await handleSave()) === 'declined') {
          return;
        }
        skipNextGuardRef.current = true;
        router.back();
      } catch {
        // The save mutation's centralized onError already toasted; the editor
        // stays mounted with the draft.
      }
    })();
  };

  return (
    <View className="flex-1 bg-background">
      <ReviewerHeader title={t('codeReviewer.guidelineSources.title')} onBack={onBack} />
      {dialog}
      {failure ? (
        <QueryError
          variant={failure.variant}
          onRetry={() => {
            failure.onRetry();
          }}
          isRetrying={failure.isRetrying}
        />
      ) : (
        <TabScreenScrollView
          automaticallyAdjustKeyboardInsets
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
        >
          <Animated.View
            layout={selectReducedMotionEntrance(reducedMotion, LinearTransition)}
            className="gap-6"
          >
            {configBody.body.status === 'loading' && <GuidelineSourcesSkeleton />}
            {configBody.body.status === 'ready' && data != null && (
              <GuidelineSourcesEditor
                initialValue={data.reviewGuidelineSourceRepositories.join('\n')}
                pending={save.isPending}
                draftRef={draftRef}
                onStateChange={state => {
                  setDirty(state.dirty);
                  setValid(state.valid);
                }}
                onSave={handlePressSave}
              />
            )}
          </Animated.View>
        </TabScreenScrollView>
      )}
    </View>
  );
}
