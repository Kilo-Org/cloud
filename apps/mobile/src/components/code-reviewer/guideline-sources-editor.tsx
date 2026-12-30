import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, type TextInputInstance, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { FolderGit2, X } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import {
  COMPACT_CONTROL_BOX_CLASS,
  COMPACT_CONTROL_HIT_SLOP_DP,
  TOUCH_TARGET_CLASS,
} from '@/lib/a11y/tap-target';
import {
  decideGuidelineSourceAdd,
  type GuidelineSourceAddError,
  MAX_GUIDELINE_SOURCE_REPOSITORIES,
} from '@/lib/code-reviewer-guideline-sources';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

export function GuidelineSourcesSkeleton() {
  return (
    <View className="gap-6">
      <View className="gap-2">
        <Skeleton className="h-4 w-full rounded" />
        <Skeleton className="h-4 w-full rounded" />
        <Skeleton className="h-4 w-full rounded" />
        <Skeleton className="h-4 w-2/3 rounded" />
      </View>
      <View className="gap-1.5">
        <Skeleton className="h-5 w-24 rounded" />
        <View className="flex-row items-center gap-2">
          <Skeleton className="h-11 flex-1 rounded-md" />
          <Skeleton className="h-11 w-16 rounded-md" />
        </View>
      </View>
      <View className="gap-3">
        <Skeleton className="h-4 w-24 rounded" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </View>
    </View>
  );
}

export function GuidelineSourcesEditor({
  sources,
  disabled = false,
  onAdd,
  onRemove,
}: Readonly<{
  sources: readonly string[];
  disabled?: boolean;
  onAdd: (source: string) => void;
  onRemove: (source: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  // GitHub owner/repo slugs are ASCII identifiers, so a localized example
  // that translates the slug would show an invalid value in RTL locales.
  const repositoryExample = 'acme/review-guidelines';
  const localizedPlaceholder = t('codeReviewer.guidelineSources.placeholder');
  const placeholder = /^[\u0020-\u007E]+$/.test(localizedPlaceholder)
    ? localizedPlaceholder
    : repositoryExample;
  const inputRef = useRef<TextInputInstance | null>(null);
  // Uncontrolled per apps/mobile/AGENTS.md "Text inputs": raw text lives in a
  // ref and state holds only the derived Add-button state and validation error.
  const draftRef = useRef('');
  const [hasText, setHasText] = useState(false);
  const [error, setError] = useState<GuidelineSourceAddError | null>(null);

  const clearInput = () => {
    draftRef.current = '';
    inputRef.current?.clear();
    setHasText(false);
    setError(null);
  };

  const submit = () => {
    if (disabled) {
      return;
    }
    const decision = decideGuidelineSourceAdd({
      value: draftRef.current,
      existingSources: sources,
    });
    if (decision.accepted) {
      onAdd(decision.source);
      clearInput();
      return;
    }
    if (decision.silent) {
      clearInput();
      return;
    }
    setError(decision.error);
  };

  let errorMessage: string | null = null;
  if (error === 'invalid') {
    errorMessage = t('codeReviewer.guidelineSources.invalid');
  } else if (error === 'limit') {
    errorMessage = t('codeReviewer.guidelineSources.limit', {
      max: MAX_GUIDELINE_SOURCE_REPOSITORIES,
    });
  }

  return (
    <View className="gap-6">
      <Text variant="muted">{t('codeReviewer.guidelineSources.hint')}</Text>
      {disabled ? (
        <Text variant="caption">{t('securityAgent.sla.permissionNote')}</Text>
      ) : (
        <View className="gap-1.5">
          <FormFieldLabel label={t('codeReviewer.guidelineSources.fieldLabel')} />
          <View className="flex-row items-center gap-2">
            <Input
              ref={inputRef}
              className={cn(
                TOUCH_TARGET_CLASS,
                'flex-1 rounded-md border border-input bg-background pl-3 pr-3 text-sm text-foreground'
              )}
              placeholder={placeholder}
              accessibilityLabel={t('codeReviewer.guidelineSources.fieldLabel')}
              editable
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              onChangeText={text => {
                draftRef.current = text;
                setHasText(text.trim() !== '');
                if (error !== null) {
                  setError(null);
                }
              }}
              onSubmitEditing={submit}
            />
            <Button
              disabled={!hasText}
              accessibilityLabel={t('codeReviewer.guidelineSources.add')}
              onPress={submit}
            >
              <Text>{t('codeReviewer.guidelineSources.add')}</Text>
            </Button>
          </View>
          <AccessibleStatus message={errorMessage} className="text-xs" />
        </View>
      )}
      <Section label={t('codeReviewer.guidelineSources.listLabel')}>
        {sources.length === 0 ? (
          <EmptyState
            placement="top"
            icon={FolderGit2}
            title={t('codeReviewer.guidelineSources.emptyTitle')}
          />
        ) : (
          <RowGroup leadingTile>
            {sources.map(source => (
              <RowFrame
                key={source}
                icon={FolderGit2}
                title={source}
                trailing={
                  disabled
                    ? undefined
                    : {
                        kind: 'node',
                        target: true,
                        node: (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('codeReviewer.guidelineSources.remove', {
                              source,
                            })}
                            hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
                            onPress={() => {
                              onRemove(source);
                            }}
                            className={cn(
                              COMPACT_CONTROL_BOX_CLASS,
                              'rounded-md active:opacity-60'
                            )}
                          >
                            <X size={16} color={colors.mutedForeground} />
                          </Pressable>
                        ),
                      }
                }
              />
            ))}
          </RowGroup>
        )}
      </Section>
    </View>
  );
}
