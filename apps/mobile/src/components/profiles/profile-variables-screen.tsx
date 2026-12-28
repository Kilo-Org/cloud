/* eslint-disable max-lines -- one profile variables screen owns environment rows and the network secrets section, their editors, drafts, caps and confirmations */
import { type Href } from 'expo-router';
import { type ReactNode, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import {
  MAX_NETWORK_SECRETS,
  networkSecretDraftScope,
  type NetworkSecretEdit,
  networkSecretRows,
} from '@/components/profiles/profile-network-secrets-model';
import {
  NetworkSecretsSkeleton,
  ProfileNetworkSecretsSection,
} from '@/components/profiles/profile-network-secrets-section';
import {
  type ProfileReadErrorView,
  selectProfileReadErrorView,
} from '@/components/profiles/profile-read-error-view';
import { ProfileSectionHeader } from '@/components/profiles/profile-section-header';
import {
  type ProfileVarSource,
  type VariableEdit,
  type VariableRow,
  variableRows,
} from '@/components/profiles/profile-variables-model';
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
import {
  type OrganizationProfilePermission,
  useOrganizationProfilePermission,
} from '@/lib/hooks/use-can-manage-profiles';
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

type ProfileVariablesScreenViewProps = Readonly<{
  header: ReactNode;
  profileId: string;
  permission: OrganizationProfilePermission;
  vars: readonly ProfileVarSource[];
  isLoading: boolean;
  errorView: ProfileReadErrorView | null;
  isRefetching: boolean;
  onRetry?: () => void;
  editingKey: string | null;
  networkEditingKey: string | null;
  isSaving: boolean;
  isDeleting: boolean;
  onStartAddVariable: () => void;
  onStartEditVariable: (key: string) => void;
  onCloseVariableEditor: () => void;
  onSaveVariable: (edit: VariableEdit) => Promise<boolean>;
  onConfirmDeleteVariable: (key: string) => void;
  onStartAddNetworkSecret: () => void;
  onStartReplaceNetworkSecret: (key: string) => void;
  onCloseNetworkEditor: () => void;
  onSaveNetworkSecret: (edit: NetworkSecretEdit) => Promise<boolean>;
  onConfirmDeleteNetworkSecret: (key: string) => void;
  dialog?: ReactNode;
}>;

/**
 * Presentational variables screen body: environment-variable rows plus the
 * network-secrets section. The data screen owns reads, mutations and drafts so
 * the signed-out design-gate fixture can render every state without a backend.
 */
export function ProfileVariablesScreenView({
  header,
  profileId,
  permission,
  vars,
  isLoading,
  errorView,
  isRefetching,
  onRetry,
  editingKey,
  networkEditingKey,
  isSaving,
  isDeleting,
  onStartAddVariable,
  onStartEditVariable,
  onCloseVariableEditor,
  onSaveVariable,
  onConfirmDeleteVariable,
  onStartAddNetworkSecret,
  onStartReplaceNetworkSecret,
  onCloseNetworkEditor,
  onSaveNetworkSecret,
  onConfirmDeleteNetworkSecret,
  dialog,
}: ProfileVariablesScreenViewProps) {
  const { t } = useTranslation();
  const canManage = permission === 'allowed';
  const rows = variableRows(vars);
  const networkRows = networkSecretRows(vars);
  const existingKeys = vars.map(variable => variable.key);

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

  const renderEditForm = (isNew: boolean, initial: VariableEdit) => (
    <VariableEditForm
      key={editingKey ?? 'new'}
      draftScope={`profiles:variables:${profileId}`}
      isNew={isNew}
      initial={initial}
      existingKeys={existingKeys}
      isSaving={isSaving}
      requireValue
      onCancel={onCloseVariableEditor}
      onSave={onSaveVariable}
    />
  );

  const renderEnvironmentContent = (): ReactNode => {
    if (rows.length === 0 && !isAdding) {
      return (
        <EmptyState
          icon={KeyRound}
          title={t('profiles.variablesEmpty')}
          description={null}
          placement="top"
          action={
            <ProfileManageSlot permission={permission}>
              <StateAction
                label={t('profiles.addVariable')}
                icon={Plus}
                onPress={onStartAddVariable}
              />
            </ProfileManageSlot>
          }
        />
      );
    }
    const renderRow = (row: VariableRow) => (
      <VariableRowView
        key={row.key}
        row={row}
        isDeleting={isDeleting}
        onEdit={
          canManage
            ? () => {
                onStartEditVariable(row.key);
              }
            : undefined
        }
        onDelete={
          canManage
            ? () => {
                onConfirmDeleteVariable(row.key);
              }
            : undefined
        }
      />
    );
    // The edited row's form takes that row's place in the group: the rows above
    // and below keep their order around it, and each run of rows stays one
    // `RowGroup` because the form block is not a row.
    const editedIndex = rows.findIndex(row => isEditing && row.key === editingKey);
    return (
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
            <Button disabled={atVariableCap} onPress={onStartAddVariable}>
              <Text>{t('profiles.addVariable')}</Text>
            </Button>
          ) : null}
        </ProfileManageSlot>
      </View>
    );
  };

  return (
    <View className="flex-1 bg-background">
      {header}
      {errorView ? (
        // The read owns the surface, so it centres in the band the header and
        // the bottom band leave instead of scrolling as a banner.
        <QueryError
          variant={errorView.variant}
          placement="center"
          title={errorView.titleKey ? t(errorView.titleKey) : undefined}
          message={errorView.descriptionKey ? t(errorView.descriptionKey) : undefined}
          onRetry={errorView.showRetry ? onRetry : undefined}
          isRetrying={isRefetching}
        />
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
          showsVerticalScrollIndicator={false}
        >
          {isLoading ? (
            <>
              <VariablesSkeleton />
              <NetworkSecretsSkeleton />
            </>
          ) : (
            <>
              {renderEnvironmentContent()}
              <ProfileNetworkSecretsSection
                profileId={profileId}
                permission={permission}
                rows={networkRows}
                existingKeys={existingKeys}
                totalVariableCount={vars.length}
                editingKey={networkEditingKey}
                isSaving={isSaving}
                isDeleting={isDeleting}
                onStartAdd={onStartAddNetworkSecret}
                onStartReplace={onStartReplaceNetworkSecret}
                onCloseEditor={onCloseNetworkEditor}
                onSave={onSaveNetworkSecret}
                onConfirmDelete={onConfirmDeleteNetworkSecret}
              />
            </>
          )}
        </TabScreenScrollView>
      )}

      {dialog}
    </View>
  );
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

  // The query cache is the one source of the list: mutations invalidate
  // `agentProfiles.vars`, and the refetch replaces the rows. Keeping a local
  // copy here would drift on refetches and retain a submitted secret value
  // instead of the masked one the server returns.
  const vars: readonly ProfileVarSource[] = varsQuery.data ?? NO_VARS;
  const networkRows = networkSecretRows(vars);
  const atVariableCap = vars.length >= MAX_PROFILE_VARS;
  const atNetworkCap = networkRows.length >= MAX_NETWORK_SECRETS;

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
  const networkDraftScope = networkSecretDraftScope(profileId);
  const [networkEditingKey, setNetworkEditingKey] = useFormDraftState<string | null>(
    networkDraftScope,
    'editingKey',
    null
  );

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

  const startAddNetworkSecret = () => {
    clearFormDraft(networkDraftScope);
    setNetworkEditingKey('');
  };

  const startReplaceNetworkSecret = (key: string) => {
    clearFormDraft(networkDraftScope);
    setNetworkEditingKey(key);
  };

  const closeNetworkForm = useCallback(() => {
    setNetworkEditingKey(null);
    clearFormDraft(networkDraftScope);
  }, [networkDraftScope, setNetworkEditingKey]);

  const closeEditors = useCallback(() => {
    closeForm();
    closeNetworkForm();
  }, [closeForm, closeNetworkForm]);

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

  const saveNetworkSecret = async (edit: NetworkSecretEdit): Promise<boolean> => {
    const isNewKey = !networkRows.some(row => row.key === edit.key);
    if (isNewKey && atNetworkCap) {
      toast.error(t('profiles.networkSecrets.limitReached', { max: MAX_NETWORK_SECRETS }));
      return false;
    }
    if (isNewKey && atVariableCap) {
      toast.error(t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS }));
      return false;
    }
    try {
      await setVar.mutateAsync({
        profileId,
        key: edit.key,
        value: edit.value,
        isSecret: true,
        networkSecret: { allowedHosts: edit.allowedHosts, locations: ['header'] },
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.networkSecrets.saveFailed'));
      }
      return false;
    }
    setNetworkEditingKey(null);
    clearFormDraft(networkDraftScope);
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

  const confirmDeleteNetworkSecret = (key: string) => {
    if (deleteVar.isPending) {
      return;
    }
    confirm({
      title: t('profiles.networkSecrets.deleteTitle', { key: isolateLtrBidiText(key) }),
      message: t('profiles.networkSecrets.deleteMessage'),
      confirmLabel: t('profiles.networkSecrets.deleteConfirm'),
      onConfirm: () => {
        void runDeleteNetworkSecret(key);
      },
    });
  };

  return (
    <ProfileVariablesScreenView
      header={
        <ProfileSectionHeader
          profileId={profileId}
          organizationId={organizationId}
          title={t('profiles.variablesTitle')}
          backFallback={backFallback}
        />
      }
      profileId={profileId}
      permission={permission}
      vars={vars}
      isLoading={varsQuery.isPending}
      errorView={varsQuery.isError ? readError : null}
      isRefetching={varsQuery.isRefetching}
      onRetry={
        readError.showRetry
          ? () => {
              void varsQuery.refetch();
            }
          : undefined
      }
      editingKey={editingKey}
      networkEditingKey={networkEditingKey}
      isSaving={setVar.isPending}
      isDeleting={deleteVar.isPending}
      onStartAddVariable={startAdd}
      onStartEditVariable={beginEdit}
      onCloseVariableEditor={closeForm}
      onSaveVariable={saveEdit}
      onConfirmDeleteVariable={confirmDelete}
      onStartAddNetworkSecret={startAddNetworkSecret}
      onStartReplaceNetworkSecret={startReplaceNetworkSecret}
      onCloseNetworkEditor={closeNetworkForm}
      onSaveNetworkSecret={saveNetworkSecret}
      onConfirmDeleteNetworkSecret={confirmDeleteNetworkSecret}
      dialog={dialog}
    />
  );
}
