import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { FormFieldLabel } from '@/components/ui/form-field-label';
import { Text } from '@/components/ui/text';
import { FIELD_TRIGGER_BODY_CLASS, FIELD_TRIGGER_FRAME_CLASS } from '@/lib/a11y/tap-target';
import { NESTED_SECTION_GAP_CLASS } from '@/lib/layout';
import { cn } from '@/lib/utils';

/**
 * The locked branch field shown while a stacked target is active. A
 * placeholder reserves the row height while the preflight has no branch.
 */
export function LockedBranchField({
  branch,
  placeholder,
}: Readonly<{ branch: string | null; placeholder: string | null }>) {
  const { t } = useTranslation();
  let content = null;
  if (branch !== null) {
    content = (
      <Text className="min-w-0 flex-1 text-base text-foreground" numberOfLines={1}>
        {branch}
      </Text>
    );
  } else if (placeholder !== null) {
    content = (
      <Text className="min-w-0 flex-1 text-base text-muted-foreground" numberOfLines={1}>
        {placeholder}
      </Text>
    );
  }
  return (
    <View className={cn(NESTED_SECTION_GAP_CLASS, 'gap-2')}>
      <FormFieldLabel label={t('common.branch')} />
      <View className={FIELD_TRIGGER_FRAME_CLASS}>
        <View className={FIELD_TRIGGER_BODY_CLASS}>{content}</View>
      </View>
    </View>
  );
}
