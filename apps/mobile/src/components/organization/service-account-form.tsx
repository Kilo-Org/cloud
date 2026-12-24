/* eslint-disable max-lines -- one form: the wrapper that owns the durable draft, the loading shape it gates a create on, and the body that seeds from it */
import { type Href, useNavigation, useRouter } from 'expo-router';
import { Fragment, type ReactNode, type Ref, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, type ScrollViewInstance, View } from 'react-native';

import { OrgFormActions } from '@/components/organization/org-form-actions';
import {
  isServiceAccountFormDirty,
  isServiceAccountFormDraft,
  limitInputValue,
  type OptionalLimitError,
  parseOptionalLimitUsd,
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
  type ServiceAccountFormDraft,
  type ServiceAccountNameError,
  serviceAccountNameError,
} from '@/components/organization/service-account-form-model';
import { useMetadataLeaveGuard } from '@/components/profiles/use-metadata-leave-guard';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { formatNumber } from '@/lib/format';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { useFormFieldScroll } from '@/lib/hooks/use-form-field-scroll';
import {
  type OrgServiceAccount,
  useOrgServiceAccountMutations,
} from '@/lib/hooks/use-org-service-accounts-queries';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { orgServiceAccountFormDraftKey } from '@/lib/persist/drafts';
import { type FormDraftState, useFormDraft } from '@/lib/persist/use-form-draft';

const SERVICE_ACCOUNTS_LIST_PATH =
  '/(app)/(tabs)/(3_profile)/organization/service-accounts' as const;

type ServiceAccountField = 'name' | 'dailyLimit' | 'monthlyLimit';

type StackNavigation = {
  getState: () => { index: number; routes: { key: string; name: string }[] };
  isFocused: () => boolean;
};

type FormDraft<T> = Extract<FormDraftState<T>, { kind: 'ready' }>;

const EMPTY_FORM: ServiceAccountFormDraft = {
  name: '',
  description: '',
  dailyLimit: '',
  monthlyLimit: '',
};

type ServiceAccountFormProps = Readonly<{
  organizationId: string;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling?: boolean;
  /** The account being edited, or undefined to create one. */
  account: OrgServiceAccount | undefined;
}>;

/**
 * One organization service account, created or edited, on top of the form's
 * durable draft. The store outlives a language-direction bundle reload the way
 * the group and mode forms do.
 */
export function ServiceAccountForm({
  organizationId,
  canManageBilling = false,
  account,
}: ServiceAccountFormProps) {
  const { userId, isLoading: isIdentityLoading } = useCurrentUserId();
  const draft = useFormDraft<ServiceAccountFormDraft>({
    userId,
    isIdentityLoading,
    entityKey: orgServiceAccountFormDraftKey(organizationId, account?.id ?? null),
    validate: isServiceAccountFormDraft,
  });
  if (account === undefined && draft.kind === 'loading') {
    return <ServiceAccountFormSkeleton />;
  }
  return (
    <ServiceAccountFormBody
      organizationId={organizationId}
      canManageBilling={canManageBilling}
      account={account}
      draft={{
        kind: 'ready',
        value: draft.kind === 'ready' ? draft.value : null,
        save: draft.save,
        clear: draft.clear,
      }}
    />
  );
}

function ServiceAccountFormSkeleton() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.serviceAccounts.create')} />
      <View className={SCREEN_BODY_CLASS}>
        <Skeleton className="h-11 rounded-lg" />
        <Skeleton className="h-20 rounded-lg" />
        <Skeleton className="h-11 rounded-lg" />
        <Skeleton className="h-11 rounded-lg" />
      </View>
    </View>
  );
}

type ServiceAccountFormViewProps = Readonly<{
  title: string;
  initial: ServiceAccountFormDraft;
  errors: Readonly<{ name?: string; dailyLimit?: string; monthlyLimit?: string }>;
  saving: boolean;
  removing: boolean;
  busy: boolean;
  dirty: boolean;
  status?: OrgServiceAccount['status'];
  statusBusy: boolean;
  fieldsKey: number;
  scrollRef?: Ref<ScrollViewInstance>;
  fieldLayout: (field: ServiceAccountField) => (event: LayoutChangeEvent) => void;
  onNameChange: (value: string) => void;
  onDescriptionChange: (value: string) => void;
  onDailyLimitChange: (value: string) => void;
  onMonthlyLimitChange: (value: string) => void;
  onSave: () => void;
  onDelete?: () => void;
  onToggleStatus?: () => void;
  dialogs?: ReactNode;
}>;

/**
 * The form's fields and actions, shared by the real form and the design-gate
 * fixture so the fixture's capture states cannot drift from the screen.
 */
export function ServiceAccountFormView({
  title,
  initial,
  errors,
  saving,
  removing,
  busy,
  dirty,
  status,
  statusBusy,
  fieldsKey,
  scrollRef,
  fieldLayout,
  onNameChange,
  onDescriptionChange,
  onDailyLimitChange,
  onMonthlyLimitChange,
  onSave,
  onDelete,
  onToggleStatus,
  dialogs,
}: ServiceAccountFormViewProps) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={title} />
      <TabScreenScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        showsVerticalScrollIndicator={false}
      >
        <Fragment key={fieldsKey}>
          <FormField
            label={t('organization.serviceAccounts.nameLabel')}
            required
            defaultValue={initial.name}
            maxLength={SERVICE_ACCOUNT_NAME_MAX_LENGTH}
            disabled={busy}
            error={errors.name}
            containerOnLayout={fieldLayout('name')}
            onChangeText={onNameChange}
          />
          <FormField
            label={t('organization.serviceAccounts.descriptionLabel')}
            defaultValue={initial.description}
            multiline
            textAlignVertical="top"
            maxLength={SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH}
            className="min-h-20 leading-[1.25rem]"
            disabled={busy}
            onChangeText={onDescriptionChange}
          />
          <FormField
            label={t('organization.serviceAccounts.dailyLimitLabel')}
            defaultValue={initial.dailyLimit}
            placeholder={t('organization.serviceAccounts.limitPlaceholder')}
            keyboardType="decimal-pad"
            autoCorrect={false}
            disabled={busy}
            error={errors.dailyLimit}
            containerOnLayout={fieldLayout('dailyLimit')}
            onChangeText={onDailyLimitChange}
          />
          <FormField
            label={t('organization.serviceAccounts.monthlyLimitLabel')}
            defaultValue={initial.monthlyLimit}
            placeholder={t('organization.serviceAccounts.limitPlaceholder')}
            keyboardType="decimal-pad"
            autoCorrect={false}
            disabled={busy}
            error={errors.monthlyLimit}
            containerOnLayout={fieldLayout('monthlyLimit')}
            onChangeText={onMonthlyLimitChange}
          />
        </Fragment>

        {status === undefined || onToggleStatus === undefined ? null : (
          <Button variant="outline" disabled={busy} loading={statusBusy} onPress={onToggleStatus}>
            <Text>
              {status === 'active'
                ? t('organization.serviceAccounts.suspend')
                : t('organization.serviceAccounts.reactivate')}
            </Text>
          </Button>
        )}

        <OrgFormActions
          saving={saving}
          removing={removing}
          disabled={busy || !dirty}
          deleteLabel={
            onDelete === undefined ? undefined : t('organization.serviceAccounts.deleteAction')
          }
          onSave={onSave}
          onDelete={onDelete}
        />
      </TabScreenScrollView>
      {dialogs}
    </View>
  );
}

type ServiceAccountFormBodyProps = Readonly<{
  organizationId: string;
  canManageBilling: boolean;
  account: OrgServiceAccount | undefined;
  draft: FormDraft<ServiceAccountFormDraft>;
}>;

function ServiceAccountFormBody({
  organizationId,
  canManageBilling,
  account,
  draft,
}: ServiceAccountFormBodyProps) {
  const router = useRouter();
  const navigation = useNavigation<StackNavigation>();
  const stackSafeReplace = useStackSafeReplace();
  const { t, i18n } = useTranslation();
  const mutations = useOrgServiceAccountMutations(organizationId, canManageBilling);
  const initial: ServiceAccountFormDraft | null =
    account === undefined
      ? null
      : {
          name: account.name,
          description: account.description ?? '',
          dailyLimit: limitInputValue(account.dailyLimitUsd),
          monthlyLimit: limitInputValue(account.monthlyLimitUsd),
        };
  const restored = draft.value;
  const seed: ServiceAccountFormDraft = {
    name: restored?.name ?? initial?.name ?? EMPTY_FORM.name,
    description: restored?.description ?? initial?.description ?? EMPTY_FORM.description,
    dailyLimit: restored?.dailyLimit ?? initial?.dailyLimit ?? EMPTY_FORM.dailyLimit,
    monthlyLimit: restored?.monthlyLimit ?? initial?.monthlyLimit ?? EMPTY_FORM.monthlyLimit,
  };
  const nameRef = useRef(seed.name);
  const descriptionRef = useRef(seed.description);
  const dailyLimitRef = useRef(seed.dailyLimit);
  const monthlyLimitRef = useRef(seed.monthlyLimit);
  const [nameError, setNameError] = useState<ServiceAccountNameError>(null);
  const [dailyLimitError, setDailyLimitError] = useState<OptionalLimitError | null>(null);
  const [monthlyLimitError, setMonthlyLimitError] = useState<OptionalLimitError | null>(null);
  const [dirty, setDirty] = useState(false);
  const [applyGeneration, setApplyGeneration] = useState(0);
  const touchedRef = useRef(false);
  const appliedRef = useRef(draft.value !== null);
  const { scrollRef, fieldLayout, scrollToField } = useFormFieldScroll<ServiceAccountField>();
  const saving = mutations.create.isPending || mutations.update.isPending;
  const statusBusy = mutations.setStatus.isPending;
  const removing = mutations.remove.isPending;
  const busy = saving || statusBusy || removing;
  const guard = useMetadataLeaveGuard({ enabled: true, saving: busy, onDiscard: draft.clear });
  const { confirm, dialog } = useConfirmDialog();

  const currentValues = (): ServiceAccountFormDraft => ({
    name: nameRef.current,
    description: descriptionRef.current,
    dailyLimit: dailyLimitRef.current,
    monthlyLimit: monthlyLimitRef.current,
  });

  const syncDirty = () => {
    const next = isServiceAccountFormDirty(currentValues(), initial);
    setDirty(next);
    guard.handleDirtyChange(next);
  };

  const saveDraftValues = () => {
    touchedRef.current = true;
    draft.save(currentValues());
  };

  const editValues = () => {
    syncDirty();
    saveDraftValues();
  };

  useEffect(() => {
    syncDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one mount verdict over the content the body opened with
  }, []);

  useEffect(() => {
    const arrived = draft.value;
    if (arrived === null || touchedRef.current || appliedRef.current) {
      return;
    }
    appliedRef.current = true;
    nameRef.current = arrived.name;
    descriptionRef.current = arrived.description;
    dailyLimitRef.current = arrived.dailyLimit;
    monthlyLimitRef.current = arrived.monthlyLimit;
    setNameError(null);
    setDailyLimitError(null);
    setMonthlyLimitError(null);
    setApplyGeneration(generation => generation + 1);
    syncDirty();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the restored value: the refs are one mutable object and the setters are stable
  }, [draft.value]);

  const leaveToList = () => {
    guard.leaveWithoutAsking(() => {
      if (!navigation.isFocused()) {
        return;
      }
      const state = navigation.getState();
      const listIndex = state.routes
        .slice(0, Math.max(state.index, 0))
        .findLastIndex(route => route.name === 'service-accounts');
      if (listIndex !== -1) {
        router.dismissTo(SERVICE_ACCOUNTS_LIST_PATH as Href);
        return;
      }
      if (state.index <= 0) {
        stackSafeReplace.replace(SERVICE_ACCOUNTS_LIST_PATH as Href);
        return;
      }
      router.back();
    });
  };

  const leaveAfterSave = () => {
    draft.clear();
    leaveToList();
  };

  const save = () => {
    const cleanName = nameRef.current.trim();
    const cleanDescription = descriptionRef.current.trim();
    const nameVerdict = serviceAccountNameError(cleanName);
    const dailyVerdict = parseOptionalLimitUsd(
      dailyLimitRef.current,
      SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD
    );
    const monthlyVerdict = parseOptionalLimitUsd(
      monthlyLimitRef.current,
      SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD
    );
    setNameError(nameVerdict);
    setDailyLimitError(dailyVerdict.ok ? null : dailyVerdict.error);
    setMonthlyLimitError(monthlyVerdict.ok ? null : monthlyVerdict.error);
    if (nameVerdict !== null) {
      scrollToField('name');
      return;
    }
    if (!dailyVerdict.ok) {
      scrollToField('dailyLimit');
      return;
    }
    if (!monthlyVerdict.ok) {
      scrollToField('monthlyLimit');
      return;
    }
    const payload = {
      name: cleanName,
      description: cleanDescription.length === 0 ? null : cleanDescription,
      dailyLimitUsd: dailyVerdict.value,
      monthlyLimitUsd: monthlyVerdict.value,
    };
    if (account === undefined) {
      mutations.create.mutate(payload, { onSuccess: leaveAfterSave });
      return;
    }
    mutations.update.mutate(
      { serviceAccountId: account.id, ...payload },
      { onSuccess: leaveAfterSave }
    );
  };

  const toggleStatus = () => {
    if (account === undefined) {
      return;
    }
    mutations.setStatus.mutate({
      serviceAccountId: account.id,
      status: account.status === 'active' ? 'suspended' : 'active',
    });
  };

  const remove = () => {
    if (account === undefined) {
      return;
    }
    confirm({
      title: t('organization.serviceAccounts.deleteTitle'),
      message: t('organization.serviceAccounts.deleteMessage'),
      confirmLabel: t('organization.serviceAccounts.deleteAction'),
      onConfirm: () => {
        mutations.remove.mutate({ serviceAccountId: account.id }, { onSuccess: leaveAfterSave });
      },
    });
  };

  let nameErrorText: string | undefined = undefined;
  switch (nameError) {
    case 'required': {
      nameErrorText = t('organization.serviceAccounts.nameRequired');
      break;
    }
    case 'controlCharacters': {
      nameErrorText = t('organization.serviceAccounts.nameControlCharacters');
      break;
    }
    case 'tooLong': {
      nameErrorText = t('organization.serviceAccounts.nameTooLong');
      break;
    }
    case null: {
      break;
    }
    default: {
      break;
    }
  }
  let dailyErrorText: string | undefined = undefined;
  if (dailyLimitError === 'invalid') {
    dailyErrorText = t('organization.serviceAccounts.dailyLimitInvalid');
  } else if (dailyLimitError === 'outOfRange') {
    dailyErrorText = t('organization.memberLimit.blankWithoutLimitError', {
      max: formatNumber(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD, i18n.language),
    });
  }
  let monthlyErrorText: string | undefined = undefined;
  if (monthlyLimitError === 'invalid') {
    monthlyErrorText = t('organization.serviceAccounts.monthlyLimitInvalid');
  } else if (monthlyLimitError === 'outOfRange') {
    monthlyErrorText = t('organization.serviceAccounts.monthlyLimitRange', {
      max: formatNumber(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD, i18n.language),
    });
  }

  return (
    <ServiceAccountFormView
      title={
        account === undefined
          ? t('organization.serviceAccounts.create')
          : t('organization.serviceAccounts.edit')
      }
      initial={seed}
      errors={{
        name: nameErrorText,
        dailyLimit: dailyErrorText,
        monthlyLimit: monthlyErrorText,
      }}
      saving={saving}
      removing={removing}
      busy={busy}
      dirty={dirty}
      status={account?.status}
      statusBusy={statusBusy}
      fieldsKey={applyGeneration}
      scrollRef={scrollRef}
      fieldLayout={fieldLayout}
      onNameChange={value => {
        nameRef.current = value;
        editValues();
        if (nameError !== null && serviceAccountNameError(value) === null) {
          setNameError(null);
        }
      }}
      onDescriptionChange={value => {
        descriptionRef.current = value;
        editValues();
      }}
      onDailyLimitChange={value => {
        dailyLimitRef.current = value;
        editValues();
        if (
          dailyLimitError !== null &&
          parseOptionalLimitUsd(value, SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD).ok
        ) {
          setDailyLimitError(null);
        }
      }}
      onMonthlyLimitChange={value => {
        monthlyLimitRef.current = value;
        editValues();
        if (
          monthlyLimitError !== null &&
          parseOptionalLimitUsd(value, SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD).ok
        ) {
          setMonthlyLimitError(null);
        }
      }}
      onSave={save}
      onDelete={account === undefined ? undefined : remove}
      onToggleStatus={account === undefined ? undefined : toggleStatus}
      dialogs={
        <>
          {dialog}
          {guard.dialog}
        </>
      }
    />
  );
}
