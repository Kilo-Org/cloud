import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  canClearCompanyDomain,
  canSaveCompanyDomainDraft,
  type CompanyDomainDraftState,
  validateCompanyDomainDraft,
} from '@/components/organization/company-domain-model';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Sheet } from '@/components/ui/sheet';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

type CompanyDomainSheetProps = Readonly<{
  visible: boolean;
  storedDomain: string | null;
  planEnded: boolean;
  pending: boolean;
  errorMessage: string | null;
  /** Fixed first draft for development fixture states; production opens the stored value. */
  initialDraft?: string;
  onDraftChange?: () => void;
  onSubmit: (companyDomain: string | null) => void;
  onClose: () => void;
}>;

/**
 * The company-domain editor sheet. Fields stay uncontrolled per the iOS input
 * contract: the text lives in a ref, state carries only validation and save
 * gating, and the ref is read again on submit.
 */
export function CompanyDomainSheet({
  visible,
  storedDomain,
  planEnded,
  pending,
  errorMessage,
  initialDraft,
  onDraftChange,
  onSubmit,
  onClose,
}: CompanyDomainSheetProps) {
  const { t } = useTranslation();
  const [openingValue] = useState(() => initialDraft ?? storedDomain ?? '');
  const draftRef = useRef(openingValue);
  const [draftState, setDraftState] = useState<CompanyDomainDraftState>(() =>
    validateCompanyDomainDraft(openingValue, storedDomain)
  );
  const invalidMessage = t('organization.companyDomain.invalidDomain');
  const validationError = draftState.kind === 'invalid' ? invalidMessage : undefined;
  const fieldError = validationError ?? errorMessage ?? undefined;
  const canSave = canSaveCompanyDomainDraft(draftState, { planEnded, pending });
  const canClear = canClearCompanyDomain(storedDomain, { planEnded, pending });
  const { requestClose, requestDismiss, dialog } = useSheetDismissGuard({
    isDirty: () => validateCompanyDomainDraft(draftRef.current, storedDomain).kind !== 'unchanged',
    onDiscard: onClose,
  });

  const updateDraft = (value: string) => {
    draftRef.current = value;
    setDraftState(validateCompanyDomainDraft(value, storedDomain));
    onDraftChange?.();
  };

  const save = () => {
    const next = validateCompanyDomainDraft(draftRef.current, storedDomain);
    setDraftState(next);
    if (!canSaveCompanyDomainDraft(next, { planEnded, pending })) {
      return;
    }
    if (next.kind === 'changed') {
      onSubmit(next.value);
    }
  };

  const clear = () => {
    if (!canClearCompanyDomain(storedDomain, { planEnded, pending })) {
      return;
    }
    onSubmit(null);
  };

  return (
    <Sheet
      visible={visible}
      onClose={onClose}
      dismissGestures={false}
      onRequestDismiss={requestDismiss}
    >
      <SheetHeader
        title={t('organization.companyDomain.label')}
        onDone={save}
        onCancel={requestClose}
        doneLabel={t('common.save')}
        doneDisabled={!canSave}
        doneBusy={pending}
        topInset="never"
        underHandle
        surfaceClassName="bg-card"
      />
      <SheetScrollView
        className="bg-card"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <FormField
          label={t('organization.companyDomain.label')}
          placeholder={t('organization.companyDomain.placeholder')}
          defaultValue={openingValue}
          disabled={planEnded || pending}
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={save}
          onChangeText={updateDraft}
          error={fieldError}
          alwaysReserve
          reserveErrorMessages={[invalidMessage, errorMessage ?? t('common.somethingWentWrong')]}
        />
        <View>
          <Button variant="outline-destructive" disabled={!canClear} onPress={clear}>
            <Text>{t('organization.companyDomain.clear')}</Text>
          </Button>
        </View>
      </SheetScrollView>
      {dialog}
    </Sheet>
  );
}
