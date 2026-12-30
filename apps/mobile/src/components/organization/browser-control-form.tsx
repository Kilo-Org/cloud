import { ORGANIZATION_BROWSER_CONTROL_MODES } from '@kilocode/app-shared/organizations';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type TextInput, View } from 'react-native';

import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChoiceRow } from '@/components/ui/choice-row';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import {
  type OrganizationBrowserControl,
  parseBrowserOriginLines,
} from '@/lib/organization/browser-control';
import { codeFieldTextStyle } from '@/lib/rtl-text';

type BrowserControlFormProps = Readonly<{
  savedControl: OrganizationBrowserControl;
  savedOrigins: readonly string[];
  controlUnreadable: boolean;
  canEdit: boolean;
  saving: boolean;
  onSave: (input: {
    browserControl: OrganizationBrowserControl;
    browserAllowedOrigins: string[];
  }) => Promise<void>;
}>;

const MODE_COPY = {
  allow: {
    label: 'voiceInput.allow',
    description: 'organization.browserControl.allowDescription',
  },
  playwright_only: {
    label: 'organization.browserControl.playwrightLabel',
    description: 'organization.browserControl.playwrightDescription',
  },
  off: {
    label: 'common.off',
    description: 'organization.browserControl.offDescription',
  },
} as const satisfies Record<OrganizationBrowserControl, { label: string; description: string }>;

type Baseline = Readonly<{
  control: OrganizationBrowserControl;
  originsText: string;
  controlUnreadable: boolean;
}>;

/**
 * The native browser access policy editor: three access modes, the allowed
 * origins list, the unreadable-setting repair banner and inline Cancel/Save.
 * Every organization member reads the effective policy; only owners and admins
 * receive the editable form.
 */
export function BrowserControlForm({
  savedControl,
  savedOrigins,
  controlUnreadable,
  canEdit,
  saving,
  onSave,
}: BrowserControlFormProps) {
  const { t } = useTranslation();
  const savedOriginsText = savedOrigins.join('\n');
  const [baseline, setBaseline] = useState<Baseline>(() => ({
    control: savedControl,
    originsText: savedOriginsText,
    controlUnreadable,
  }));
  const [draftControl, setDraftControl] = useState<OrganizationBrowserControl | null>(null);
  const [originsDirty, setOriginsDirty] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<'idle' | 'saved'>('idle');
  const originsRef = useRef(baseline.originsText);
  const originsInputRef = useRef<TextInput>(null);

  const control = draftControl ?? baseline.control;
  const dirty = baseline.controlUnreadable || control !== baseline.control || originsDirty;
  const hasOrigins = baseline.originsText.length > 0;
  // Translators can flatten the example's line break into a space; keep one
  // origin per line so the placeholder agrees with the helper text.
  const originsPlaceholder = t('organization.browserControl.originsPlaceholder')
    .split(/\s+/)
    .filter(Boolean)
    .join('\n');
  const statusMessage =
    validationError ?? (outcome === 'saved' ? t('organizationGuardrails.statusSaved') : null);

  const editDraft = () => {
    setOutcome('idle');
    setValidationError(null);
  };

  const resetDraft = () => {
    setDraftControl(null);
    originsRef.current = baseline.originsText;
    originsInputRef.current?.setNativeProps({ text: baseline.originsText });
    setOriginsDirty(false);
    editDraft();
  };

  const save = async () => {
    const parsed = parseBrowserOriginLines(originsRef.current);
    if (!parsed.ok) {
      setOutcome('idle');
      setValidationError(
        parsed.reason === 'invalid-origin'
          ? t('organization.browserControl.invalidOrigins', {
              entries: parsed.entries.join(', '),
            })
          : t('organization.browserControl.tooManyOrigins', { max: parsed.max })
      );
      return;
    }
    setValidationError(null);
    try {
      await onSave({ browserControl: control, browserAllowedOrigins: parsed.origins });
      const savedText = parsed.origins.join('\n');
      originsRef.current = savedText;
      originsInputRef.current?.setNativeProps({ text: savedText });
      setBaseline({ control, originsText: savedText, controlUnreadable: false });
      setDraftControl(null);
      setOriginsDirty(false);
      setOutcome('saved');
    } catch {
      // The shared mutation hook already announces the localized error toast.
      setOutcome('idle');
    }
  };

  return (
    <View className="gap-6">
      <Text variant="muted" className="text-sm">
        {t('organization.browserControl.description')}
      </Text>

      {baseline.controlUnreadable ? (
        <Card className="gap-1 border border-destructive">
          <Text className="text-sm font-medium text-foreground">
            {t('organization.browserControl.unreadableTitle')}
          </Text>
          <Text variant="caption">{t('organization.browserControl.unreadableBody')}</Text>
        </Card>
      ) : null}

      <View className="gap-1.5">
        <FormFieldLabel label={t('organization.browserControl.accessLabel')} />
        <RowGroup>
          {ORGANIZATION_BROWSER_CONTROL_MODES.map(mode => (
            <ChoiceRow
              key={mode}
              label={t(MODE_COPY[mode].label)}
              description={t(MODE_COPY[mode].description)}
              selected={control === mode}
              disabled={!canEdit || saving}
              onPress={() => {
                editDraft();
                setDraftControl(mode);
              }}
            />
          ))}
        </RowGroup>
      </View>

      <View className="gap-1.5">
        {canEdit || hasOrigins ? (
          <FormField
            ref={originsInputRef}
            label={t('organization.browserControl.originsLabel')}
            multiline
            textAlignVertical="top"
            defaultValue={baseline.originsText}
            placeholder={originsPlaceholder}
            style={codeFieldTextStyle()}
            className="min-h-28 pl-3 pr-3 leading-[1.25rem]"
            disabled={!canEdit || saving}
            onChangeText={value => {
              originsRef.current = value;
              setOriginsDirty(value !== baseline.originsText);
              editDraft();
            }}
          />
        ) : (
          <View className="gap-1.5">
            <FormFieldLabel label={t('organization.browserControl.originsLabel')} />
            <Text variant="muted" className="text-sm">
              {t('organization.browserControl.noOrigins')}
            </Text>
          </View>
        )}
        <Text variant="caption">{t('organization.browserControl.originsHelp')}</Text>
      </View>

      {!canEdit ? (
        <Text variant="muted" className="text-sm">
          {t('organization.browserControl.readOnly')}
        </Text>
      ) : (
        <View className="flex-row items-center gap-2">
          <View className="min-h-5 flex-1 justify-center">
            <AccessibleStatus
              message={statusMessage}
              tone={validationError !== null ? 'error' : 'status'}
              className="text-sm"
            />
          </View>
          <Button
            variant="outline"
            size="sm"
            accessibilityLabel={t('common.cancel')}
            disabled={!dirty || saving}
            onPress={resetDraft}
          >
            <Text>{t('common.cancel')}</Text>
          </Button>
          <Button
            size="sm"
            accessibilityLabel={t('common.save')}
            loading={saving}
            disabled={!dirty || saving}
            onPress={() => void save()}
          >
            <Text>{t('common.save')}</Text>
          </Button>
        </View>
      )}
    </View>
  );
}
