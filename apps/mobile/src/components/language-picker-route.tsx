import { useCallback } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';

import { LanguagePickerSheet } from '@/components/language-picker-sheet';
import { type LanguageReturnTarget } from '@/i18n/return-target';
import { clearLanguagePickerBridge, getLanguagePickerBridge } from '@/lib/picker-bridge';

export function LanguagePickerRoute({
  returnTarget,
}: Readonly<{ returnTarget: LanguageReturnTarget }>) {
  const router = useRouter();
  const bridge = getLanguagePickerBridge();

  useFocusEffect(
    useCallback(
      () => () => {
        clearLanguagePickerBridge();
      },
      []
    )
  );

  return (
    <LanguagePickerSheet
      returnTarget={returnTarget}
      beforeReload={bridge?.beforeReload}
      onApplied={bridge?.onApplied}
      onClose={() => {
        router.back();
      }}
    />
  );
}
