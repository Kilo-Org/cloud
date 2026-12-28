/* eslint-disable max-lines -- one section owns network-secret rows, the inline add/replace form, its validation messages, and both profile caps */
import { type TFunction } from 'i18next';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import {
  MAX_NETWORK_SECRET_HOSTS,
  MAX_NETWORK_SECRETS,
  networkSecretDraftScope,
  type NetworkSecretEdit,
  networkSecretErrorField,
  type NetworkSecretField,
  type NetworkSecretInputError,
  type NetworkSecretRow,
  parseNetworkSecretHosts,
  validateNetworkSecretInput,
} from '@/components/profiles/profile-network-secrets-model';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { Eye, EyeOff, Trash2 } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import {
  COMPACT_CONTROL_BOX_CLASS,
  COMPACT_CONTROL_HIT_SLOP,
  ROW_TARGET_CLASS,
  SECTION_ACTION_BOX_CLASS,
  SECTION_ACTION_HIT_SLOP,
} from '@/lib/a11y/tap-target';
import { useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { type OrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

type NetworkSecretFormErrors = {
  key?: NetworkSecretInputError;
  value?: NetworkSecretInputError;
  allowedHosts?: NetworkSecretInputError;
};

function withFieldError(
  errors: NetworkSecretFormErrors,
  field: NetworkSecretField,
  error: NetworkSecretInputError | undefined
): NetworkSecretFormErrors {
  if (field === 'key') {
    return { ...errors, key: error };
  }
  if (field === 'value') {
    return { ...errors, value: error };
  }
  return { ...errors, allowedHosts: error };
}

function networkSecretErrorMessage(t: TFunction, error: NetworkSecretInputError): string {
  switch (error) {
    case 'key-empty': {
      return t('common.required');
    }
    case 'key-too-long': {
      return t('profiles.keyTooLong');
    }
    case 'key-invalid': {
      return t('profiles.networkSecrets.keyInvalid');
    }
    case 'key-reserved': {
      return t('profiles.keyReserved');
    }
    case 'key-managed-scm': {
      return t('profiles.networkSecrets.keyManagedScm');
    }
    case 'key-duplicate': {
      return t('profiles.keyDuplicate');
    }
    case 'value-required': {
      return t('profiles.valueRequired');
    }
    case 'value-too-long': {
      return t('profiles.networkSecrets.valueTooLong');
    }
    case 'value-invalid': {
      return t('profiles.networkSecrets.valueInvalid');
    }
    case 'hosts-empty': {
      return t('profiles.networkSecrets.hostsRequired');
    }
    case 'hosts-too-many': {
      return t('profiles.networkSecrets.hostsTooMany', { max: MAX_NETWORK_SECRET_HOSTS });
    }
    case 'host-too-long': {
      return t('profiles.networkSecrets.hostTooLong');
    }
    case 'host-invalid': {
      return t('profiles.networkSecrets.hostInvalid');
    }
    case 'host-forbidden': {
      return t('profiles.networkSecrets.hostForbidden');
    }
    default: {
      const _exhaustive: never = error;
      return _exhaustive;
    }
  }
}

/** Content-shaped placeholder for the network-secret rows and header. */
export function NetworkSecretsSkeleton() {
  const { t } = useTranslation();
  return (
    <Section label={t('profiles.networkSecrets.title')}>
      <RowGroup>
        <RowSkeleton subtitle trailingControl />
      </RowGroup>
    </Section>
  );
}

type NetworkSecretEditFormProps = Readonly<{
  isNew: boolean;
  initialKey: string;
  initialAllowedHosts: string;
  draftScope: string;
  existingKeys: readonly string[];
  isSaving: boolean;
  onCancel: () => void;
  onSave: (edit: NetworkSecretEdit) => Promise<boolean>;
}>;

function NetworkSecretEditForm({
  isNew,
  initialKey,
  initialAllowedHosts,
  draftScope,
  existingKeys,
  isSaving,
  onCancel,
  onSave,
}: NetworkSecretEditFormProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const keyRef = useFormDraftRef(draftScope, 'key', initialKey);
  const valueRef = useFormDraftRef(draftScope, 'value', '');
  const hostsRef = useFormDraftRef(draftScope, 'allowedHosts', initialAllowedHosts);
  const [revealed, setRevealed] = useFormDraftState(draftScope, 'revealed', false);
  const [errors, setErrors] = useState<NetworkSecretFormErrors>({});

  const validate = (): NetworkSecretInputError | null =>
    validateNetworkSecretInput(
      {
        key: keyRef.current,
        value: valueRef.current,
        allowedHosts: hostsRef.current,
      },
      { existingKeys: isNew ? existingKeys : [], isNew }
    );

  const setFieldError = (field: NetworkSecretField, error: NetworkSecretInputError | undefined) => {
    setErrors(current => withFieldError(current, field, error));
  };

  const revalidateField = (field: NetworkSecretField) => {
    if (errors[field] === undefined) {
      return;
    }
    const error = validate();
    setFieldError(
      field,
      error !== null && networkSecretErrorField(error) === field ? error : undefined
    );
  };

  const submit = async () => {
    const error = validate();
    if (error !== null) {
      setErrors(withFieldError({}, networkSecretErrorField(error), error));
      return;
    }
    setErrors({});
    await onSave({
      key: isNew ? keyRef.current : initialKey,
      value: valueRef.current,
      allowedHosts: parseNetworkSecretHosts(hostsRef.current),
      isReplacement: !isNew,
    });
  };

  const revealLabel = revealed ? t('profiles.secrets.hide') : t('profiles.secrets.reveal');

  return (
    <Card>
      <View className="gap-1.5">
        <FormField
          label={t('profiles.keyLabel')}
          defaultValue={keyRef.current}
          disabled={!isNew}
          required
          autoCapitalize="none"
          autoCorrect={false}
          error={errors.key === undefined ? undefined : networkSecretErrorMessage(t, errors.key)}
          onChangeText={value => {
            keyRef.current = value;
            revalidateField('key');
          }}
        />
      </View>
      <FormField
        label={t('profiles.valueLabel')}
        placeholder={
          isNew ? t('profiles.secrets.valuePlaceholder') : t('profiles.secrets.newValuePlaceholder')
        }
        defaultValue={valueRef.current}
        secureTextEntry={!revealed}
        autoCapitalize="none"
        autoCorrect={false}
        error={errors.value === undefined ? undefined : networkSecretErrorMessage(t, errors.value)}
        onChangeText={value => {
          valueRef.current = value;
          revalidateField('value');
        }}
      />
      <Pressable
        className={cn(
          ROW_TARGET_CLASS,
          'flex-row items-center gap-2 self-start px-1 active:opacity-70'
        )}
        accessibilityRole="button"
        accessibilityLabel={revealLabel}
        onPress={() => {
          setRevealed(current => !current);
        }}
      >
        {revealed ? (
          <EyeOff size={18} color={colors.mutedForeground} />
        ) : (
          <Eye size={18} color={colors.mutedForeground} />
        )}
        <Text variant="muted">{revealLabel}</Text>
      </Pressable>
      <View className="gap-1.5">
        <FormField
          label={t('profiles.networkSecrets.allowedHostsLabel')}
          placeholder={t('profiles.networkSecrets.allowedHostsPlaceholder')}
          defaultValue={hostsRef.current}
          autoCapitalize="none"
          autoCorrect={false}
          error={
            errors.allowedHosts === undefined
              ? undefined
              : networkSecretErrorMessage(t, errors.allowedHosts)
          }
          onChangeText={value => {
            hostsRef.current = value;
            revalidateField('allowedHosts');
          }}
        />
        <Text variant="caption">{t('profiles.networkSecrets.allowedHostsHint')}</Text>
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
          <Text>{t('common.save')}</Text>
        </Button>
      </View>
    </Card>
  );
}

type NetworkSecretRowViewProps = Readonly<{
  row: NetworkSecretRow;
  canManage: boolean;
  isDeleting: boolean;
  onReplace: () => void;
  onDelete: () => void;
}>;

function NetworkSecretRowView({
  row,
  canManage,
  isDeleting,
  onReplace,
  onDelete,
}: NetworkSecretRowViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <View className="gap-2 px-4 py-3">
      <View className="flex-row items-center gap-2">
        <Text
          className="min-w-0 flex-1 font-mono text-sm text-foreground"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {row.key}
        </Text>
        {canManage ? (
          <View className="flex-row items-center gap-1">
            <Pressable
              className={cn(
                SECTION_ACTION_BOX_CLASS,
                'shrink-0 items-center justify-center px-1 active:opacity-70'
              )}
              hitSlop={SECTION_ACTION_HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel={t('profiles.networkSecrets.replaceValueLabel', { key: row.key })}
              onPress={onReplace}
            >
              <Text variant="caption" className="text-primary">
                {t('profiles.networkSecrets.replaceValue')}
              </Text>
            </Pressable>
            <Pressable
              className={cn(COMPACT_CONTROL_BOX_CLASS, 'active:opacity-70')}
              hitSlop={COMPACT_CONTROL_HIT_SLOP}
              accessibilityRole="button"
              accessibilityLabel={t('profiles.networkSecrets.deleteLabel', { key: row.key })}
              disabled={isDeleting}
              accessibilityState={{ disabled: isDeleting }}
              onPress={onDelete}
            >
              <Trash2 size={16} color={colors.mutedForeground} />
            </Pressable>
          </View>
        ) : null}
      </View>
      {row.allowedHosts.length > 0 ? (
        <View className="flex-row flex-wrap gap-1.5">
          {row.allowedHosts.map(host => (
            <View key={host} className="rounded-full border border-border bg-card px-2 py-0.5">
              <Text variant="mono" className="text-xs text-muted-foreground">
                {host}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

type ProfileNetworkSecretsSectionProps = Readonly<{
  profileId: string;
  permission: OrganizationProfilePermission;
  rows: readonly NetworkSecretRow[];
  existingKeys: readonly string[];
  totalVariableCount: number;
  /** `null` closed, `''` adding, any other value the key being replaced. */
  editingKey: string | null;
  isSaving: boolean;
  isDeleting: boolean;
  onStartAdd: () => void;
  onStartReplace: (key: string) => void;
  onCloseEditor: () => void;
  onSave: (edit: NetworkSecretEdit) => Promise<boolean>;
  onConfirmDelete: (key: string) => void;
}>;

/**
 * The network-secrets section of the profile Variables screen: saved rows with
 * their allowed domains, plus a permission-gated inline add/replace form.
 */
export function ProfileNetworkSecretsSection({
  profileId,
  permission,
  rows,
  existingKeys,
  totalVariableCount,
  editingKey,
  isSaving,
  isDeleting,
  onStartAdd,
  onStartReplace,
  onCloseEditor,
  onSave,
  onConfirmDelete,
}: ProfileNetworkSecretsSectionProps) {
  const { t } = useTranslation();
  const canManage = permission === 'allowed';
  const draftScope = networkSecretDraftScope(profileId);
  const atNetworkCap = rows.length >= MAX_NETWORK_SECRETS;
  const atSharedCap = totalVariableCount >= MAX_PROFILE_VARS;
  const atCap = atNetworkCap || atSharedCap;

  // A restored editor whose row is gone reads as closed, so the add action
  // remains available instead of stranding the reader in a dead replacement.
  const orphanedEdit =
    editingKey !== null && editingKey !== '' && !rows.some(row => row.key === editingKey);
  const isAdding = canManage && editingKey === '';
  const editedIndex = rows.findIndex(
    row => canManage && editingKey !== null && editingKey !== '' && row.key === editingKey
  );
  const showAction = editingKey === null || orphanedEdit;
  const replacingRow = editedIndex === -1 ? undefined : rows[editedIndex];

  const renderRow = (row: NetworkSecretRow) => (
    <NetworkSecretRowView
      key={row.key}
      row={row}
      canManage={canManage}
      isDeleting={isDeleting}
      onReplace={() => {
        onStartReplace(row.key);
      }}
      onDelete={() => {
        onConfirmDelete(row.key);
      }}
    />
  );

  const renderEditForm = (isNew: boolean, initialKey: string, initialHosts: string) => (
    <NetworkSecretEditForm
      key={isNew ? 'new' : `edit-${initialKey}`}
      isNew={isNew}
      initialKey={initialKey}
      initialAllowedHosts={initialHosts}
      draftScope={draftScope}
      existingKeys={existingKeys}
      isSaving={isSaving}
      onCancel={onCloseEditor}
      onSave={onSave}
    />
  );

  let rowsContent: ReactNode = (
    <RowGroup>
      <View className="px-4 py-3">
        <Text variant="caption">{t('profiles.networkSecrets.empty')}</Text>
      </View>
    </RowGroup>
  );
  if (rows.length > 0) {
    rowsContent =
      editedIndex === -1 || replacingRow === undefined ? (
        <RowGroup>{rows.map(row => renderRow(row))}</RowGroup>
      ) : (
        <>
          {editedIndex > 0 ? (
            <RowGroup>{rows.slice(0, editedIndex).map(row => renderRow(row))}</RowGroup>
          ) : null}
          {renderEditForm(false, replacingRow.key, replacingRow.allowedHosts.join(', '))}
          {editedIndex < rows.length - 1 ? (
            <RowGroup>{rows.slice(editedIndex + 1).map(row => renderRow(row))}</RowGroup>
          ) : null}
        </>
      );
  }

  return (
    <Section
      label={t('profiles.networkSecrets.title')}
      actionLabel={t('profiles.networkSecrets.add')}
      actionHidden={!canManage || !showAction}
      actionDisabled={atCap}
      onActionPress={() => {
        if (!atCap) {
          onStartAdd();
        }
      }}
    >
      <Text variant="caption">{t('profiles.networkSecrets.hint')}</Text>
      {rowsContent}
      {isAdding ? renderEditForm(true, '', '') : null}
      <ProfileNetworkSecretsSectionGuidance />
      {canManage && showAction && atCap ? (
        <AccessibleStatus
          message={
            atNetworkCap
              ? t('profiles.networkSecrets.limitReached', { max: MAX_NETWORK_SECRETS })
              : t('profiles.networkSecrets.sharedLimitReached', { max: MAX_PROFILE_VARS })
          }
          tone="warn"
          className="text-sm"
        />
      ) : null}
    </Section>
  );
}

function ProfileNetworkSecretsSectionGuidance() {
  const { t } = useTranslation();
  return (
    <View className="gap-1">
      <Text variant="caption">{t('profiles.networkSecrets.guidance')}</Text>
    </View>
  );
}
