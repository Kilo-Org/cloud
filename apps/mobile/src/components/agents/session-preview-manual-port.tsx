import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { SectionHeader } from '@/components/ui/section-header';

import {
  manualPreviewPortErrorMessage,
  parseManualPreviewPort,
} from './session-preview-services-state';

type SessionPreviewManualPortSectionProps = {
  /** Disabled while discovery settled unavailable or another port is opening. */
  disabled: boolean;
  /** The manual submit itself owns the in-flight open. */
  opening: boolean;
  onOpenPort: (port: number, label: string) => void;
  /** Initial content for the development-only fixture states. */
  initialPort?: string;
  initialError?: string | null;
};

/**
 * The manual fallback under the discovered services: one port field and its
 * submit. The field is uncontrolled, matching the app's text input contract,
 * and validates against the same inclusive range the worker's preview host
 * enforces before any mutation runs.
 */
export function SessionPreviewManualPortSection({
  disabled,
  opening,
  onOpenPort,
  initialPort,
  initialError,
}: Readonly<SessionPreviewManualPortSectionProps>) {
  const { t } = useTranslation();
  const portRef = useRef(initialPort ?? '');
  const [error, setError] = useState<string | null>(initialError ?? null);
  const inactive = disabled || opening;

  const submit = () => {
    if (inactive) {
      return;
    }
    const port = parseManualPreviewPort(portRef.current);
    if (port === null) {
      setError(manualPreviewPortErrorMessage());
      return;
    }
    setError(null);
    onOpenPort(port, t('cloudAgent.preview.portLabel', { port }));
  };

  return (
    <View className="gap-3">
      <SectionHeader label={t('cloudAgent.preview.manualEntry')} />
      <FormField
        label={t('cloudAgent.preview.portFieldLabel')}
        placeholder={t('cloudAgent.preview.portPlaceholder')}
        keyboardType="number-pad"
        autoComplete="off"
        disabled={inactive}
        error={error ?? undefined}
        defaultValue={initialPort}
        onChangeText={value => {
          portRef.current = value;
          if (error !== null) {
            setError(null);
          }
        }}
        testID="session-preview-manual-port-input"
      />
      <Button
        accessibilityLabel={t('cloudAgent.preview.openPort')}
        disabled={inactive}
        loading={opening}
        onPress={submit}
        testID="session-preview-manual-port-submit"
      >
        {t('cloudAgent.preview.openPort')}
      </Button>
    </View>
  );
}
