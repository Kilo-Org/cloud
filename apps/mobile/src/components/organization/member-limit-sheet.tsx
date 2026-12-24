import {
  canManageOrganization,
  memberSpendLimitsEnabled,
} from '@kilocode/app-shared/organizations';
import * as Haptics from 'expo-haptics';
import { notificationHaptic } from '@/lib/haptics';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { CenteredState } from '@/components/centered-state';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import {
  limitError,
  type MemberLimitPeriod,
  parseLimit,
  saveErrorCopy,
} from '@/components/organization/member-limit-validators';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { QueryError } from '@/components/query-error';
import { RefusalStatus } from '@/components/refusal-status';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useOrganizationMutations } from '@/lib/hooks/use-organization-mutations';
import {
  type ActiveOrgMember,
  isActiveOrgMember,
  isMoneyRole,
  type OrgMember,
  useOrgBoundary,
  useOrgWithMembers,
} from '@/lib/hooks/use-organization-queries';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { useTrialRefusalAction } from '@/lib/trial-refusal';
import { firstNonEmpty } from '@/lib/utils';

type MemberLimitFormProps = Readonly<{
  memberId: string;
  organizationId: string;
  member: ActiveOrgMember;
  period: MemberLimitPeriod;
  includeByok: boolean;
  /** Whether this reader may change the plan, which picks the refusal copy. */
  canManageBilling: boolean;
}>;

const titleKeys = {
  daily: 'organization.memberLimit.title',
  monthly: 'organization.memberLimit.monthlyTitle',
} as const;

function MemberLimitForm({
  memberId,
  organizationId,
  member,
  period,
  includeByok,
  canManageBilling,
}: MemberLimitFormProps) {
  const { t } = useTranslation();
  const closeSheet = usePopOnce();
  const headerTopInset = useFormSheetHeaderTopInset();
  const mutations = useOrganizationMutations(organizationId, {
    silenceMemberToast: true,
  });
  const isMonthly = period === 'monthly';
  const [initialLimit] = useState(() =>
    isMonthly ? member.monthlyUsageLimitUsd : member.dailyUsageLimitUsd
  );
  const hasCurrentLimit = initialLimit != null;

  const initialValue =
    initialLimit == null
      ? ''
      : formatNumber(initialLimit, i18n.language, { useGrouping: false, maximumFractionDigits: 6 });
  const limitRef = useRef(initialValue);
  // Live validation, not FormField's blur-only `validate`: Save is already
  // disabled while the value is invalid, so the reason has to be on screen then,
  // not after the person gives up and taps elsewhere. The message waits for the
  // first edit or blur for a new limit. Show it immediately for a saved legacy
  // amount that has sub-cent precision, so the disabled Save is explained.
  const [fieldError, setFieldError] = useState<string | null>(() =>
    limitError(initialValue, hasCurrentLimit, period)
  );
  const [fieldTouched, setFieldTouched] = useState(false);
  const canSave = fieldError === null;
  // A rejected save is rendered in localized copy, never as the server wrote
  // it. The copy and the step are chosen for this reader's role: only the plan
  // refusal offers a step, and only to a role the server would let take it.
  const saveFailure = mutations.updateMember.isError ? mutations.updateMember.error : null;
  const saveError =
    saveFailure == null ? null : saveErrorCopy(saveFailure, canManageBilling, period);
  const trialRefusalAction = useTrialRefusalAction(
    isTrialExpiredRefusal(saveFailure),
    organizationId
  );
  const resetUpdateMember = mutations.updateMember.reset;
  const clearSaveError = () => {
    if (mutations.updateMember.isError) {
      resetUpdateMember();
    }
  };

  const visibleFieldError = fieldTouched || hasCurrentLimit ? fieldError : null;
  const limitFieldError = saveError?.field === 'limit' ? saveError.message : visibleFieldError;

  const onSaved = () => {
    notificationHaptic(Haptics.NotificationFeedbackType.Success);
    // The user may have closed the sheet while the write was in flight;
    // popping again would take the screen underneath with it.
    closeSheet();
  };

  const updateLimit = (limit: number | null) => {
    const update = isMonthly ? { monthlyUsageLimitUsd: limit } : { dailyUsageLimitUsd: limit };
    mutations.updateMember.mutate({ memberId, ...update }, { onSuccess: onSaved });
  };

  const onSave = () => {
    const parsed = parseLimit(limitRef.current);
    if (canSave && parsed !== null) {
      updateLimit(parsed);
    }
  };

  return (
    <>
      <SheetHeader
        title={t(titleKeys[period])}
        eyebrow={firstNonEmpty(member.name, member.email)}
        onDone={onSave}
        onCancel={closeSheet}
        doneLabel={t('common.save')}
        doneDisabled={!canSave}
        doneBusy={mutations.updateMember.isPending}
        topInset={headerTopInset}
      />
      <SheetScrollView
        className="flex-1 bg-background"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <FormField
          label={
            isMonthly
              ? t('organization.memberLimit.monthlyLimitLabel')
              : t('organization.memberLimit.limitLabel')
          }
          required
          placeholder={t('organization.memberLimit.noLimitPlaceholder')}
          keyboardType="decimal-pad"
          defaultValue={initialValue || undefined}
          error={limitFieldError ?? undefined}
          onChangeText={value => {
            limitRef.current = value;
            setFieldError(limitError(value, hasCurrentLimit, period));
            setFieldTouched(true);
            clearSaveError();
          }}
          onBlur={() => {
            setFieldTouched(true);
          }}
        />

        {/* updateMember's toast is silenced for this caller, so the status line
            is the single announcement owner: one announcement per platform,
            visuals preserved (tone error). A plan refusal this reader can end
            carries the billing step under the copy. */}
        <RefusalStatus
          message={saveError?.field === 'form' ? saveError.message : null}
          action={trialRefusalAction}
          className="text-sm"
        />

        {hasCurrentLimit && (
          // Removing the limit keeps the destructive ink and paints no fill of
          // its own: the header's Save stays the only filled control.
          <Button
            variant="outline-destructive"
            disabled={mutations.updateMember.isPending}
            onPress={() => {
              updateLimit(null);
            }}
          >
            {t('organization.memberLimit.removeLimit')}
          </Button>
        )}
        <View className="gap-2">
          <Text variant="muted">{t('organization.memberLimit.guardrailDescription')}</Text>
          {includeByok && (
            <Text variant="muted">{t('organization.memberLimit.trackedByokDescription')}</Text>
          )}
        </View>
      </SheetScrollView>
    </>
  );
}

export function MemberLimitSheet({
  memberId,
  period = 'daily',
}: Readonly<{ memberId: string; period?: MemberLimitPeriod }>) {
  const { t } = useTranslation();
  const title = t(titleKeys[period]);
  const headerTopInset = useFormSheetHeaderTopInset();
  const closeSheet = usePopOnce();
  const { organizationId, role, org, isResolving } = useOrgBoundary();
  const orgWithMembers = useOrgWithMembers(organizationId);
  const members: OrgMember[] = orgWithMembers.data?.members ?? [];
  const member = members.find(
    (m): m is ActiveOrgMember => isActiveOrgMember(m) && m.id === memberId
  );

  // isPending (no data AND no error) rather than isLoading: an offline paused
  // fetch has isLoading false but no data — it must show the skeleton instead
  // of a settled state until the read answers (reconnect) or the person
  // retries, while a real error still reaches QueryError. The organizationId
  // guard keeps a disabled query (null org, pending forever) falling through
  // to OrganizationBoundary below.
  if (isResolving || (organizationId != null && orgWithMembers.isPending)) {
    return (
      <>
        <SheetHeader title={title} variant="close" onDone={closeSheet} topInset={headerTopInset} />
        <SheetScrollView
          className="flex-1 bg-background"
          contentContainerClassName={SCREEN_BODY_CLASS}
        >
          <Skeleton className="h-11 rounded-lg" />
        </SheetScrollView>
      </>
    );
  }

  if (organizationId == null || org == null) {
    return <OrganizationBoundary />;
  }

  // The same roles that manage organization members (owner and admin): the
  // server's `organizationMembers.update` limit-only branch is an
  // `organizationAdminMutationProcedure`, and the web members card gates its
  // limit editor on `canManageMembers`.
  if (!canManageOrganization(role)) {
    return (
      <View className="flex-1 bg-background">
        <SheetHeader title={title} variant="close" onDone={closeSheet} topInset={headerTopInset} />
        <PermissionDenied
          description={t('organization.memberLimit.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  const requireSeats = orgWithMembers.data?.require_seats;
  const usageLimitsEnabled = memberSpendLimitsEnabled(
    requireSeats ?? true,
    orgWithMembers.data?.settings.enable_usage_limits
  );
  const periodAvailable = usageLimitsEnabled && (period === 'daily' || requireSeats === true);
  const loadFailed = orgWithMembers.isError && !orgWithMembers.data;
  if (loadFailed || !member || !periodAvailable || member.role === 'billing_manager') {
    return (
      <>
        {/* Nothing to commit without the member, so the header only closes; a
            failed read still names its retry below. */}
        <SheetHeader title={title} variant="close" onDone={closeSheet} topInset={headerTopInset} />
        {loadFailed ? (
          <QueryError
            className="bg-background"
            onRetry={() => void orgWithMembers.refetch()}
            isRetrying={orgWithMembers.isFetching}
          />
        ) : (
          <CenteredState className="bg-background" contentContainerClassName="px-4">
            <Text variant="muted" className="text-center">
              {member
                ? t('organization.memberLimit.unavailable')
                : t('organization.memberLimit.memberNotFound')}
            </Text>
          </CenteredState>
        )}
      </>
    );
  }

  return (
    <MemberLimitForm
      key={`${organizationId}:${memberId}:${period}`}
      memberId={memberId}
      organizationId={organizationId}
      member={member}
      period={period}
      includeByok={
        requireSeats === true && orgWithMembers.data?.settings.include_byok_in_usage_limits === true
      }
      canManageBilling={isMoneyRole(role)}
    />
  );
}
