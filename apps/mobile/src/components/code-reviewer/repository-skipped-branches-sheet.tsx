import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SessionPageSheet } from '@/components/agents/session-page-sheet';
import { EmptyState } from '@/components/empty-state';
import { SheetHeader } from '@/components/sheet-header';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { GitBranch } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import {
  type BranchExclusionAddValidation,
  branchListsEqual,
  validateBranchExclusionAdd,
} from '@/lib/code-reviewer-branch-exclusions';
import { REWRITTEN_INPUT_AUTO_CORRECT } from '@/lib/input-suggestions';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

type RepositorySkippedBranchesSheetProps = Readonly<{
  repositoryFullName: string;
  branches: readonly string[];
  repositoryEntryCount?: number;
  onClose: () => void;
  onSave: (branches: string[]) => Promise<void>;
  /** Design-gate fixture seam for the inline save-error state. */
  initialSaveError?: string | null;
  /** Design-gate fixture seam for the in-flight save state. */
  initiallySaving?: boolean;
}>;

const VALIDATION_ERROR_KEYS = {
  blank: 'codeReviewer.repoSkippedBranches.errorBlank',
  invalid: 'codeReviewer.repoSkippedBranches.errorInvalid',
  duplicate: 'codeReviewer.repoSkippedBranches.errorDuplicate',
  'branch-limit': 'codeReviewer.repoSkippedBranches.errorBranchLimit',
  'repository-limit': 'codeReviewer.repoSkippedBranches.errorRepositoryLimit',
} satisfies Record<Extract<BranchExclusionAddValidation, { ok: false }>['reason'], string>;

function validationErrorMessageKey(
  reason: Extract<BranchExclusionAddValidation, { ok: false }>['reason']
): string {
  return VALIDATION_ERROR_KEYS[reason];
}

/**
 * Per-repository skipped base branches editor. The sheet edits a local draft
 * of one repository's list and commits the whole list through `onSave`, so
 * the owner-wide `excludedBaseBranches` field is never touched.
 */
export function RepositorySkippedBranchesSheet({
  repositoryFullName,
  branches,
  repositoryEntryCount = 0,
  onClose,
  onSave,
  initialSaveError = null,
  initiallySaving = false,
}: Readonly<RepositorySkippedBranchesSheetProps>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const insets = useSafeAreaInsets();
  // The stored list is the baseline for the dirty check; later re-renders from
  // an optimistic cache write must not overwrite the draft under the editor.
  const [baseline] = useState(() => [...branches]);
  const [draft, setDraft] = useState(() => [...branches]);
  const [inputRevision, setInputRevision] = useState(0);
  const inputRef = useRef<TextInput>(null);
  const inputTextRef = useRef('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(initialSaveError);
  const [isSaving, setIsSaving] = useState(initiallySaving);

  const dirty = !branchListsEqual(draft, baseline);

  const requestClose = () => {
    if (isSaving) {
      return;
    }
    if (!dirty) {
      onClose();
      return;
    }
    confirm({
      title: t('common.discardChangesTitle'),
      message: t('common.discardChangesMessage'),
      confirmLabel: t('common.discard'),
      cancelLabel: t('common.keepEditing'),
      onConfirm: onClose,
    });
  };

  const requestDismiss = (): boolean => {
    if (isSaving) {
      return false;
    }
    if (!dirty) {
      return true;
    }
    confirm({
      title: t('common.discardChangesTitle'),
      message: t('common.discardChangesMessage'),
      confirmLabel: t('common.discard'),
      cancelLabel: t('common.keepEditing'),
      onConfirm: onClose,
    });
    return false;
  };

  const addBranch = () => {
    const result = validateBranchExclusionAdd(draft, inputTextRef.current, {
      createsRepositoryEntry: baseline.length === 0,
      repositoryEntryCount,
    });
    if (!result.ok) {
      setValidationError(t(validationErrorMessageKey(result.reason)));
      return;
    }
    setDraft(current => [...current, result.branch]);
    inputTextRef.current = '';
    inputRef.current?.clear();
    setInputRevision(current => current + 1);
    setValidationError(null);
    setSaveError(null);
  };

  const removeBranch = (branch: string) => {
    setDraft(current => current.filter(item => item !== branch));
    setValidationError(null);
    setSaveError(null);
  };

  const submit = async () => {
    if (isSaving) {
      return;
    }
    setValidationError(null);
    setSaveError(null);
    setIsSaving(true);
    try {
      await onSave([...draft]);
      setIsSaving(false);
      onClose();
    } catch {
      setIsSaving(false);
      setSaveError(t('codeReviewer.repoSkippedBranches.saveFailed'));
    }
  };

  return (
    <SessionPageSheet visible onClose={requestClose} onRequestDismiss={requestDismiss}>
      <SheetHeader
        title={t('codeReviewer.repoSkippedBranches.sheetTitle')}
        eyebrow={repositoryFullName}
        onDone={() => {
          void submit();
        }}
        onCancel={requestClose}
        doneLabel={t('common.save')}
        doneDisabled={isSaving}
        doneBusy={isSaving}
        disabled={isSaving}
        topInset="ios-page-sheet"
      />
      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('codeReviewer.repoSkippedBranches.sheetDescription')}</Text>

        {draft.length === 0 ? (
          <EmptyState
            compact
            placement="top"
            align="start"
            icon={GitBranch}
            title={t('codeReviewer.repoSkippedBranches.emptyTitle')}
            description={t('codeReviewer.repoSkippedBranches.emptyDescription')}
          />
        ) : (
          <RowGroup>
            {draft.map(branch => (
              <RowFrame
                key={branch}
                icon={GitBranch}
                title={branch}
                disabled={isSaving}
                trailing={{
                  kind: 'action',
                  label: t('common.remove'),
                  tone: 'neutral',
                  disabled: isSaving,
                  accessibilityLabel: t('codeReviewer.repoSkippedBranches.removeLabel', {
                    branch,
                  }),
                  onPress: () => {
                    removeBranch(branch);
                  },
                }}
              />
            ))}
          </RowGroup>
        )}

        <View className="gap-2">
          <Text className="text-sm font-medium">
            {t('codeReviewer.repoSkippedBranches.addLabel')}
          </Text>
          <View className="flex-row items-center gap-2 rounded-md border border-input bg-background pr-1">
            <Input
              key={inputRevision}
              ref={inputRef}
              editable={!isSaving}
              defaultValue=""
              autoCorrect={REWRITTEN_INPUT_AUTO_CORRECT}
              autoCapitalize="none"
              placeholder={t('codeReviewer.repoSkippedBranches.addPlaceholder')}
              accessibilityLabel={t('codeReviewer.repoSkippedBranches.addLabel')}
              returnKeyType="done"
              submitBehavior="submit"
              onChangeText={value => {
                inputTextRef.current = value;
                if (validationError !== null) {
                  setValidationError(null);
                }
              }}
              onSubmitEditing={() => {
                addBranch();
              }}
              className="min-w-0 flex-1 text-sm text-foreground"
            />
            <Button
              variant="outline"
              size="sm"
              disabled={isSaving}
              accessibilityLabel={t('codeReviewer.repoSkippedBranches.addAction')}
              onPress={() => {
                addBranch();
              }}
            >
              <Text>{t('codeReviewer.repoSkippedBranches.addAction')}</Text>
            </Button>
          </View>
        </View>

        <AccessibleStatus className="text-sm" message={validationError ?? saveError} />
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-background" />
      {dialog}
    </SessionPageSheet>
  );
}
