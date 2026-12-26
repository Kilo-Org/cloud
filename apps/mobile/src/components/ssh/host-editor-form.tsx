import { useFocusEffect } from 'expo-router';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { HostForwardsSection } from '@/components/ssh/forwards/host-forwards-section';
import { HostKeyFields, HostPasswordFields } from '@/components/ssh/host-credential-fields';
import { PickerField } from '@/components/ssh/picker-field';
import { SwitchField } from '@/components/ssh/switch-field';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { MenuSheet, type MenuSheetOption } from '@/components/ui/menu-sheet';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { SSH_AUTH_METHODS } from '@/lib/persist/schema';
import { takeCreatedKeyId } from '@/lib/ssh/created-key';
import {
  type HostFormErrorKind,
  type HostFormIssue,
  hostFormIssue,
  hostFormValuesOf,
  jumpHostCandidates,
  type SshAuthMethod,
  toHostInput,
  validateHostInput,
} from '@/lib/ssh/host-form';
import { type SshHost, type SshHostInput, SshJumpHostCycleError } from '@/lib/ssh/hosts';
import { type SshKeyMetadata } from '@/lib/ssh/keys';

type HostEditorFormProps = Readonly<{
  host: SshHost | null;
  /** Every stored host; the jump picker offers all but this one. */
  hosts: readonly SshHost[];
  keys: readonly SshKeyMetadata[];
  saving: boolean;
  /** The store's refusal of the last save, when it refused one. */
  saveError?: unknown;
  onSubmit: (input: SshHostInput) => void;
}>;

type OpenPicker = 'key' | 'jump' | null;

/** The gap the save bar keeps past the bottom safe-area inset. */
const BOTTOM_GAP = 16;

const AUTH_METHOD_LABEL_KEYS = {
  password: 'ssh.editor.password',
  key: 'ssh.editor.key',
  keyboard_interactive: 'ssh.editor.interactive',
} as const satisfies Record<SshAuthMethod, string>;

export function HostEditorForm({
  host,
  hosts,
  keys,
  saving,
  saveError,
  onSubmit,
}: HostEditorFormProps) {
  const { t } = useTranslation();
  const { bottom } = useSafeAreaInsets();
  const initial = hostFormValuesOf(host);

  // iOS: the text lives in the ref its field writes to; state only holds what
  // the layout and the choices show (apps/mobile/AGENTS.md).
  const labelRef = useRef(initial.label);
  const hostnameRef = useRef(initial.hostname);
  const portRef = useRef(initial.portText);
  const usernameRef = useRef(initial.username);
  const passwordRef = useRef(initial.password);
  const sessionRef = useRef(initial.tmuxSessionName);

  const [authMethod, setAuthMethod] = useState<SshAuthMethod>(initial.authMethod);
  const [savePassword, setSavePassword] = useState(initial.savePassword);
  const [keyId, setKeyId] = useState<string | null>(initial.keyId);
  const [jumpHostId, setJumpHostId] = useState<string | null>(initial.jumpHostId);
  const [tmuxAttach, setTmuxAttach] = useState(initial.tmuxAttach);
  const [issues, setIssues] = useState<readonly HostFormIssue[]>([]);
  const [picker, setPicker] = useState<OpenPicker>(null);

  // The key screens push over this one, so returning focus is where their
  // result arrives: the key they created becomes this host's key.
  useFocusEffect(
    useCallback(() => {
      const created = takeCreatedKeyId();
      if (created !== null) {
        setKeyId(created);
      }
    }, [])
  );

  const jumpCycle = saveError instanceof SshJumpHostCycleError;
  const otherHosts = jumpHostCandidates(hosts, host?.id ?? null);
  const selectedKey = keys.find(key => key.id === keyId) ?? null;
  const selectedJump = otherHosts.find(candidate => candidate.id === jumpHostId) ?? null;

  function errorMessage(kind: HostFormErrorKind | undefined): string | undefined {
    if (kind === undefined) {
      return undefined;
    }
    if (kind === 'invalidPort') {
      return t('ssh.errors.invalidPort');
    }
    if (kind === 'invalidCharacters') {
      return t('ssh.errors.invalidCharacters');
    }
    return t('ssh.editor.fieldRequired');
  }

  const authOptions: { value: SshAuthMethod; label: string }[] = SSH_AUTH_METHODS.map(value => ({
    value,
    label: t(AUTH_METHOD_LABEL_KEYS[value]),
  }));

  const jumpOptions: MenuSheetOption[] = [
    { label: t('ssh.editor.directConnection'), selected: jumpHostId === null },
    ...otherHosts.map(candidate => ({
      label: candidate.label,
      selected: candidate.id === jumpHostId,
    })),
  ];

  const keyOptions: MenuSheetOption[] = keys.map(key => ({
    label: key.label,
    selected: key.id === keyId,
  }));

  function save() {
    const input = toHostInput({
      label: labelRef.current,
      hostname: hostnameRef.current,
      portText: portRef.current,
      username: usernameRef.current,
      authMethod,
      password: passwordRef.current,
      savePassword,
      keyId,
      jumpHostId,
      tmuxAttach,
      tmuxSessionName: sessionRef.current,
    });
    const found = validateHostInput(input);
    setIssues(found);
    if (found.length > 0) {
      return;
    }
    onSubmit(input);
  }

  return (
    <>
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-5 px-4 pt-4"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <FormField
          label={t('ssh.editor.label')}
          placeholder={t('ssh.editor.labelPlaceholder')}
          defaultValue={initial.label}
          disabled={saving}
          error={errorMessage(hostFormIssue(issues, 'label'))}
          onChangeText={value => {
            labelRef.current = value;
          }}
        />
        <FormField
          label={t('ssh.editor.hostname')}
          placeholder={t('ssh.editor.hostnamePlaceholder')}
          defaultValue={initial.hostname}
          disabled={saving}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          error={errorMessage(hostFormIssue(issues, 'hostname'))}
          onChangeText={value => {
            hostnameRef.current = value;
          }}
        />
        <FormField
          label={t('ssh.editor.port')}
          defaultValue={initial.portText}
          disabled={saving}
          keyboardType="number-pad"
          maxLength={5}
          error={errorMessage(hostFormIssue(issues, 'port'))}
          onChangeText={value => {
            portRef.current = value;
          }}
        />
        <FormField
          label={t('ssh.editor.username')}
          defaultValue={initial.username}
          disabled={saving}
          autoCapitalize="none"
          autoCorrect={false}
          error={errorMessage(hostFormIssue(issues, 'username'))}
          onChangeText={value => {
            usernameRef.current = value;
          }}
        />

        <View className="gap-1.5">
          <FormFieldLabel label={t('profile.providerKeys.authMethod')} />
          <SegmentedControl
            accessibilityLabel={t('profile.providerKeys.authMethod')}
            options={authOptions}
            value={authMethod}
            onChange={setAuthMethod}
          />
        </View>

        {authMethod === 'password' ? (
          <HostPasswordFields
            password={initial.password}
            savePassword={savePassword}
            disabled={saving}
            onPasswordChange={value => {
              passwordRef.current = value;
            }}
            onSavePasswordChange={setSavePassword}
          />
        ) : null}

        {authMethod === 'key' ? (
          <HostKeyFields
            keys={keys}
            selectedKey={selectedKey}
            error={errorMessage(hostFormIssue(issues, 'keyId'))}
            disabled={saving}
            onChoose={() => {
              setPicker('key');
            }}
          />
        ) : null}

        <PickerField
          label={t('ssh.editor.jumpHost')}
          value={selectedJump?.label ?? t('ssh.editor.directConnection')}
          placeholder={t('ssh.editor.directConnection')}
          error={jumpCycle ? t('ssh.errors.jumpCycle') : undefined}
          disabled={saving}
          onPress={() => {
            setPicker('jump');
          }}
        />

        <HostForwardsSection hostId={host?.id ?? null} disabled={saving} />

        <SwitchField
          label={t('ssh.editor.tmuxAttach')}
          value={tmuxAttach}
          onValueChange={setTmuxAttach}
        />
        {tmuxAttach ? (
          <FormField
            label={t('ssh.editor.tmuxSession')}
            defaultValue={initial.tmuxSessionName}
            disabled={saving}
            autoCapitalize="none"
            autoCorrect={false}
            error={errorMessage(hostFormIssue(issues, 'tmuxSessionName'))}
            onChangeText={value => {
              sessionRef.current = value;
            }}
          />
        ) : null}
      </DetailScreenScrollView>

      <View className="gap-2 px-4 pt-3" style={{ paddingBottom: bottom + BOTTOM_GAP }}>
        <AccessibleStatus
          message={saveError === undefined || jumpCycle ? null : t('ssh.editor.saveFailed')}
          className="text-sm"
        />
        <Button className={STATE_ACTION_CLASS} loading={saving} disabled={saving} onPress={save}>
          <Text>{t('common.save')}</Text>
        </Button>
      </View>

      <MenuSheet
        visible={picker === 'key'}
        title={t('ssh.editor.key')}
        options={keyOptions}
        cancelLabel={t('common.cancel')}
        onClose={() => {
          setPicker(null);
        }}
        onSelect={index => {
          const key = keys[index];
          if (key) {
            setKeyId(key.id);
          }
          setPicker(null);
        }}
      />

      <MenuSheet
        visible={picker === 'jump'}
        title={t('ssh.editor.jumpHost')}
        options={jumpOptions}
        cancelLabel={t('common.cancel')}
        onClose={() => {
          setPicker(null);
        }}
        onSelect={index => {
          if (index === 0) {
            setJumpHostId(null);
          } else {
            const candidate = otherHosts[index - 1];
            if (candidate) {
              setJumpHostId(candidate.id);
            }
          }
          setPicker(null);
        }}
      />
    </>
  );
}
