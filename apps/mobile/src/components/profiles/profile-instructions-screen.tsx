/* eslint-disable max-lines -- profile-editor instructions: section body, sheet and delete flow share one screen */
import { type Href } from 'expo-router';
import { Fragment, memo, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import {
  InstructionFormSheet,
  type InstructionFormSubmission,
} from '@/components/profiles/instruction-form-sheet';
import {
  type InstructionView,
  InstructionViewSheet,
} from '@/components/profiles/instruction-view-sheet';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import { classifyProfileSaveRefusal } from '@/components/profiles/profile-save-failure';
import { QueryError } from '@/components/query-error';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FileText, Plus, Trash2 } from '@/components/ui/icons';
import { IconTile } from '@/components/ui/icon-tile';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { renderRowTrailing, RowIconAction } from '@/components/ui/row-trailing';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Text } from '@/components/ui/text';
import { NEUTRAL_TINT } from '@/lib/agent-color';
import { HIDDEN_LABEL_PROPS } from '@/lib/a11y/hidden-label';
import { MAX_PROFILE_INSTRUCTIONS } from '@/lib/agent-profile-forms';
import { isolateLtrBidiText } from '@/lib/bidi';
import { useIsLargeFontScale } from '@/lib/font-scale/system-font-scale-context';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import {
  type AgentProfileInstructionMetadataRow,
  useAgentProfileInstruction,
  useAgentProfileInstructionsMetadata,
} from '@/lib/hooks/use-agent-profiles';
import { useAgentProfileInstructionMutations } from '@/lib/hooks/use-agent-profile-instruction-mutations';
import { useCloseEditorOnDeniedPermission } from '@/lib/hooks/use-close-editor-on-denied-permission';
import { useOrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { useProfileFormDraft } from '@/lib/hooks/use-profile-form-draft';
import { useSheetRowTapGuard } from '@/lib/hooks/use-sheet-row-tap-guard';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { hasUsableMessage } from '@/lib/usable-error-message';

/** Stable empty fallback so the derived list is not a new array each render. */
const NO_INSTRUCTIONS: AgentProfileInstructionMetadataRow[] = [];

/** The instruction the sheet edits; `null` opens the sheet in add mode. */
type InstructionTarget = { id: string; name: string };

/** A refused save, and whether it is a failure or an expected limit. */
type SaveFailure = { message: string; tone: 'error' | 'warn' };

type InstructionRowProps = Readonly<{
  instruction: AgentProfileInstructionMetadataRow;
  onToggle?: (instruction: AgentProfileInstructionMetadataRow, enabled: boolean) => void;
  onEdit?: (instruction: AgentProfileInstructionMetadataRow) => void;
  onDelete?: (instruction: AgentProfileInstructionMetadataRow) => void;
  /** Opens the read-only detail sheet. The row uses it only while it is read-only. */
  onView?: (instruction: AgentProfileInstructionMetadataRow) => void;
}>;

/**
 * One instruction row: the rules file name in mono, the enabled switch and
 * delete. The content is the edit action, so the row carries two trailing
 * controls instead of three. The row paints the name only: the path repeats
 * `.kilocode/rules/` and the name's own extension on every row, so it rides the
 * row's spoken name instead of a second painted line — the content press while
 * the row opens the form, the row's own press when it does not.
 *
 * The name is one line at the default font scale, cut in the middle: two files
 * that share a long prefix are told apart by the end of their names, which a
 * tail ellipsis hides. A press on either arm shows the whole name on a surface
 * of its own, so the name never needs a second painted line to be readable: an
 * editable row opens the form, which carries the name in a field, and a
 * read-only row opens the detail sheet, which paints it in full.
 *
 * The read-only row keeps the switch it cannot flip, because whether a rule
 * file is applied is what the member came to read, and it takes no disclosure
 * mark: the title needs every point the trailing cell does not take. That
 * state also rides the row's spoken value: the row's single accessible press
 * hides the switch from a reader on iOS, so the value is what keeps an enabled
 * file from reading the same as a disabled one. The editable row leaves the
 * value unset, because there the switch stays its own stop with its own state.
 */
const InstructionRow = memo(function InstructionRow({
  instruction,
  onToggle,
  onEdit,
  onDelete,
  onView,
}: Readonly<InstructionRowProps>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const contentIsPress = onEdit !== undefined;
  // The row's title anatomy: one line here, two at a large font scale.
  const nameLines = useIsLargeFontScale() ? 2 : 1;
  const rulesPath = `.kilocode/rules/${instruction.name}.md`;
  const contentAccessibilityLabel = contentIsPress
    ? [t('profiles.instructionEdit', { name: instruction.name }), rulesPath].join(', ')
    : undefined;
  const rowAccessibilityLabel = contentIsPress
    ? undefined
    : [instruction.name, rulesPath].join(', ');
  // Both arms hide the painted name: the editable row's content press names the
  // file, and the read-only row's own press names it too. The row keeps one
  // accessible stop per row instead of a text node repeating the name.
  const trailing: ReactNode[] = [
    <Fragment key="enable">
      {renderRowTrailing({
        kind: 'switch',
        value: instruction.enabled,
        accessibilityLabel: instruction.name,
        disabled: onToggle === undefined,
        onValueChange: next => {
          onToggle?.(instruction, next);
        },
      })}
    </Fragment>,
  ];
  if (onDelete !== undefined) {
    trailing.push(
      <RowIconAction
        key="delete"
        label={t('profiles.instructionDelete', { name: instruction.name })}
        onPress={() => {
          onDelete(instruction);
        }}
      >
        <Trash2 size={18} color={colors.mutedForeground} />
      </RowIconAction>
    );
  }
  return (
    <RowFrame
      leading={<IconTile icon={FileText} tint={NEUTRAL_TINT} />}
      pressTarget={contentIsPress ? 'content' : 'row'}
      onPress={
        contentIsPress
          ? () => {
              onEdit(instruction);
            }
          : () => {
              onView?.(instruction);
            }
      }
      contentAccessibilityLabel={contentAccessibilityLabel}
      accessibilityLabel={rowAccessibilityLabel}
      accessibilityValue={
        contentIsPress
          ? undefined
          : { text: instruction.enabled ? t('common.enabled') : t('common.disabled') }
      }
      trailing={{ kind: 'nodes', nodes: trailing }}
    >
      <Text variant="mono" numberOfLines={nameLines} ellipsizeMode="middle" {...HIDDEN_LABEL_PROPS}>
        {contentIsPress ? instruction.name : isolateLtrBidiText(instruction.name)}
      </Text>
    </RowFrame>
  );
});

/** Content-shaped rows in the same slot and height as a loaded instruction row. */
function InstructionsSkeleton() {
  return (
    <RowGroup>
      {[0, 1, 2].map(index => (
        <RowSkeleton key={index} tile subtitle trailingControl />
      ))}
    </RowGroup>
  );
}

export function ProfileInstructionsScreen({
  profileId,
  organizationId,
  backFallback,
}: Readonly<{ profileId: string; organizationId?: string; backFallback: Href }>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const profileQuery = useAgentProfileInstructionsMetadata(profileId, organizationId);
  const committedConnectivity = useCommittedConnectivityStatus();
  // The row the read-only detail sheet shows. A row that can be edited opens
  // the form instead, so this holds one only in the read-only arm.
  const [previewId, setPreviewId] = useState<string | null>(null);
  const readError = selectProfileReadErrorView({
    error: profileQuery.error,
    connectivity: committedConnectivity,
  });
  const { createInstruction, updateInstruction, deleteInstruction, setInstructionEnabled } =
    useAgentProfileInstructionMutations(organizationId);
  const permission = useOrganizationProfilePermission(organizationId);
  const canManage = permission === 'allowed';

  const instructions = profileQuery.data ?? NO_INSTRUCTIONS;
  const atInstructionCap = instructions.length >= MAX_PROFILE_INSTRUCTIONS;
  const draftScope = `profiles:instructions:${profileId}`;
  // The open sheet's refusal is the form's note: the mutation hook's toast sits
  // behind the sheet, and opening or closing resets the note with the rest of
  // the draft. The form and its fields are a draft (`lib/form-draft`), so a
  // remount reopens it on what was typed. The screen offers the sheet only
  // while the permission allows the write, and a denial closes it and drops
  // that draft, so a remount cannot reopen it.
  const form = useProfileFormDraft(draftScope, instructions, {
    saveFailure: null as SaveFailure | null,
  });
  const selectedInstructionId = form.editing?.id ?? previewId;
  const instructionDetail = useAgentProfileInstruction(
    profileId,
    selectedInstructionId,
    organizationId
  );
  const loadedInstruction =
    instructionDetail.data?.id === selectedInstructionId ? instructionDetail.data : null;
  const editingInstruction = form.editing ? loadedInstruction : null;
  const previewInstruction: InstructionView | null =
    previewId !== null && loadedInstruction?.id === previewId
      ? { name: loadedInstruction.name, content: loadedInstruction.content }
      : null;
  const instructionDetailPending = selectedInstructionId !== null && instructionDetail.isPending;
  const editingInstructionId = form.editing?.id ?? null;
  const closeForm = form.close;

  // An initial detail fetch failure closes the selection it belongs to, so a
  // later background refetch cannot pop the sheet open on its own. A failed
  // refetch with cached content must keep the open draft or preview.
  useEffect(() => {
    if (
      selectedInstructionId === null ||
      !instructionDetail.isError ||
      loadedInstruction !== null
    ) {
      return;
    }
    if (editingInstructionId === selectedInstructionId) {
      closeForm();
    }
    if (previewId === selectedInstructionId) {
      setPreviewId(null);
    }
    toast.error(t('common.couldNotLoad'));
  }, [
    selectedInstructionId,
    instructionDetail.isError,
    loadedInstruction,
    editingInstructionId,
    previewId,
    closeForm,
    t,
  ]);
  // The list sits underneath the sheet, and a sheet dismisses natively, so the
  // second tap of a Save double tap would land on the row just saved.
  const { markClosed: markSheetClosed, guard: guardRowPress } = useSheetRowTapGuard();
  const { startAdd: handleStartAdd } = form;

  // Row and sheet callbacks keep stable identities so memoized rows do not
  // reconcile on every render. Each callback reads the latest render's state
  // through this ref, so a press still sees the current form, guard, mutation
  // and cap state instead of a stale closure.
  const latest = useRef({
    t,
    form,
    atInstructionCap,
    confirm,
    profileId,
    guardRowPress,
    markSheetClosed,
    createInstruction,
    updateInstruction,
    deleteInstruction,
    setInstructionEnabled,
  });
  latest.current = {
    t,
    form,
    atInstructionCap,
    confirm,
    profileId,
    guardRowPress,
    markSheetClosed,
    createInstruction,
    updateInstruction,
    deleteInstruction,
    setInstructionEnabled,
  };

  const handleClose = useCallback(() => {
    const current = latest.current;
    current.markSheetClosed();
    current.form.close();
  }, []);

  // A denial is not a dismissal: nobody pressed anything, so the guard stays
  // unarmed and the first row press after the screen settles still reaches it.
  useCloseEditorOnDeniedPermission(permission, form.close);

  const saveFailure = form.notes.saveFailure;

  const saveInstruction = useCallback(
    async (target: InstructionTarget | null, submission: InstructionFormSubmission) => {
      const current = latest.current;
      const formDraft = current.form;
      const translate = current.t;
      const instructionLimitFailure = (): SaveFailure => ({
        message: translate('profiles.instructionLimitReached', {
          max: MAX_PROFILE_INSTRUCTIONS,
        }),
        tone: 'warn',
      });
      const generation = formDraft.generation();
      formDraft.setNotes({ saveFailure: null });
      // The server counts every instruction row of the profile, so a full list
      // cannot take another create: name the cap here instead of round-tripping.
      if (target === null && current.atInstructionCap) {
        formDraft.setNotes({ saveFailure: instructionLimitFailure() });
        return;
      }
      try {
        await (target === null
          ? current.createInstruction.mutateAsync({
              profileId: current.profileId,
              ...submission,
            })
          : current.updateInstruction.mutateAsync({
              profileId: current.profileId,
              instructionId: target.id,
              ...submission,
            }));
      } catch (error) {
        if (!formDraft.isCurrent(generation)) {
          return;
        }
        // A create the server refused at the cap, e.g. the list was stale; an
        // update never hits the cap, so its PRECONDITION_FAILED (a name the
        // server reserves) keeps the generic message.
        const failure = classifyProfileSaveRefusal(error, target === null, 'conflict');
        formDraft.setNotes({
          saveFailure:
            failure.kind === 'limit'
              ? instructionLimitFailure()
              : { message: translate('profiles.instructionSaveFailed'), tone: 'error' },
        });
        return;
      }
      if (formDraft.isCurrent(generation)) {
        // The guard belongs to the mounted screen: a save settling for a
        // profile that is no longer on screen must not drop presses on the
        // profile now showing.
        if (latest.current.form.close === formDraft.close) {
          latest.current.markSheetClosed();
        }
        formDraft.close();
      }
    },
    []
  );

  const handleSave = useCallback(
    (submission: InstructionFormSubmission) =>
      saveInstruction(latest.current.form.editing, submission),
    [saveInstruction]
  );

  const runDelete = useCallback(async (instructionId: string) => {
    const current = latest.current;
    try {
      await current.deleteInstruction.mutateAsync({
        profileId: current.profileId,
        instructionId,
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(current.t('profiles.instructionDeleteFailed'));
      }
    }
  }, []);

  const confirmDelete = useCallback(
    (instruction: InstructionTarget) => {
      const current = latest.current;
      current.confirm({
        // A file name is read position by position, so it keeps its own
        // left-to-right direction inside a right-to-left sentence.
        title: current.t('profiles.instructionDeleteTitle', {
          name: isolateLtrBidiText(instruction.name),
        }),
        message: current.t('profiles.instructionDeleteMessage'),
        confirmLabel: current.t('profiles.instructionDeleteConfirm'),
        onConfirm: () => {
          void runDelete(instruction.id);
        },
      });
    },
    [runDelete]
  );

  const handleToggle = useCallback(
    (instruction: AgentProfileInstructionMetadataRow, enabled: boolean) => {
      const current = latest.current;
      current.guardRowPress(() => {
        current.setInstructionEnabled.mutate(
          { profileId: current.profileId, instructionId: instruction.id, enabled },
          {
            onError: error => {
              if (!hasUsableMessage(error)) {
                toast.error(current.t('profiles.instructionToggleFailed'));
              }
            },
          }
        );
      })();
    },
    []
  );

  const handleEdit = useCallback((instruction: AgentProfileInstructionMetadataRow) => {
    const current = latest.current;
    current.guardRowPress(() => {
      current.form.startEdit(instruction);
    })();
  }, []);

  const handleDelete = useCallback(
    (instruction: AgentProfileInstructionMetadataRow) => {
      const current = latest.current;
      current.guardRowPress(() => {
        confirmDelete({ id: instruction.id, name: instruction.name });
      })();
    },
    [confirmDelete]
  );

  const handleView = useCallback((instruction: AgentProfileInstructionMetadataRow) => {
    const current = latest.current;
    current.guardRowPress(() => {
      setPreviewId(instruction.id);
    })();
  }, []);

  const handlePreviewClose = useCallback(() => {
    setPreviewId(null);
  }, []);

  let content: ReactNode = null;
  if (profileQuery.isPending) {
    content = <InstructionsSkeleton />;
  } else if (instructions.length === 0) {
    content = (
      <EmptyState
        icon={FileText}
        title={t('profiles.instructionsEmpty')}
        description={
          canManage
            ? t('profiles.instructionsEmptyDescription')
            : t('profiles.instructionsEmptyDescriptionReadOnly')
        }
        placement="top"
        action={
          <ProfileManageSlot permission={permission}>
            <StateAction
              label={t('profiles.addInstruction')}
              icon={Plus}
              onPress={handleStartAdd}
            />
          </ProfileManageSlot>
        }
      />
    );
  } else {
    content = (
      <View className="gap-3">
        <RowGroup leadingTile>
          {instructions.map(instruction => (
            <InstructionRow
              key={instruction.id}
              instruction={instruction}
              onToggle={canManage ? handleToggle : undefined}
              onEdit={canManage ? handleEdit : undefined}
              onDelete={canManage ? handleDelete : undefined}
              onView={handleView}
            />
          ))}
        </RowGroup>
        <ProfileManageSlot permission={permission}>
          {atInstructionCap ? (
            <AccessibleStatus
              message={t('profiles.instructionLimitReached', { max: MAX_PROFILE_INSTRUCTIONS })}
              tone="warn"
              className="text-sm"
            />
          ) : null}
          <Button disabled={atInstructionCap} onPress={handleStartAdd}>
            <Text>{t('profiles.addInstruction')}</Text>
          </Button>
        </ProfileManageSlot>
      </View>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ProfileSectionHeader
        profileId={profileId}
        organizationId={organizationId}
        title={t('profiles.instructionsTitle')}
        backFallback={backFallback}
      />
      {profileQuery.isError ? (
        // The read owns the surface, so it centres in the band the header and
        // the bottom band leave instead of scrolling as a banner.
        <QueryError
          variant={readError.variant}
          placement="center"
          title={readError.titleKey ? t(readError.titleKey) : undefined}
          message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
          onRetry={readError.showRetry ? () => void profileQuery.refetch() : undefined}
          isRetrying={profileQuery.isRefetching}
        />
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
        >
          {content}
        </TabScreenScrollView>
      )}

      {form.isOpen && canManage && (form.editing === null || editingInstruction !== null) ? (
        <InstructionFormSheet
          draftScope={draftScope}
          instruction={editingInstruction}
          isSaving={createInstruction.isPending || updateInstruction.isPending}
          saveFailure={saveFailure?.message ?? null}
          saveFailureTone={saveFailure?.tone}
          onClose={handleClose}
          onSave={handleSave}
        />
      ) : null}

      {/* The two sheets cannot be open together: a row offers the detail sheet
          only while it has no edit press, and the form opens only through that
          press, so a row that opens the form never opens the detail sheet. */}
      <InstructionViewSheet instruction={previewInstruction} onClose={handlePreviewClose} />

      {instructionDetailPending ? (
        <View className="absolute inset-0 items-center justify-center bg-background">
          <AccessibleStatus message={t('common.loading')} tone="status" className="text-sm" />
        </View>
      ) : null}

      {dialog}
    </View>
  );
}
