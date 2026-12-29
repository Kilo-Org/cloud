/* eslint-disable max-lines -- the section keeps its row actions, inline draft form, validation copy, and permission flow in one cohesive component */
import { type TFunction } from 'i18next';
import { type ReactNode, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { toast } from 'sonner-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ProfileManageSlot } from '@/components/profiles/profile-manage-slot';
import {
  NETWORK_SECRET_LIMITS,
  type NetworkSecretInputError,
  type NetworkSecretRow,
  networkSecretRows,
  parseAllowedHosts,
  type ProfileVarSource,
  validateNetworkSecretInput,
} from '@/components/profiles/profile-variables-model';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Lock, Plus, Trash2 } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { CAPTION_ACTION_BOX_CLASS, SECTION_ACTION_HIT_SLOP } from '@/lib/a11y/tap-target';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import { isolateLtrBidiText } from '@/lib/bidi';
import { clearFormDraft, useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { useCloseEditorOnDeniedPermission } from '@/lib/hooks/use-close-editor-on-denied-permission';
import { type OrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { hasUsableMessage } from '@/lib/usable-error-message';
import { cn } from '@/lib/utils';

/** The input a network-secret save sends to `agentProfiles.setVar`. */
type NetworkSecretSetVarInput = Readonly<{
  profileId: string;
  key: string;
  value: string;
  isSecret: true;
  networkSecret: { allowedHosts: string[]; locations: ['header'] };
}>;

type SetVarLike = Readonly<{
  mutateAsync: (input: NetworkSecretSetVarInput) => Promise<{ success: boolean }>;
  isPending: boolean;
}>;

type DeleteVarLike = Readonly<{
  mutateAsync: (input: { profileId: string; key: string }) => Promise<{ success: boolean }>;
  isPending: boolean;
}>;

type NetworkSecretSave = Readonly<{
  key: string;
  value: string;
  allowedHosts: string[];
  isReplacing: boolean;
}>;

type ErrorField = 'key' | 'value' | 'hosts';

function fieldForError(error: NetworkSecretInputError): ErrorField {
  if (
    error === 'empty' ||
    error === 'key-too-long' ||
    error === 'key-invalid' ||
    error === 'key-reserved' ||
    error === 'duplicate'
  ) {
    return 'key';
  }
  if (error === 'value-required' || error === 'value-too-long' || error === 'value-invalid') {
    return 'value';
  }
  return 'hosts';
}

function networkSecretErrorMessage(t: TFunction, error: NetworkSecretInputError): string {
  switch (error) {
    case 'empty': {
      return t('profiles.networkSecrets.keyRequired');
    }
    case 'key-too-long': {
      return t('profiles.networkSecrets.keyTooLong', {
        max: NETWORK_SECRET_LIMITS.MAX_KEY_LENGTH,
      });
    }
    case 'key-invalid': {
      return t('profiles.networkSecrets.keyInvalid');
    }
    case 'key-reserved': {
      return t('profiles.networkSecrets.keyReserved');
    }
    case 'duplicate': {
      return t('profiles.networkSecrets.keyDuplicate');
    }
    case 'value-required': {
      return t('profiles.valueRequired');
    }
    case 'value-too-long': {
      return t('profiles.tooLong', { max: NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH });
    }
    case 'value-invalid': {
      return t('profiles.networkSecrets.valueInvalid');
    }
    case 'hosts-required': {
      return t('profiles.networkSecrets.hostsRequired');
    }
    case 'hosts-too-many': {
      return t('profiles.networkSecrets.hostsTooMany', {
        max: NETWORK_SECRET_LIMITS.MAX_HOSTS,
      });
    }
    case 'host-invalid': {
      return t('profiles.networkSecrets.hostInvalid');
    }
    case 'host-forbidden': {
      return t('profiles.networkSecrets.hostForbidden');
    }
    default: {
      return t('profiles.networkSecrets.valueInvalid');
    }
  }
}

function limitMessageFor(
  t: TFunction,
  atVariableCap: boolean,
  atNetworkSecretCap: boolean
): string | null {
  if (atVariableCap) {
    return t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS });
  }
  if (atNetworkSecretCap) {
    return t('profiles.networkSecrets.limitReached', {
      max: NETWORK_SECRET_LIMITS.MAX_SECRETS,
    });
  }
  return null;
}

type NetworkSecretEditFormProps = Readonly<{
  isReplacing: boolean;
  initialKey: string;
  initialHosts: string;
  existingKeys: readonly string[];
  draftScope: string;
  isSaving: boolean;
  onCancel: () => void;
  onSave: (input: NetworkSecretSave) => Promise<boolean>;
}>;

/**
 * The inline add/replace form. A replacement never seeds the saved value: the
 * secret field starts empty and must be typed again to rotate the secret.
 */
function NetworkSecretEditForm({
  isReplacing,
  initialKey,
  initialHosts,
  existingKeys,
  draftScope,
  isSaving,
  onCancel,
  onSave,
}: NetworkSecretEditFormProps) {
  const { t } = useTranslation();
  const keyRef = useFormDraftRef(draftScope, 'key', initialKey);
  const valueRef = useFormDraftRef(draftScope, 'value', '');
  const hostsRef = useFormDraftRef(draftScope, 'hosts', initialHosts);
  const [error, setError] = useState<NetworkSecretInputError | null>(null);
  const errorField = error === null ? null : fieldForError(error);
  const errorMessage = error === null ? undefined : networkSecretErrorMessage(t, error);

  const submit = async () => {
    const key = isReplacing ? initialKey : keyRef.current.trim();
    const allowedHosts = parseAllowedHosts(hostsRef.current);
    const invalid = validateNetworkSecretInput(
      { key, value: valueRef.current, allowedHosts },
      isReplacing ? [] : existingKeys
    );
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    await onSave({ key, value: valueRef.current, allowedHosts, isReplacing });
  };

  return (
    <Card>
      <FormField
        label={t('profiles.networkSecrets.keyLabel')}
        defaultValue={isReplacing ? initialKey : keyRef.current}
        disabled={isReplacing}
        // A replacement key is fixed, but the reader still needs to see which
        // secret they are rotating: keep the disabled text at full ink instead
        // of the shared field's half opacity.
        className={isReplacing ? 'opacity-100' : undefined}
        required
        autoCapitalize="none"
        autoCorrect={false}
        error={errorField === 'key' ? errorMessage : undefined}
        onChangeText={value => {
          keyRef.current = value;
          if (errorField === 'key') {
            setError(null);
          }
        }}
      />
      <FormField
        label={t('profiles.networkSecrets.valueLabel')}
        placeholder={
          isReplacing
            ? t('profiles.secrets.newValuePlaceholder')
            : t('profiles.networkSecrets.valuePlaceholder')
        }
        defaultValue={valueRef.current}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        error={errorField === 'value' ? errorMessage : undefined}
        onChangeText={value => {
          valueRef.current = value;
          if (errorField === 'value') {
            setError(null);
          }
        }}
      />
      <View className="gap-2">
        <FormField
          label={t('profiles.networkSecrets.hostsLabel')}
          placeholder={t('profiles.networkSecrets.hostsPlaceholder')}
          defaultValue={hostsRef.current}
          required
          autoCapitalize="none"
          autoCorrect={false}
          error={errorField === 'hosts' ? errorMessage : undefined}
          onChangeText={value => {
            hostsRef.current = value;
            if (errorField === 'hosts') {
              setError(null);
            }
          }}
        />
        <Text variant="caption">{t('profiles.networkSecrets.hostsHint')}</Text>
      </View>
      <View className="flex-row gap-2">
        <Button variant="outline" className="flex-1" onPress={onCancel}>
          <Text>{t('common.cancel')}</Text>
        </Button>
        <Button
          className="flex-1"
          loading={isSaving}
          disabled={isSaving}
          onPress={() => {
            void submit();
          }}
        >
          <Text>{t('profiles.networkSecrets.save')}</Text>
        </Button>
      </View>
    </Card>
  );
}

/**
 * The profile's Network secrets section. Saved rows show the key, the fixed
 * mask, and allowed hosts; managers can add, replace, and delete through the
 * existing profile variable mutations, while read-only members only inspect.
 */
export function ProfileNetworkSecretsSection({
  profileId,
  vars,
  permission,
  setVar,
  deleteVar,
  initialEditingKey = null,
}: Readonly<{
  profileId: string;
  vars: readonly ProfileVarSource[];
  permission: OrganizationProfilePermission;
  setVar: SetVarLike;
  deleteVar: DeleteVarLike;
  /** Fixture-only seed; normal screens let the profile draft decide. */
  initialEditingKey?: string | null;
}>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const colors = useThemeColors();
  const draftScope = `profiles:network-secrets:${profileId}`;
  const [editingKey, setEditingKey] = useFormDraftState<string | null>(
    draftScope,
    'editingKey',
    initialEditingKey
  );
  const rows = networkSecretRows(vars);
  const canManage = permission === 'allowed';
  const editingRow = rows.find(row => row.key === editingKey);
  const orphanedEdit = editingKey !== null && editingKey !== '' && editingRow === undefined;
  const isAdding = canManage && editingKey === '';
  const isEditing =
    canManage && editingKey !== null && editingKey !== '' && editingRow !== undefined;
  const showAdd = editingKey === null || orphanedEdit;
  const atVariableCap = vars.length >= MAX_PROFILE_VARS;
  const atNetworkSecretCap = rows.length >= NETWORK_SECRET_LIMITS.MAX_SECRETS;
  const addBlocked = atVariableCap || atNetworkSecretCap;
  const limitMessage = limitMessageFor(t, atVariableCap, atNetworkSecretCap);

  const startAdd = () => {
    clearFormDraft(draftScope);
    setEditingKey('');
  };

  const beginReplace = (key: string) => {
    clearFormDraft(draftScope);
    setEditingKey(key);
  };

  const closeForm = useCallback(() => {
    setEditingKey(null);
    clearFormDraft(draftScope);
  }, [draftScope, setEditingKey]);

  useCloseEditorOnDeniedPermission(permission, closeForm);

  const saveSecret = async (input: NetworkSecretSave): Promise<boolean> => {
    if (!input.isReplacing) {
      if (atVariableCap) {
        toast.error(t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS }));
        return false;
      }
      if (atNetworkSecretCap) {
        toast.error(
          t('profiles.networkSecrets.limitReached', { max: NETWORK_SECRET_LIMITS.MAX_SECRETS })
        );
        return false;
      }
    }
    try {
      await setVar.mutateAsync({
        profileId,
        key: input.key,
        value: input.value,
        isSecret: true,
        networkSecret: { allowedHosts: input.allowedHosts, locations: ['header'] },
      });
    } catch (error) {
      if (!hasUsableMessage(error)) {
        toast.error(t('profiles.networkSecrets.saveFailed'));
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
        toast.error(t('profiles.networkSecrets.deleteFailed'));
      }
      return;
    }
    if (editingKey === key) {
      closeForm();
    }
  };

  const confirmDelete = (key: string) => {
    if (deleteVar.isPending) {
      return;
    }
    confirm({
      title: t('profiles.networkSecrets.deleteTitle', { key: isolateLtrBidiText(key) }),
      message: t('profiles.networkSecrets.deleteMessage'),
      confirmLabel: t('profiles.networkSecrets.deleteConfirm'),
      onConfirm: () => {
        void runDelete(key);
      },
    });
  };

  const renderRow = (row: NetworkSecretRow) => (
    <RowFrame
      key={row.key}
      title={row.key}
      titleClassName="font-mono text-sm text-foreground"
      subtitle={{ text: row.allowedHosts.join(', '), face: 'mono', numberOfLines: 2 }}
      footer={
        <View className="mt-1 flex-row items-center justify-between gap-2">
          <View className="min-w-0 flex-row items-center gap-1">
            <Lock size={12} color={colors.mutedForeground} />
            <Text
              className="text-sm text-muted-foreground"
              accessibilityLabel={t('profiles.secrets.masked')}
            >
              {row.maskedValue}
            </Text>
          </View>
          {canManage ? (
            <ProfileManageSlot permission={permission}>
              <View className="flex-row items-center gap-1">
                <Pressable
                  className={cn(
                    CAPTION_ACTION_BOX_CLASS,
                    'items-center justify-center px-2 active:opacity-70'
                  )}
                  hitSlop={SECTION_ACTION_HIT_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={t('profiles.networkSecrets.replace', { key: row.key })}
                  disabled={setVar.isPending}
                  accessibilityState={{ disabled: setVar.isPending }}
                  onPress={() => {
                    beginReplace(row.key);
                  }}
                >
                  <Text variant="caption">{t('profiles.networkSecrets.replaceAction')}</Text>
                </Pressable>
                <Pressable
                  className={cn(
                    CAPTION_ACTION_BOX_CLASS,
                    'items-center justify-center active:opacity-70'
                  )}
                  hitSlop={SECTION_ACTION_HIT_SLOP}
                  accessibilityRole="button"
                  accessibilityLabel={t('profiles.networkSecrets.delete', { key: row.key })}
                  disabled={deleteVar.isPending}
                  accessibilityState={{ disabled: deleteVar.isPending }}
                  onPress={() => {
                    confirmDelete(row.key);
                  }}
                >
                  <Trash2 size={16} color={colors.mutedForeground} />
                </Pressable>
              </View>
            </ProfileManageSlot>
          ) : null}
        </View>
      }
    />
  );

  const renderForm = (): ReactNode => {
    if (!canManage) {
      return null;
    }
    if (isAdding) {
      return (
        <NetworkSecretEditForm
          key="new"
          isReplacing={false}
          initialKey=""
          initialHosts=""
          existingKeys={vars.map(variable => variable.key)}
          draftScope={draftScope}
          isSaving={setVar.isPending}
          onCancel={closeForm}
          onSave={saveSecret}
        />
      );
    }
    if (isEditing) {
      return (
        <NetworkSecretEditForm
          key={editingRow.key}
          isReplacing
          initialKey={editingRow.key}
          initialHosts={editingRow.allowedHosts.join(', ')}
          existingKeys={[]}
          draftScope={draftScope}
          isSaving={setVar.isPending}
          onCancel={closeForm}
          onSave={saveSecret}
        />
      );
    }
    return null;
  };

  const addSlot = canManage ? (
    <ProfileManageSlot permission={permission}>
      {showAdd && limitMessage !== null ? (
        <AccessibleStatus message={limitMessage} tone="warn" className="text-sm" />
      ) : null}
      {showAdd ? (
        <Button disabled={addBlocked} onPress={startAdd}>
          <Text>{t('profiles.networkSecrets.add')}</Text>
        </Button>
      ) : null}
    </ProfileManageSlot>
  ) : null;

  const body =
    rows.length === 0 && !isAdding && !isEditing ? (
      <EmptyState
        icon={Lock}
        title={t('profiles.networkSecrets.empty')}
        description={null}
        placement="top"
        align="start"
        action={
          canManage ? (
            <ProfileManageSlot permission={permission}>
              {showAdd && limitMessage !== null ? (
                <AccessibleStatus message={limitMessage} tone="warn" className="text-sm" />
              ) : null}
              {showAdd ? (
                <StateAction
                  label={t('profiles.networkSecrets.add')}
                  icon={Plus}
                  disabled={addBlocked}
                  onPress={startAdd}
                />
              ) : null}
            </ProfileManageSlot>
          ) : null
        }
      />
    ) : (
      <View className="gap-3">
        {rows.length > 0 ? <RowGroup>{rows.map(row => renderRow(row))}</RowGroup> : null}
        {canManage ? (
          <ProfileManageSlot permission={permission}>{renderForm()}</ProfileManageSlot>
        ) : null}
        {addSlot}
      </View>
    );

  return (
    <Section label={t('profiles.networkSecrets.title')}>
      <Text variant="muted">{t('profiles.networkSecrets.description')}</Text>
      {body}
      {dialog}
    </Section>
  );
}
