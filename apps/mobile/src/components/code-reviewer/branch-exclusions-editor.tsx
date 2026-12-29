import { type TFunction } from 'i18next';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, type TextInput, View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { X } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Text } from '@/components/ui/text';
import { LINE_ACTION_HIT_SLOP } from '@/lib/a11y/tap-target';
import {
  type BranchExclusionAddFailure,
  type BranchExclusionAddScope,
  decideBranchExclusionAdd,
  MAX_EXCLUDED_BASE_BRANCHES,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@/lib/code-reviewer-branch-exclusions';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

/**
 * The reusable branch-exclusion editor: one uncontrolled field plus an Add
 * button, inline validation copy and removable branch chips. The owner-wide
 * Skip branches screen and the per-repository sheet share it so validation,
 * caps and chip removal behave identically in both places.
 */
export function BranchExclusionsEditor({
  branches,
  scope,
  label,
  description,
  repositoryEntryCount,
  createsRepositoryEntry = false,
  disabled,
  onAdd,
  onRemove,
}: Readonly<{
  branches: readonly string[];
  scope: BranchExclusionAddScope;
  label: string;
  description?: string;
  repositoryEntryCount: number;
  createsRepositoryEntry?: boolean;
  disabled: boolean;
  onAdd: (branch: string) => void;
  onRemove: (branch: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const inputRef = useRef<TextInput>(null);
  const draftRef = useRef('');
  const [failure, setFailure] = useState<BranchExclusionAddFailure | null>(null);

  const failureMessage = failure === null ? null : branchFailureMessage(failure, t);

  const submit = () => {
    const decision = decideBranchExclusionAdd({
      value: draftRef.current,
      scope,
      existingBranches: branches,
      createsRepositoryEntry,
      repositoryEntryCount,
    });
    if (decision.accepted) {
      onAdd(decision.branch);
      draftRef.current = '';
      inputRef.current?.clear();
      setFailure(null);
      return;
    }
    if (decision.silent) {
      draftRef.current = '';
      inputRef.current?.clear();
      setFailure(null);
      return;
    }
    setFailure(decision.failure);
  };

  return (
    <View className="gap-3">
      <View className="gap-1.5">
        <FormFieldLabel label={label} />
        {description === undefined ? null : <Text variant="caption">{description}</Text>}
      </View>
      <View className="flex-row items-center gap-2">
        <Input
          ref={inputRef}
          className="min-w-0 flex-1 rounded-md border border-input bg-background pl-3 pr-3 text-sm leading-[normal] text-foreground focus:border-ring dark:bg-[#FFFFFF0A]"
          defaultValue=""
          editable={!disabled}
          autoCapitalize="none"
          autoCorrect={false}
          accessibilityLabel={label}
          accessibilityState={{ disabled }}
          placeholder={t('codeReviewer.skipBranches.placeholder')}
          returnKeyType="done"
          onChangeText={value => {
            draftRef.current = value;
            if (failure !== null) {
              setFailure(null);
            }
          }}
          onSubmitEditing={submit}
        />
        <Button disabled={disabled} onPress={submit}>
          <Text>{t('codeReviewer.skipBranches.add')}</Text>
        </Button>
      </View>
      <AccessibleStatus message={failureMessage} className="text-xs" />
      {branches.length === 0 ? (
        <Text variant="caption">{t('codeReviewer.skipBranches.empty')}</Text>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          {branches.map(branch => (
            <Pressable
              key={branch}
              className={cn(
                'min-h-8 flex-row items-center gap-1 rounded-full bg-secondary px-2 active:opacity-70',
                disabled && 'opacity-60'
              )}
              hitSlop={LINE_ACTION_HIT_SLOP}
              disabled={disabled}
              accessibilityRole="button"
              accessibilityLabel={t('codeReviewer.skipBranches.removeLabel', { branch })}
              accessibilityState={{ disabled }}
              onPress={() => {
                onRemove(branch);
              }}
            >
              <Text className="max-w-full text-xs font-medium" numberOfLines={1}>
                {branch}
              </Text>
              <X size={12} color={colors.mutedForeground} />
            </Pressable>
          ))}
        </View>
      )}
    </View>
  );
}

function branchFailureMessage(failure: BranchExclusionAddFailure, t: TFunction): string {
  switch (failure) {
    case 'invalid': {
      return t('codeReviewer.skipBranches.invalid');
    }
    case 'globalLimit': {
      return t('codeReviewer.skipBranches.globalLimit', {
        maximum: MAX_EXCLUDED_BASE_BRANCHES,
      });
    }
    case 'repositoryLimit': {
      return t('codeReviewer.skipBranches.repositoryLimit', {
        maximum: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
      });
    }
    case 'repositoryBranchLimit': {
      return t('codeReviewer.skipBranches.repositoryBranchLimit', {
        maximum: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
      });
    }
    default: {
      return t('codeReviewer.skipBranches.invalid');
    }
  }
}
