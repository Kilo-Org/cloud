import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, type TextInputInstance, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { GitBranch, X } from '@/components/ui/icons';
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
  decideExcludedBranchAdd,
  decideGlobalExcludedBranchAdd,
  type ExcludedBranchAddError,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@/lib/code-reviewer-excluded-branches';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

export function ExcludedBranchesSkeleton() {
  return (
    <View className="gap-6">
      <Skeleton className="h-5 w-full max-w-sm rounded" />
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

export function ExcludedBranchesEditor({
  branches,
  disabled = false,
  scope = 'global',
  repositoryEntryCount = 0,
  onAdd,
  onRemove,
}: Readonly<{
  branches: readonly string[];
  disabled?: boolean;
  scope?: 'global' | 'repository';
  repositoryEntryCount?: number;
  onAdd: (branch: string) => void;
  onRemove: (branch: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const inputRef = useRef<TextInputInstance | null>(null);
  // Uncontrolled per apps/mobile/AGENTS.md "Text inputs": raw text lives in a
  // ref and state holds only the derived Add-button state and validation error.
  const draftRef = useRef('');
  const [hasText, setHasText] = useState(false);
  const [error, setError] = useState<ExcludedBranchAddError | null>(null);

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
    const decision =
      scope === 'global'
        ? decideGlobalExcludedBranchAdd({
            value: draftRef.current,
            existingBranches: branches,
          })
        : decideExcludedBranchAdd({
            value: draftRef.current,
            scope,
            existingBranches: branches,
            createsRepositoryEntry: branches.length === 0,
            repositoryEntryCount,
          });
    if (decision.accepted) {
      onAdd(decision.branch);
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
    errorMessage = t('codeReviewer.excludedBranches.invalid');
  } else if (error === 'limit') {
    if (scope === 'global') {
      errorMessage = t('codeReviewer.excludedBranches.limit', { max: MAX_EXCLUDED_BASE_BRANCHES });
    } else if (
      branches.length === 0 &&
      repositoryEntryCount >= MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES
    ) {
      errorMessage = t('codeReviewer.excludedBranches.repoLimit', {
        max: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      });
    } else {
      errorMessage = t('codeReviewer.excludedBranches.repoBranchLimit', {
        max: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
      });
    }
  }

  return (
    <View className="gap-6">
      <Text variant="muted">
        {t(
          scope === 'global'
            ? 'codeReviewer.excludedBranches.hint'
            : 'codeReviewer.excludedBranches.repoHint'
        )}
      </Text>
      {disabled ? (
        <Text variant="caption">{t('securityAgent.sla.permissionNote')}</Text>
      ) : (
        <View className="gap-1.5">
          <FormFieldLabel label={t('codeReviewer.excludedBranches.fieldLabel')} />
          <View className="flex-row items-center gap-2">
            <Input
              ref={inputRef}
              className={cn(
                TOUCH_TARGET_CLASS,
                'flex-1 rounded-md border border-input bg-background pl-3 pr-3 text-sm text-foreground'
              )}
              placeholder={t('codeReviewer.excludedBranches.placeholder')}
              accessibilityLabel={t('codeReviewer.excludedBranches.fieldLabel')}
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
              accessibilityLabel={t('codeReviewer.excludedBranches.add')}
              onPress={submit}
            >
              <Text>{t('codeReviewer.excludedBranches.add')}</Text>
            </Button>
          </View>
          <AccessibleStatus message={errorMessage} className="text-xs" />
        </View>
      )}
      <Section label={t('codeReviewer.excludedBranches.listLabel')}>
        {branches.length === 0 ? (
          <EmptyState
            placement="top"
            icon={GitBranch}
            title={t('codeReviewer.excludedBranches.emptyTitle')}
          />
        ) : (
          <RowGroup leadingTile>
            {branches.map(branch => (
              <RowFrame
                key={branch}
                icon={GitBranch}
                title={branch}
                trailing={
                  disabled
                    ? undefined
                    : {
                        kind: 'node',
                        target: true,
                        node: (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('codeReviewer.excludedBranches.remove', {
                              branch,
                            })}
                            hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
                            onPress={() => {
                              onRemove(branch);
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
