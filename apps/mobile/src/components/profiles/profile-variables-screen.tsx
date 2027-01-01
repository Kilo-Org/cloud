/* eslint-disable max-lines -- the environment variables editor and network secrets section share one profile variables screen */
import { type Href } from 'expo-router';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import { selectProfileReadErrorView } from '@/components/profiles/profile-read-error-view';
import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import {
  NETWORK_SECRET_MAX_SECRETS,
  type NetworkSecretRow,
  networkSecretRows,
  type ProfileVarSource,
  type VariableEdit,
  type VariableRow,
  variableRows,
} from '@/components/profiles/profile-variables-model';
import {
  type NetworkSecretSaveInput,
  ProfileNetworkSecretSheet,
  ProfileNetworkSecretsSection,
} from '@/components/profiles/profile-network-secrets-sheet';
import {
  VariableEditForm,
  VariableRowView,
  VariablesSkeleton,
} from '@/components/profiles/profile-variables-rows';
import { QueryError } from '@/components/query-error';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { KeyRound, Plus } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { useAgentProfileMutations, useAgentProfileVars } from '@/lib/hooks/use-agent-profiles';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import { isolateLtrBidiText } from '@/lib/bidi';
import { clearFormDraft, useFormDraftState } from '@/lib/form-draft';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useCloseEditorOnDeniedPermission } from '@/lib/hooks/use-close-editor-on-denied-permission';
import { useOrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useCommittedConnectivityStatus } from '@/lib/hooks/use-offline-banner-state';
import { hasUsableMessage } from '@/lib/usable-error-message';

/** Stable empty fallback so the derived list is not a new array each render. */
const NO_VARS: readonly ProfileVarSource[] = [];

/**
 * The edit the inline form seeds from. A secret's value is never seeded: the
 * server returns a masked `***`, and saving that back would overwrite the
 * secret, so the user must enter a new value.
 */
function initialVariableEdit(row: VariableRow | undefined): VariableEdit {
  if (row === undefined) {
    return { key: '', value: '', isSecret: false };
  }
  if (row.isSecret) {
    return { key: row.key, value: '', isSecret: true };
  }
  return { key: row.key, value: row.value, isSecret: false };
}

export function ProfileVariablesScreen({
  profileId,
  organizationId,
  backFallback,
}: Readonly<{
  profileId: string;
  organizationId?: string;
  /** The Profiles list of the stack that mounted this screen. */
  backFallback: Href;
}>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const varsQuery = useAgentProfileVars(profileId, organizationId);
  const committedConnectivity = useCommittedConnectivityStatus();
  const readError = selectProfileReadErrorView({
    error: varsQuery.error,
    connectivity: committedConnectivity,
  });
  const { setVar, deleteVar } = useAgentProfileMutations(organizationId);
  const permission = useOrganizationProfilePermission(organizationId);
  const canManage = permission === 'allowed';

  // The query cache is the one source of the list: mutations invalidate
  // `agentProfiles.vars`, and the refetch replaces the rows. Keeping a local
  // copy here would drift on refetches and retain a submitted secret value
  // instead of the masked one the server returns.
  const vars: readonly ProfileVarSource[] = varsQuery.data ?? NO_VARS;

  // `null` = closed, `''` = the add form, any other value = the key being edited.
  // The form it opens is a draft: it and its fields survive a remount (see
  // `lib/form-draft`), and saving or cancelling clears it. The form renders only
  // while the permission allows the write. A `read-only` permission closes it
  // and clears the draft, so a remount cannot reopen it.
  const draftScope = `profiles:variables:${profileId}`;
  const [editingKey, setEditingKey] = useFormDraftState<string | null>(
    draftScope,
    'editingKey',
    null
  );
  // `null` = closed; `'new'` = the add sheet; a row = the secret being replaced.
  // The id fences an in-flight save from closing a sheet opened after it.
  const [networkSheet, setNetworkSheet] = useState<{
    id: number;
    value: NetworkSecretRow | 'new';
  } | null>(null);
  const networkSheetSequence = useRef(0);

  const openNetworkSheet = (value: NetworkSecretRow | 'new') => {
    networkSheetSequence.current += 1;
    setNetworkSheet({ id: networkSheetSequence.current, value });
  };

  const rows = variableRows(vars);
  const networkRows = networkSecretRows(vars);
  const atNetworkSecretCap = networkRows.length >= NETWORK_SECRET_MAX_SECRETS;
  // A restored edit whose row is gone, e.g. deleted on another device while
  // this screen was away, must not leave the screen with no way back to the
  // add control: it reads as closed, so the form and the add button render.
  const orphanedEdit =
    editingKey !== null && editingKey !== '' && !rows.some(row => row.key === editingKey);
  const isAdding = canManage && editingKey === '';
  const isEditing = canManage && editingKey !== null && !isAdding && !orphanedEdit;
  const atVariableCap = vars.length >= MAX_PROFILE_VARS;
  // The add control is what an orphaned edit would otherwise leave the reader
  // without, so it renders for that state exactly as it does when closed.
  const showAdd = editingKey === null || orphanedEdit;

  const startAdd = () => {
    clearFormDraft(draftScope);
    setEditingKey('');
  };

  const beginEdit = (key: string) => {
    clearFormDraft(draftScope);
    setEditingKey(key);
  };

  const closeForm = useCallback(() => {
    setEditingKey(null);
    clearFormDraft(draftScope);
  }, [draftScope, setEditingKey]);

  const closeEditors = useCallback(() => {
    closeForm();
    setNetworkSheet(null);
  }, [closeForm]);

  useCloseEditorOnDeniedPermission(permission, closeEditors);

  const saveEdit = async (edit: VariableEdit): Promise<boolean> => {
    const isNewKey = !vars.some(variable => variable.key === edit.key);
    if (isNewKey && atVariableCap) {
      toast.error(t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS }));
      return false;
    }
    try {
      await setVar.mutateAsync({
        profileId,
        key: edit.key,
        value: edit.value,
        isSecret: edit.isSecret,
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.variablesSaveFailed'));
      }
      return false;
    }
    setEditingKey(null);
    clearFormDraft(draftScope);
    return true;
  };

  const runDelete = async (key: string) => {
    if (deleteVar.isPending) {
      return;
    }
    try {
      await deleteVar.mutateAsync({ profileId, key });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.variablesDeleteFailed'));
      }
      return;
    }
  };

  const saveNetworkSecret = async (
    input: NetworkSecretSaveInput,
    replacing: boolean
  ): Promise<boolean> => {
    const openedSheet = networkSheet;
    const isNewKey = !vars.some(variable => variable.key === input.key);
    if (isNewKey && atVariableCap) {
      toast.error(t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS }));
      return false;
    }
    if (!replacing && atNetworkSecretCap) {
      toast.error(t('profiles.networkSecrets.limitReached', { max: NETWORK_SECRET_MAX_SECRETS }));
      return false;
    }
    try {
      await setVar.mutateAsync({
        profileId,
        key: input.key,
        value: input.value,
        isSecret: true,
        networkSecret: { allowedHosts: [...input.allowedHosts], locations: ['header'] },
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.networkSecrets.saveFailed'));
      }
      return false;
    }
    setNetworkSheet(current => (current === openedSheet ? null : current));
    return true;
  };

  const runDeleteNetworkSecret = async (key: string) => {
    if (deleteVar.isPending) {
      return;
    }
    try {
      await deleteVar.mutateAsync({ profileId, key });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.networkSecrets.deleteFailed'));
      }
      return;
    }
  };

  const confirmDeleteNetworkSecret = (row: NetworkSecretRow) => {
    if (deleteVar.isPending) {
      return;
    }
    confirm({
      title: t('profiles.networkSecrets.deleteTitle', { key: isolateLtrBidiText(row.key) }),
      message: t('profiles.networkSecrets.deleteMessage'),
      confirmLabel: t('profiles.networkSecrets.deleteConfirm'),
      onConfirm: () => {
        void runDeleteNetworkSecret(row.key);
      },
    });
  };

  const confirmDelete = (key: string) => {
    if (deleteVar.isPending) {
      return;
    }
    confirm({
      // An identifier reads position by position, so it keeps its left-to-right direction.
      title: t('profiles.variableDeleteTitle', { key: isolateLtrBidiText(key) }),
      message: t('profiles.variableDeleteMessage'),
      confirmLabel: t('profiles.variableDeleteConfirm'),
      onConfirm: () => {
        void runDelete(key);
      },
    });
  };

  const renderEditForm = (isNew: boolean, initial: VariableEdit) => (
    <VariableEditForm
      key={editingKey ?? 'new'}
      draftScope={draftScope}
      isNew={isNew}
      initial={initial}
      existingKeys={vars.map(variable => variable.key)}
      isSaving={setVar.isPending}
      requireValue
      onCancel={closeForm}
      onSave={saveEdit}
    />
  );

  let envContent: ReactNode = null;
  if (rows.length === 0 && !isAdding) {
    envContent = (
      <EmptyState
        icon={KeyRound}
        title={t('profiles.variablesEmpty')}
        description={null}
        placement="top"
        align="start"
        action={
          <ProfileManageSlot permission={permission}>
            <StateAction label={t('profiles.addVariable')} icon={Plus} onPress={startAdd} />
          </ProfileManageSlot>
        }
      />
    );
  } else {
    const renderRow = (row: VariableRow) => (
      <VariableRowView
        key={row.key}
        row={row}
        isDeleting={deleteVar.isPending}
        onEdit={
          canManage
            ? () => {
                beginEdit(row.key);
              }
            : undefined
        }
        onDelete={
          canManage
            ? () => {
                confirmDelete(row.key);
              }
            : undefined
        }
      />
    );
    // The edited row's form takes that row's place in the group: the rows above
    // and below keep their order around it, and each run of rows stays one
    // `RowGroup` because the form block is not a row.
    const editedIndex = rows.findIndex(row => isEditing && row.key === editingKey);
    envContent = (
      <View className="gap-3">
        {editedIndex === -1 ? (
          <RowGroup>{rows.map(row => renderRow(row))}</RowGroup>
        ) : (
          <>
            {editedIndex > 0 ? (
              <RowGroup>{rows.slice(0, editedIndex).map(row => renderRow(row))}</RowGroup>
            ) : null}
            {renderEditForm(false, initialVariableEdit(rows[editedIndex]))}
            {editedIndex < rows.length - 1 ? (
              <RowGroup>{rows.slice(editedIndex + 1).map(row => renderRow(row))}</RowGroup>
            ) : null}
          </>
        )}

        {isAdding ? renderEditForm(true, initialVariableEdit(undefined)) : null}

        <ProfileManageSlot permission={permission}>
          {showAdd && atVariableCap ? (
            <AccessibleStatus
              message={t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS })}
              tone="warn"
              className="text-sm"
            />
          ) : null}
          {showAdd ? (
            <Button disabled={atVariableCap} onPress={startAdd}>
              <Text>{t('profiles.addVariable')}</Text>
            </Button>
          ) : null}
        </ProfileManageSlot>
      </View>
    );
  }

  const content: ReactNode = varsQuery.isPending ? (
    <VariablesSkeleton />
  ) : (
    <>
      {envContent}
      <ProfileNetworkSecretsSection
        rows={networkRows}
        canManage={canManage}
        atVariableCap={atVariableCap}
        isDeleting={deleteVar.isPending}
        onAdd={() => {
          openNetworkSheet('new');
        }}
        onEdit={row => {
          openNetworkSheet(row);
        }}
        onDelete={confirmDeleteNetworkSecret}
      />
    </>
  );

  return (
    <View className="flex-1 bg-background">
      <ProfileSectionHeader
        profileId={profileId}
        organizationId={organizationId}
        title={t('profiles.variablesTitle')}
        backFallback={backFallback}
      />
      {varsQuery.isError ? (
        // The read owns the surface, so it centres in the band the header and
        // the bottom band leave instead of scrolling as a banner.
        <QueryError
          variant={readError.variant}
          placement="center"
          title={readError.titleKey ? t('profiles.variablesLoadFailed') : undefined}
          message={readError.descriptionKey ? t(readError.descriptionKey) : undefined}
          onRetry={readError.showRetry ? () => void varsQuery.refetch() : undefined}
          isRetrying={varsQuery.isRefetching}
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

      {networkSheet !== null && canManage ? (
        <ProfileNetworkSecretSheet
          key={networkSheet.id}
          visible
          secret={networkSheet.value === 'new' ? null : networkSheet.value}
          existingKeys={vars.map(variable => variable.key)}
          networkSecretCount={networkRows.length}
          isSaving={setVar.isPending}
          onClose={() => {
            setNetworkSheet(null);
          }}
          onSave={saveNetworkSecret}
        />
      ) : null}
      {dialog}
    </View>
  );
}
