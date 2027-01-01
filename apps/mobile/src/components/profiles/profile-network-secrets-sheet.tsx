/* eslint-disable max-lines -- the sheet and its section share the network-secret form, validation copy, and row anatomy */
import { type TFunction } from 'i18next';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, ScrollView, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { SheetHeader } from '@/components/sheet-header';
import { EmptyState } from '@/components/empty-state';
import {
  NETWORK_SECRET_MAX_HOSTS,
  NETWORK_SECRET_MAX_KEY_LENGTH,
  NETWORK_SECRET_MAX_SECRETS,
  NETWORK_SECRET_MAX_VALUE_LENGTH,
  type NetworkSecretInputError,
  type NetworkSecretRow,
  normalizeNetworkSecretHosts,
  parseNetworkSecretHosts,
  validateNetworkSecretInput,
} from '@/components/profiles/profile-variables-model';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Eye, EyeOff, Globe, Trash2 } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { ICON_TARGET_BOX_CLASS, ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { MAX_PROFILE_VARS } from '@/lib/agent-profile-forms';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { cn } from '@/lib/utils';

/** A network secret save, normalized for `setVar`. */
export type NetworkSecretSaveInput = Readonly<{
  key: string;
  value: string;
  allowedHosts: readonly string[];
}>;

type ProfileNetworkSecretSheetProps = Readonly<{
  visible: boolean;
  onClose: () => void;
  /** The stored secret being replaced, or null when adding a new one. */
  secret: NetworkSecretRow | null;
  /** The profile's stored keys, so a new secret cannot collide with one. */
  existingKeys: readonly string[];
  networkSecretCount: number;
  isSaving: boolean;
  onSave: (input: NetworkSecretSaveInput, replacing: boolean) => Promise<boolean>;
}>;

function networkSecretErrorText(t: TFunction, error: NetworkSecretInputError): string {
  switch (error) {
    case 'key-empty': {
      return t('profiles.networkSecrets.errors.keyEmpty');
    }
    case 'key-too-long': {
      return t('profiles.networkSecrets.errors.keyTooLong', {
        max: NETWORK_SECRET_MAX_KEY_LENGTH,
      });
    }
    case 'key-invalid': {
      return t('profiles.networkSecrets.errors.keyInvalid');
    }
    case 'key-reserved': {
      return t('profiles.networkSecrets.errors.keyReserved');
    }
    case 'key-scm': {
      return t('profiles.networkSecrets.errors.keyScm');
    }
    case 'value-empty': {
      return t('profiles.networkSecrets.errors.valueEmpty');
    }
    case 'value-too-long': {
      return t('profiles.networkSecrets.errors.valueTooLong', {
        max: NETWORK_SECRET_MAX_VALUE_LENGTH,
      });
    }
    case 'value-invalid': {
      return t('profiles.networkSecrets.errors.valueInvalid');
    }
    case 'value-masked': {
      return t('profiles.networkSecrets.errors.valueMasked');
    }
    case 'hosts-empty': {
      return t('profiles.networkSecrets.errors.hostsEmpty');
    }
    case 'hosts-too-many': {
      return t('profiles.networkSecrets.errors.hostsTooMany', {
        max: NETWORK_SECRET_MAX_HOSTS,
      });
    }
    case 'host-too-long': {
      return t('profiles.networkSecrets.errors.hostTooLong');
    }
    case 'host-invalid': {
      return t('profiles.networkSecrets.errors.hostInvalid');
    }
    case 'host-forbidden': {
      return t('profiles.networkSecrets.errors.hostForbidden');
    }
    case 'duplicate': {
      return t('profiles.networkSecrets.errors.duplicate');
    }
    case 'limit': {
      return t('profiles.networkSecrets.limitReached', { max: NETWORK_SECRET_MAX_SECRETS });
    }
    default: {
      return t('profiles.networkSecrets.saveFailed');
    }
  }
}

function keyErrorOf(error: NetworkSecretInputError | null): NetworkSecretInputError | null {
  if (error === null) {
    return null;
  }
  return error.startsWith('key-') || error === 'duplicate' ? error : null;
}

function valueErrorOf(error: NetworkSecretInputError | null): NetworkSecretInputError | null {
  if (error === null) {
    return null;
  }
  return error.startsWith('value-') ? error : null;
}

function hostsErrorOf(error: NetworkSecretInputError | null): NetworkSecretInputError | null {
  if (error === null) {
    return null;
  }
  return error.startsWith('host') || error === 'limit' ? error : null;
}

function networkSecretsLimitMessage({
  t,
  canManage,
  atNetworkCap,
  atVariableCap,
}: {
  t: TFunction;
  canManage: boolean;
  atNetworkCap: boolean;
  atVariableCap: boolean;
}): string | undefined {
  if (!canManage) {
    return undefined;
  }
  if (atNetworkCap) {
    return t('profiles.networkSecrets.limitReached', { max: NETWORK_SECRET_MAX_SECRETS });
  }
  if (atVariableCap) {
    return t('profiles.variableLimitReached', { max: MAX_PROFILE_VARS });
  }
  return undefined;
}

type ProfileNetworkSecretsSectionProps = Readonly<{
  rows: readonly NetworkSecretRow[];
  canManage: boolean;
  atVariableCap: boolean;
  isDeleting: boolean;
  onAdd: () => void;
  onEdit: (row: NetworkSecretRow) => void;
  onDelete: (row: NetworkSecretRow) => void;
}>;

/** The network secrets block on the Profile Variables screen. */
export function ProfileNetworkSecretsSection({
  rows,
  canManage,
  atVariableCap,
  isDeleting,
  onAdd,
  onEdit,
  onDelete,
}: ProfileNetworkSecretsSectionProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const atNetworkCap = rows.length >= NETWORK_SECRET_MAX_SECRETS;
  const limitMessage = networkSecretsLimitMessage({
    t,
    canManage,
    atNetworkCap,
    atVariableCap,
  });

  return (
    <Section
      label={t('profiles.networkSecrets.title')}
      actionLabel={t('profiles.networkSecrets.add')}
      actionHidden={!canManage}
      actionDisabled={atVariableCap || atNetworkCap}
      onActionPress={onAdd}
      notice={
        limitMessage === undefined ? undefined : (
          <Text variant="caption" className="text-warn">
            {limitMessage}
          </Text>
        )
      }
    >
      <Text variant="muted">{t('profiles.networkSecrets.description')}</Text>
      {rows.length === 0 ? (
        <EmptyState
          icon={Globe}
          title={t('profiles.networkSecrets.empty')}
          description={null}
          placement="top"
          align="start"
        />
      ) : (
        <RowGroup>
          {rows.map(row => (
            <RowFrame
              key={row.key}
              icon={Globe}
              title={row.key}
              titleClassName="font-mono text-foreground"
              subtitle={{
                text: row.allowedHosts.join(', '),
                face: 'mono',
                numberOfLines: 2,
                hiddenFromAccessibility: canManage,
              }}
              pressTarget={canManage ? 'content' : 'row'}
              onPress={
                canManage
                  ? () => {
                      onEdit(row);
                    }
                  : undefined
              }
              contentAccessibilityLabel={
                canManage
                  ? [
                      t('profiles.networkSecrets.editNamed', { key: row.key }),
                      row.allowedHosts.join(', '),
                    ]
                      .filter(part => part.length > 0)
                      .join(', ')
                  : undefined
              }
              trailing={
                canManage
                  ? {
                      kind: 'node',
                      target: true,
                      node: (
                        <Pressable
                          className={cn(ICON_TARGET_BOX_CLASS, 'active:opacity-70')}
                          accessibilityRole="button"
                          accessibilityLabel={t('profiles.networkSecrets.deleteNamed', {
                            key: row.key,
                          })}
                          disabled={isDeleting}
                          accessibilityState={{ disabled: isDeleting }}
                          onPress={() => {
                            onDelete(row);
                          }}
                        >
                          <Trash2 size={18} color={colors.mutedForeground} />
                        </Pressable>
                      ),
                    }
                  : undefined
              }
            />
          ))}
        </RowGroup>
      )}
    </Section>
  );
}

/** Add or replace one profile network secret in a native sheet. */
export function ProfileNetworkSecretSheet({
  visible,
  onClose,
  secret,
  existingKeys,
  networkSecretCount,
  isSaving,
  onSave,
}: ProfileNetworkSecretSheetProps) {
  // The draft belongs to one open: a reopened sheet mounts a fresh body while
  // the previous one stays mounted through the native dismissal animation.
  const open = useRef<{
    visible: boolean;
    generation: number;
    secret: NetworkSecretRow | null;
  }>({ visible: false, generation: 0, secret: null });
  const draftDirty = useRef(false);
  if (open.current.visible !== visible) {
    open.current.visible = visible;
    if (visible) {
      open.current.generation += 1;
      open.current.secret = secret;
      draftDirty.current = false;
    }
  }

  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () => draftDirty.current,
    isRunning: () => isSaving,
    onDiscard: onClose,
  });

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissGestures={false}
      onRequestDismiss={requestDismiss}
      showHandle={false}
    >
      <NetworkSecretDraft
        key={open.current.generation}
        secret={open.current.secret}
        existingKeys={existingKeys}
        networkSecretCount={networkSecretCount}
        isSaving={isSaving}
        onSave={onSave}
        onRequestClose={requestClose}
        dirtyRef={draftDirty}
      />
      {dialog}
    </Sheet>
  );
}

function NetworkSecretDraft({
  secret,
  existingKeys,
  networkSecretCount,
  isSaving,
  onSave,
  onRequestClose,
  dirtyRef,
}: Omit<ProfileNetworkSecretSheetProps, 'visible' | 'onClose'> &
  Readonly<{ onRequestClose: () => void; dirtyRef: { current: boolean } }>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const insets = useSafeAreaInsets();
  const initialKey = secret?.key ?? '';
  const initialHosts = secret?.allowedHosts.join(', ') ?? '';
  const keyRef = useRef(initialKey);
  const valueRef = useRef('');
  const hostsRef = useRef(initialHosts);
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState<NetworkSecretInputError | null>(null);
  const isReplacing = secret !== null;
  const revealLabel = revealed ? t('profiles.secrets.hide') : t('profiles.secrets.reveal');
  const keyError = keyErrorOf(error);
  const valueError = valueErrorOf(error);
  const hostsError = hostsErrorOf(error);

  const updateDirty = () => {
    dirtyRef.current =
      keyRef.current !== initialKey || valueRef.current !== '' || hostsRef.current !== initialHosts;
  };

  const submit = async () => {
    if (isSaving) {
      return;
    }
    const key = keyRef.current;
    const value = valueRef.current;
    const allowedHosts = parseNetworkSecretHosts(hostsRef.current);
    const invalid = validateNetworkSecretInput(
      { key, value, allowedHosts: hostsRef.current },
      { takenKeys: existingKeys, networkSecretCount, replacing: isReplacing }
    );
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    await onSave(
      {
        key,
        value,
        allowedHosts: normalizeNetworkSecretHosts(allowedHosts),
      },
      isReplacing
    );
  };

  return (
    <>
      <View
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="items-center pb-1 pt-2.5"
      >
        <View className="h-1.5 w-10 rounded-full bg-muted-soft" />
      </View>
      <SheetHeader
        title={
          isReplacing ? t('profiles.networkSecrets.editTitle') : t('profiles.networkSecrets.add')
        }
        variant="close"
        onDone={onRequestClose}
        topInset="never"
        surfaceClassName="bg-card"
      />
      <ScrollView
        className="max-h-120"
        contentContainerClassName="gap-4 px-4 pb-6"
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        <Text variant="muted">{t('profiles.networkSecrets.formDescription')}</Text>
        <FormField
          label={t('profiles.networkSecrets.variableNameLabel')}
          defaultValue={keyRef.current}
          disabled={isReplacing || isSaving}
          className={isReplacing ? 'bg-muted text-foreground opacity-100' : undefined}
          required
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('profiles.networkSecrets.variableNamePlaceholder')}
          error={keyError === null ? undefined : networkSecretErrorText(t, keyError)}
          onChangeText={value => {
            keyRef.current = value;
            updateDirty();
            setError(null);
          }}
        />
        <View className="gap-1.5">
          <FormField
            label={t('profiles.valueLabel')}
            defaultValue={valueRef.current}
            disabled={isSaving}
            secureTextEntry={!revealed}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={
              isReplacing
                ? t('profiles.secrets.newValuePlaceholder')
                : t('profiles.networkSecrets.valuePlaceholder')
            }
            error={valueError === null ? undefined : networkSecretErrorText(t, valueError)}
            onChangeText={value => {
              valueRef.current = value;
              updateDirty();
              setError(null);
            }}
          />
          <Pressable
            className={cn(
              ROW_TARGET_CLASS,
              'flex-row items-center gap-2 self-start active:opacity-70'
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
        </View>
        <FormField
          label={t('profiles.networkSecrets.allowedHostsLabel')}
          defaultValue={hostsRef.current}
          disabled={isSaving}
          required
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={t('profiles.networkSecrets.allowedHostsPlaceholder')}
          error={hostsError === null ? undefined : networkSecretErrorText(t, hostsError)}
          onChangeText={value => {
            hostsRef.current = value;
            updateDirty();
            setError(null);
          }}
        />
        <Text variant="caption">{t('profiles.networkSecrets.allowedHostsHelp')}</Text>
        <Button
          loading={isSaving}
          disabled={isSaving}
          onPress={() => {
            void submit();
          }}
        >
          <Text>{t('common.save')}</Text>
        </Button>
      </ScrollView>
      <View style={{ height: insets.bottom }} className="bg-card" />
    </>
  );
}
