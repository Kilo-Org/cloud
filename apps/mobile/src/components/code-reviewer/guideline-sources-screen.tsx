import { useRouter } from 'expo-router';
import { type TFunction } from 'i18next';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import Animated, { LinearTransition } from 'react-native-reanimated';

import {
  GuidelineSourcesEditor,
  GuidelineSourcesSkeleton,
} from '@/components/code-reviewer/guideline-sources-editor';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import {
  formatGuidelineSourceRepositories,
  type GuidelineSourceValidationError,
  isGuidelineSourcesDirty,
  MAX_GUIDELINE_SOURCE_REPOSITORIES,
  parseGuidelineSourceRepositories,
} from '@/lib/code-reviewer-guideline-sources';
import { type ReviewerPlatform } from '@/lib/code-reviewer-config';
import { selectReducedMotionEntrance, useMotionPolicy } from '@/lib/a11y/motion';
import { useReviewConfig, useSaveReviewConfig } from '@/lib/hooks/use-code-reviewer';
import { queryBodyFailure, useQueryBodyState } from '@/lib/hooks/use-query-body-state';
import {
  type SettingsBackGuardSaveOutcome,
  useSettingsBackGuard,
} from '@/lib/hooks/use-settings-back-guard';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

function formatValidationError(error: GuidelineSourceValidationError, t: TFunction): string {
  if (error.kind === 'too-many') {
    return t('codeReviewer.guidelineSources.tooMany', {
      count: error.count,
      max: MAX_GUIDELINE_SOURCE_REPOSITORIES,
    });
  }
  return t('codeReviewer.guidelineSources.invalid', { repository: error.preview });
}

export function GuidelineSourcesScreen({
  scope,
  platform,
}: Readonly<{ scope: string; platform: ReviewerPlatform }>) {
  const router = useRouter();
  const { t } = useTranslation();
  const { reducedMotion } = useMotionPolicy();
  const config = useReviewConfig(scope, platform);
  const configBody = useQueryBodyState(config);
  const { data } = config;
  const failure = queryBodyFailure(configBody, config.isFetching);
  const save = useSaveReviewConfig(scope, platform);

  const [dirty, setDirty] = useState(false);
  const [valid, setValid] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const hydratedRef = useRef(false);
  const initialRef = useRef<string[]>([]);
  const draftRef = useRef('');

  useEffect(() => {
    if (hydratedRef.current || data == null) {
      return;
    }
    hydratedRef.current = true;
    const stored = data.reviewGuidelineSourceRepositories;
    initialRef.current = stored;
    draftRef.current = formatGuidelineSourceRepositories(stored);
    setEmpty(stored.length === 0);
  }, [data]);

  const handleChangeText = (text: string) => {
    const parsed = parseGuidelineSourceRepositories(text);
    setDirty(isGuidelineSourcesDirty(text, initialRef.current));
    setValid(parsed.success);
    setEmpty(parsed.success && parsed.data.length === 0);
    setError(parsed.success ? null : formatValidationError(parsed.error, t));
  };

  const handleSave = async (): Promise<SettingsBackGuardSaveOutcome> => {
    const parsed = parseGuidelineSourceRepositories(draftRef.current);
    if (!parsed.success) {
      setValid(false);
      setError(formatValidationError(parsed.error, t));
      return 'declined';
    }
    await save.mutateAsync({ reviewGuidelineSourceRepositories: parsed.data });
    initialRef.current = parsed.data;
    setDirty(false);
    setValid(true);
    setEmpty(parsed.data.length === 0);
    setError(null);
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
        // The save mutation's centralized onError already toasted; keep the
        // editor mounted with the draft.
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
                initial={formatGuidelineSourceRepositories(data.reviewGuidelineSourceRepositories)}
                error={error}
                showEmptyHint={empty}
                pending={save.isPending}
                onChangeText={handleChangeText}
                onSave={handlePressSave}
                draftRef={draftRef}
              />
            )}
          </Animated.View>
        </TabScreenScrollView>
      )}
    </View>
  );
}
