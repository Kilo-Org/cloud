import { useTranslation } from 'react-i18next';

import { FormField } from '@/components/ui/form-field';
import { contentTextDirection } from '@/lib/rtl-text';

/** The three optional prose fields a mode carries. */
type ModeOptionalField = 'description' | 'whenToUse' | 'customInstructions';

type ModeOptionalFieldsProps = Readonly<{
  description: string;
  whenToUse: string;
  customInstructions: string;
  disabled: boolean;
  onChange: (field: ModeOptionalField, value: string) => void;
}>;

/**
 * The mode's optional prose: what it does, when a person should reach for it, and
 * the instructions it adds to its role definition. All three are free text the
 * server stores as written, so the fields stay uncontrolled and report every
 * change.
 */
export function ModeOptionalFields({
  description,
  whenToUse,
  customInstructions,
  disabled,
  onChange,
}: ModeOptionalFieldsProps) {
  const { t } = useTranslation();
  return (
    <>
      <FormField
        label={t('organization.modes.descriptionLabel')}
        defaultValue={description}
        style={contentTextDirection(description)}
        disabled={disabled}
        onChangeText={value => {
          onChange('description', value);
        }}
      />
      <FormField
        label={t('organization.modes.whenToUseLabel')}
        defaultValue={whenToUse}
        style={contentTextDirection(whenToUse)}
        multiline
        textAlignVertical="top"
        className="min-h-20 leading-[1.25rem]"
        disabled={disabled}
        onChangeText={value => {
          onChange('whenToUse', value);
        }}
      />
      <FormField
        label={t('codeReviewer.instructions.title')}
        defaultValue={customInstructions}
        style={contentTextDirection(customInstructions)}
        multiline
        textAlignVertical="top"
        className="min-h-32 leading-[1.25rem]"
        disabled={disabled}
        onChangeText={value => {
          onChange('customInstructions', value);
        }}
      />
    </>
  );
}
