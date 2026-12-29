import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, type TextInputInstance, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { QueryError } from '@/components/query-error';
import { SheetHeader } from '@/components/sheet-header';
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
  decideRepositoryExcludedBranchAdd,
  type ExcludedBranchAddError,
  MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
  MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
} from '@/lib/code-reviewer-excluded-branches';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/** A repository whose per-repository skipped branches can be edited. */
export type RepositoryExcludedBranchesTarget = Readonly<{ id: number | string; fullName: string }>;

/**
 * The skipped-branches editor for one repository: the shared body used by the
 * sheet and by the development fixture. The text field stays uncontrolled per
 * AGENTS.md, so raw input lives in a ref and state owns only the derived button
 * and inline validation message.
 */
export function RepositoryExcludedBranchesBody({
  repositoryName,
  branches,
  loading = false,
  error = false,
  onRetry,
  disabled = false,
  onAdd,
  onRemove,
}: Readonly<{
  repositoryName?: string;
  branches: readonly string[];
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  disabled?: boolean;
  onAdd: (branch: string) => void;
  onRemove: (branch: string) => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const inputRef = useRef<TextInputInstance | null>(null);
  const draftRef = useRef('');
  const [hasText, setHasText] = useState(false);
  const [addError, setAddError] = useState<ExcludedBranchAddError | null>(null);

  if (loading) {
    return (
      <View className="gap-6">
        <Skeleton className="h-5 w-full max-w-sm rounded" />
        <Skeleton className="h-11 w-full rounded-md" />
        <Skeleton className="h-24 w-full rounded-xl" />
      </View>
    );
  }

  if (error) {
    return <QueryError variant="server" onRetry={onRetry} placement="top" compact inset="none" />;
  }

  const removeTrailing = (branch: string) => ({
    kind: 'node' as const,
    target: true,
    node: (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('codeReviewer.excludedBranches.remove', { branch })}
        hitSlop={COMPACT_CONTROL_HIT_SLOP_DP}
        onPress={() => {
          onRemove(branch);
        }}
        className={cn(COMPACT_CONTROL_BOX_CLASS, 'rounded-md active:opacity-60')}
      >
        <X size={16} color={colors.mutedForeground} />
      </Pressable>
    ),
  });

  const clearInput = () => {
    draftRef.current = '';
    inputRef.current?.clear();
    setHasText(false);
    setAddError(null);
  };

  const submit = () => {
    if (disabled) {
      return;
    }
    const decision = decideRepositoryExcludedBranchAdd({
      value: draftRef.current,
      existingBranches: branches,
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
    setAddError(decision.error);
  };

  let errorMessage: string | null = null;
  if (addError === 'invalid') {
    errorMessage = t('codeReviewer.excludedBranches.invalid');
  }
  if (addError === 'limit') {
    errorMessage = t('codeReviewer.repoExcludedBranches.limit', {
      max: MAX_EXCLUDED_BASE_BRANCHES_PER_REPOSITORY,
    });
  }

  return (
    <View className="gap-6">
      {repositoryName ? <Text variant="muted">{repositoryName}</Text> : null}
      <Text variant="muted">{t('codeReviewer.repoExcludedBranches.hint')}</Text>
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
                if (addError !== null) {
                  setAddError(null);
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
            title={t('codeReviewer.repoExcludedBranches.emptyTitle')}
          />
        ) : (
          <RowGroup leadingTile>
            {branches.map(branch => (
              <RowFrame
                key={branch}
                icon={GitBranch}
                title={branch}
                trailing={disabled ? undefined : removeTrailing(branch)}
              />
            ))}
          </RowGroup>
        )}
      </Section>
    </View>
  );
}

/**
 * Per-repository skipped base branches sheet. Edits a local draft and commits
 * the whole repository entry once through `onSave`; the parent patches only
 * `repositoryExcludedBaseBranches` so the owner-wide list stays untouched.
 */
export function RepositoryExcludedBranchesSheet({
  visible,
  repository,
  branches,
  loading = false,
  error = false,
  onRetry,
  disabled = false,
  saving = false,
  saveError = null,
  onSave,
  onClose,
}: Readonly<{
  visible: boolean;
  repository: RepositoryExcludedBranchesTarget;
  branches: readonly string[];
  loading?: boolean;
  error?: boolean;
  onRetry?: () => void;
  disabled?: boolean;
  saving?: boolean;
  saveError?: 'limit' | null;
  onSave: (branches: string[]) => void;
  onClose: () => void;
}>) {
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState<string[]>(() => [...branches]);

  return (
    <SessionPageSheet visible={visible} onClose={onClose}>
      <SheetHeader
        title={t('codeReviewer.repoExcludedBranches.title')}
        eyebrow={repository.fullName}
        onDone={() => {
          if (!disabled && !saving) {
            onSave([...draft]);
          }
        }}
        onCancel={onClose}
        doneLabel={t('common.save')}
        doneDisabled={disabled}
        doneBusy={saving}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <AccessibleStatus
          message={
            saveError === 'limit'
              ? t('codeReviewer.repoExcludedBranches.repositoryLimit', {
                  max: MAX_REPOSITORY_EXCLUDED_BASE_BRANCHES,
                })
              : null
          }
          className="mb-3 text-xs"
        />
        <RepositoryExcludedBranchesBody
          branches={draft}
          loading={loading}
          error={error}
          onRetry={onRetry}
          disabled={disabled || saving}
          onAdd={branch => {
            setDraft(current => [...current, branch]);
          }}
          onRemove={branch => {
            setDraft(current => current.filter(item => item !== branch));
          }}
        />
        <View style={{ height: insets.bottom }} className="bg-background" />
      </ScrollView>
    </SessionPageSheet>
  );
}
