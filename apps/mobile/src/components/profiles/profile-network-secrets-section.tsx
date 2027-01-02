/* eslint-disable max-lines -- the network-secrets section keeps its row view, draft editor, validation copy, and confirmation flow together. */
import { type TFunction } from 'i18next';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';

import {
  NETWORK_SECRET_LIMITS,
  type NetworkSecretEdit,
  type NetworkSecretInputError,
  type NetworkSecretRow,
  networkSecretRows,
  parseNetworkSecretHosts,
  type ProfileVarSource,
  validateNetworkSecretInput,
} from '@/components/profiles/profile-variables-model';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Eye, EyeOff, Lock, Trash2 } from '@/components/ui/icons';
import { RowGroup } from '@/components/ui/row-group';
import { SectionHeader } from '@/components/ui/section-header';
import { Text } from '@/components/ui/text';
import { ICON_TARGET_BOX_CLASS, ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { isolateLtrBidiText } from '@/lib/bidi';
import { clearFormDraft, useFormDraftRef, useFormDraftState } from '@/lib/form-draft';
import { useCloseEditorOnDeniedPermission } from '@/lib/hooks/use-close-editor-on-denied-permission';
import { type OrganizationProfilePermission } from '@/lib/hooks/use-can-manage-profiles';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

export type NetworkSecretEditor =
  | Readonly<{ mode: 'add' }>
  | Readonly<{ mode: 'replace'; key: string }>;

type NetworkSecretField = 'key' | 'value' | 'hosts';

function networkSecretErrorField(error: NetworkSecretInputError): NetworkSecretField {
  if (error === 'duplicate' || error.startsWith('key-')) {
    return 'key';
  }
  if (error.startsWith('value-')) {
    return 'value';
  }
  return 'hosts';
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
    case 'key-scm': {
      return t('profiles.networkSecrets.keyScm');
    }
    case 'duplicate': {
      return t('profiles.keyDuplicate');
    }
    case 'value-empty': {
      return t('profiles.valueRequired');
    }
    case 'value-too-long': {
      return t('profiles.tooLong', { max: NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH });
    }
    case 'value-invalid-chars': {
      return t('profiles.networkSecrets.valueInvalid');
    }
    case 'hosts-empty': {
      return t('profiles.networkSecrets.hostsRequired');
    }
    case 'hosts-too-many': {
      return t('profiles.networkSecrets.hostsTooMany', { max: NETWORK_SECRET_LIMITS.MAX_HOSTS });
    }
    case 'host-too-long': {
      return t('profiles.networkSecrets.hostTooLong', {
        max: NETWORK_SECRET_LIMITS.MAX_HOST_LENGTH,
      });
    }
    case 'host-invalid': {
      return t('profiles.networkSecrets.hostInvalid');
    }
    case 'host-forbidden': {
      return t('profiles.networkSecrets.hostForbidden');
    }
    default: {
      return t('common.somethingWentWrong');
    }
  }
}

function NetworkSecretRowView({
  row,
  isDisabled,
  onReplace,
  onDelete,
}: Readonly<{
  row: NetworkSecretRow;
  isDisabled: boolean;
  onReplace?: () => void;
  onDelete?: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <View className="gap-2 py-3 pl-4 pr-1">
      <View className="flex-row items-center gap-2 pr-3">
        <Text
          className="min-w-0 grow font-mono text-sm text-foreground"
          numberOfLines={1}
          ellipsizeMode="middle"
        >
          {row.key}
        </Text>
        <View className="shrink-0 flex-row items-center gap-1">
          <Lock size={12} color={colors.mutedForeground} />
          <Text
            className="text-sm text-muted-foreground"
            accessibilityLabel={t('profiles.secrets.masked')}
          >
            {row.maskedValue}
          </Text>
        </View>
      </View>
      {row.allowedHosts.length === 0 ? null : (
        <Text variant="muted" className="pr-3 text-xs">
          {isolateLtrBidiText(row.allowedHosts.join(', '))}
        </Text>
      )}
      {onReplace !== undefined && onDelete !== undefined ? (
        <View className="flex-row items-center gap-1">
          <Pressable
            className={cn(ROW_TARGET_CLASS, 'flex-1 flex-row items-center active:opacity-70')}
            accessibilityRole="button"
            accessibilityLabel={t('profiles.networkSecrets.edit', { key: row.key })}
            disabled={isDisabled}
            accessibilityState={{ disabled: isDisabled }}
            onPress={onReplace}
          >
            <Text className="text-sm text-primary">
              {t('profiles.networkSecrets.replaceValue')}
            </Text>
          </Pressable>
          <Pressable
            className={cn(ICON_TARGET_BOX_CLASS, 'active:opacity-70')}
            accessibilityRole="button"
            accessibilityLabel={t('profiles.networkSecrets.delete', { key: row.key })}
            disabled={isDisabled}
            accessibilityState={{ disabled: isDisabled }}
            onPress={onDelete}
          >
            <Trash2 size={18} color={colors.mutedForeground} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}

function NetworkSecretEditForm({
  mode,
  initialKey,
  initialHosts,
  existingKeys,
  isSaving,
  draftScope,
  onCancel,
  onSave,
}: Readonly<{
  mode: 'add' | 'replace';
  initialKey: string;
  initialHosts: string;
  existingKeys: readonly string[];
  isSaving: boolean;
  draftScope: string;
  onCancel: () => void;
  onSave: (secret: NetworkSecretEdit) => Promise<boolean>;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const keyRef = useFormDraftRef(draftScope, 'key', initialKey);
  const valueRef = useFormDraftRef(draftScope, 'value', '');
  const hostsRef = useFormDraftRef(draftScope, 'hosts', initialHosts);
  const [revealed, setRevealed] = useFormDraftState(draftScope, 'revealed', false);
  const [error, setError] = useState<NetworkSecretInputError | null>(null);
  const isReplacing = mode === 'replace';
  const revealLabel = revealed ? t('profiles.secrets.hide') : t('profiles.secrets.reveal');

  const validate = (key: string, value: string, hosts: string): NetworkSecretInputError | null =>
    validateNetworkSecretInput(
      { key, value, allowedHosts: parseNetworkSecretHosts(hosts) },
      existingKeys,
      { replacing: isReplacing }
    );

  const submit = async () => {
    const key = isReplacing ? initialKey : keyRef.current.trim();
    const hosts = parseNetworkSecretHosts(hostsRef.current);
    const invalid = validate(key, valueRef.current, hostsRef.current);
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    await onSave({ key, value: valueRef.current, allowedHosts: hosts });
  };

  const message = error === null ? undefined : networkSecretErrorMessage(t, error);
  const errorField = error === null ? null : networkSecretErrorField(error);

  return (
    <Card>
      <FormField
        label={t('profiles.networkSecrets.keyLabel')}
        defaultValue={keyRef.current}
        disabled={isReplacing}
        required
        autoCapitalize="characters"
        autoCorrect={false}
        error={errorField === 'key' ? message : undefined}
        onChangeText={value => {
          keyRef.current = value;
          if (error !== null && errorField === 'key') {
            setError(validate(value.trim(), valueRef.current, hostsRef.current));
          }
        }}
      />
      <Text variant="caption">{t('profiles.networkSecrets.keyHint')}</Text>
      <FormField
        label={t('profiles.valueLabel')}
        placeholder={t('profiles.networkSecrets.valuePlaceholder')}
        defaultValue={valueRef.current}
        secureTextEntry={!revealed}
        autoCapitalize="none"
        autoCorrect={false}
        error={errorField === 'value' ? message : undefined}
        onChangeText={value => {
          valueRef.current = value;
          if (error !== null && errorField === 'value') {
            setError(validate(keyRef.current.trim(), value, hostsRef.current));
          }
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
      <FormField
        label={t('profiles.networkSecrets.hostsLabel')}
        placeholder={t('profiles.networkSecrets.hostsPlaceholder')}
        defaultValue={hostsRef.current}
        autoCapitalize="none"
        autoCorrect={false}
        error={errorField === 'hosts' ? message : undefined}
        onChangeText={value => {
          hostsRef.current = value;
          if (error !== null && errorField === 'hosts') {
            setError(validate(keyRef.current.trim(), valueRef.current, value));
          }
        }}
      />
      <Text variant="caption">{t('profiles.networkSecrets.hostsHint')}</Text>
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

export function ProfileNetworkSecretsSection({
  profileId,
  vars,
  permission,
  isSaving,
  isDeleting,
  initialEditor,
  onSave,
  onDelete,
}: Readonly<{
  profileId: string;
  vars: readonly ProfileVarSource[];
  permission: OrganizationProfilePermission;
  isSaving: boolean;
  isDeleting: boolean;
  initialEditor?: NetworkSecretEditor | null;
  onSave: (secret: NetworkSecretEdit) => Promise<boolean>;
  onDelete: (key: string) => Promise<boolean>;
}>) {
  const { t } = useTranslation();
  const { confirm, dialog } = useConfirmDialog();
  const canManage = permission === 'allowed';
  const rows = networkSecretRows(vars);
  const atCap = rows.length >= NETWORK_SECRET_LIMITS.MAX_SECRETS;
  const draftScope = `profiles:network-secrets:${profileId}`;
  const editorSeed = canManage ? (initialEditor ?? null) : null;
  const [editor, setEditor] = useFormDraftState<NetworkSecretEditor | null>(
    draftScope,
    'editor',
    editorSeed
  );

  const closeEditor = useCallback(() => {
    setEditor(null);
    clearFormDraft(draftScope);
  }, [draftScope, setEditor]);

  useCloseEditorOnDeniedPermission(permission, closeEditor);

  const startAdd = () => {
    clearFormDraft(draftScope);
    setEditor({ mode: 'add' });
  };

  const startReplace = (key: string) => {
    clearFormDraft(draftScope);
    setEditor({ mode: 'replace', key });
  };

  const saveEditor = async (secret: NetworkSecretEdit): Promise<boolean> => {
    const saved = await onSave(secret);
    if (saved) {
      closeEditor();
    }
    return saved;
  };

  const confirmDelete = (key: string) => {
    if (isDeleting) {
      return;
    }
    confirm({
      title: t('profiles.networkSecrets.deleteTitle', { key: isolateLtrBidiText(key) }),
      message: t('profiles.networkSecrets.deleteMessage'),
      confirmLabel: t('profiles.networkSecrets.deleteConfirm'),
      onConfirm: () => {
        void onDelete(key);
      },
    });
  };

  const existingKeys = vars.map(variable => variable.key);
  const initialHosts =
    editor?.mode === 'replace'
      ? (rows.find(row => row.key === editor.key)?.allowedHosts.join(', ') ?? '')
      : '';

  return (
    <View className="gap-3">
      <SectionHeader label={t('profiles.networkSecrets.title')} />
      <Text variant="muted" className="text-sm">
        {t('profiles.networkSecrets.description')}
      </Text>
      {rows.length === 0 ? (
        <Text variant="muted" className="text-sm">
          {t('profiles.networkSecrets.empty')}
        </Text>
      ) : (
        <RowGroup>
          {rows.map(row => (
            <NetworkSecretRowView
              key={row.key}
              row={row}
              isDisabled={isSaving || isDeleting}
              onReplace={
                canManage
                  ? () => {
                      startReplace(row.key);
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
          ))}
        </RowGroup>
      )}
      {editor !== null && canManage ? (
        <NetworkSecretEditForm
          key={editor.mode === 'add' ? 'add' : editor.key}
          mode={editor.mode}
          initialKey={editor.mode === 'replace' ? editor.key : ''}
          initialHosts={initialHosts}
          existingKeys={existingKeys}
          isSaving={isSaving}
          draftScope={draftScope}
          onCancel={closeEditor}
          onSave={saveEditor}
        />
      ) : null}
      {canManage ? (
        <>
          {atCap ? (
            <AccessibleStatus
              message={t('profiles.networkSecrets.limitReached', {
                max: NETWORK_SECRET_LIMITS.MAX_SECRETS,
              })}
              tone="warn"
              className="text-sm"
            />
          ) : null}
          {editor === null ? (
            <Button
              disabled={atCap}
              onPress={startAdd}
              accessibilityLabel={t('profiles.networkSecrets.add')}
            >
              <Text>{t('profiles.networkSecrets.add')}</Text>
            </Button>
          ) : null}
        </>
      ) : null}
      {dialog}
    </View>
  );
}
