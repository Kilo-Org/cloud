import { hasInviteSeatCapacity, inviteConsumesSeat } from '@kilocode/app-shared/organizations';
import { useFocusEffect } from 'expo-router';
import { Check } from '@/components/ui/icons';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BackHandler, Pressable, Share, View } from 'react-native';

import { roleLabel } from '@/components/organization/member-row';
import { getInviteSuccessMessage } from '@/components/organization/invited-member-row-state';
import {
  inviteEmailError,
  inviteEmailErrorMessages,
  inviteErrorCopy,
} from '@/components/organization/invite-member-validators';
import {
  invitableRoles,
  submittedInviteRole,
} from '@/components/organization/organization-role-options';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { PermissionDenied } from '@/components/organization/permission-denied';
import { RefusalStatus } from '@/components/refusal-status';
import { SheetHeader } from '@/components/sheet-header';
import { SheetScrollView } from '@/components/tab-screen';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { RadioGroup, radioItemA11y } from '@/components/ui/radio-group';
import { RowGroup } from '@/components/ui/row-group';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useSheetDismissGuard } from '@/components/ui/use-sheet-dismiss-guard';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { ROW_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { captureEvent, ORGANIZATION_MEMBER_INVITED_EVENT } from '@/lib/analytics/posthog';
import { isolateLtrBidiText } from '@/lib/bidi';
import { formatNumber } from '@/lib/format';
import { useOrganizationMutations } from '@/lib/hooks/use-organization-mutations';
import { isMoneyRole, type OrgRole, useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { selectionCheckColor } from '@/lib/selection-check-color';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { useTrialRefusalAction } from '@/lib/trial-refusal';
import { cn } from '@/lib/utils';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';

// The design gate's collector builds each node's `owners` list from the
// rendered component's ancestor chain, so a component that carries this name
// and owns the sheet content marks it as hosted inside a native presented
// surface: the gate measures those frames from the surface's own origin, and
// the window's inset rule does not apply to them. It renders the children
// unchanged, so the native child order stays header-then-scroll.
const PresentedContent = ({ children }: { children?: ReactNode }) => children;

export function InviteMemberSheet() {
  const popOnce = usePopOnce();
  // The sheet header takes its top clearance from the one shared rule.
  const modalTopInset = useFormSheetHeaderTopInset();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, role: myRole, org, isResolving } = useOrgBoundary();
  const mutations = useOrganizationMutations(organizationId ?? '');
  const emailRef = useRef('');
  const [canSubmit, setCanSubmit] = useState(false);
  const isBillingManager = myRole === 'billing_manager';
  const [role, setRole] = useState<OrgRole>('member');
  // What the caller may assign now; a role that left the list is not submitted.
  const roles = invitableRoles(myRole);
  const selectedRole = submittedInviteRole(myRole, role);
  const openedOnceRef = useRef(false);
  const [formEpoch, setFormEpoch] = useState(0);
  /** The invite link, shown once: the member list stops carrying it after Phase 2. */
  const [createdInviteUrl, setCreatedInviteUrl] = useState<string | null>(null);
  const resetInvite = mutations.invite.reset;
  // A rejected invite is rendered in localized copy, never as the server wrote
  // it: a schema rejection is a JSON issue array (internal code, raw pattern,
  // English message), not a sentence. Correcting the address drops the
  // rejection, so the field never sits under a stale one. The copy and the step
  // are chosen for this reader's role: only the plan refusal offers a step, and
  // only to a role the server would let take it.
  const inviteFailure = mutations.invite.isError ? mutations.invite.error : null;
  const inviteError =
    inviteFailure == null ? null : inviteErrorCopy(inviteFailure, isMoneyRole(myRole));
  const trialRefusalAction = useTrialRefusalAction(
    isTrialExpiredRefusal(inviteFailure),
    organizationId
  );
  const clearInviteError = () => {
    if (mutations.invite.isError) {
      resetInvite();
    }
  };
  // A reset would drop an in-flight invite's callbacks (its success toast and
  // the members invalidation), so a reopen keeps observing one that is still
  // running. Its outcome belongs to the previous open, so the error is only
  // rendered for a submit made in the form that is open now.
  const invitePendingRef = useRef(false);
  invitePendingRef.current = mutations.invite.isPending;
  const submittedThisOpenRef = useRef(false);
  const visibleInviteError = submittedThisOpenRef.current ? inviteError : null;

  // The route can stay mounted while its sheet is dismissed and presented
  // again, so mount-time state is not a clean slate. Every later focus starts
  // the form over: no text, no derived canSubmit, default role, a field
  // instance without blur-validation, and no mutation error from the last
  // open. The first focus of a fresh mount is already clean, so it is skipped
  // rather than remounting the auto-focused field.
  useFocusEffect(
    useCallback(() => {
      if (!openedOnceRef.current) {
        openedOnceRef.current = true;
        return;
      }
      emailRef.current = '';
      setCanSubmit(false);
      setRole('member');
      setFormEpoch(epoch => epoch + 1);
      setCreatedInviteUrl(null);
      submittedThisOpenRef.current = false;
      if (!invitePendingRef.current) {
        resetInvite();
      }
    }, [resetInvite])
  );

  const { requestClose, dialog } = useSheetDismissGuard({
    isDirty: () => emailRef.current.trim().length > 0 || selectedRole !== 'member',
    // One pop per dismissal: a discard can race the invite's own success, and
    // the second `router.back()` would take the members screen with it.
    onDiscard: popOnce,
  });
  // The screen is a native formSheet whose swipe is off, so Android Back is the
  // one dismissal the platform still offers; it asks the same question. Scoped
  // to focus, so a screen pushed above keeps its own Back.
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useFocusEffect(
    useCallback(() => {
      const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
        // A submitted invite owns the sheet until it answers: the header's
        // controls are disabled for the same window, and dismissing here would
        // leave a created invite with no confirmation and no way to correct it.
        if (invitePendingRef.current) {
          return true;
        }
        requestCloseRef.current();
        return true;
      });
      return () => {
        subscription.remove();
      };
    }, [])
  );

  if (createdInviteUrl !== null) {
    return (
      <PresentedContent>
        <SheetHeader
          title={t('organization.inviteMember.title')}
          variant="close"
          onDone={popOnce}
          topInset={modalTopInset}
        />
        <SheetScrollView className="flex-1 bg-card" contentContainerClassName={SCREEN_BODY_CLASS}>
          <View className="gap-3">
            <Text className="text-sm text-foreground">{getInviteSuccessMessage()}</Text>
            <Text className="text-sm text-foreground" selectable>
              {createdInviteUrl}
            </Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                void Share.share({ message: createdInviteUrl });
              }}
              className={cn(
                ROW_TARGET_CLASS,
                'items-center justify-center rounded-lg border border-border px-4 py-3 active:opacity-70'
              )}
            >
              <Text className="text-sm font-medium text-foreground">
                {t('organization.members.shareInviteLink')}
              </Text>
            </Pressable>
          </View>
        </SheetScrollView>
        {dialog}
      </PresentedContent>
    );
  }

  if (isResolving) {
    return (
      <SheetScrollView className="flex-1 bg-card" contentContainerClassName={SCREEN_BODY_CLASS}>
        <Skeleton className="h-11 rounded-lg" />
        <Skeleton className="h-11 rounded-lg" />
      </SheetScrollView>
    );
  }
  if (organizationId == null || org == null) {
    return <OrganizationBoundary />;
  }
  if (!isMoneyRole(myRole)) {
    // The denial is the sheet's whole surface: the header stays, so the sheet
    // keeps its title and its one way out, and the state carries no second Back.
    return (
      <View className="flex-1 bg-background">
        <SheetHeader
          title={t('organization.inviteMember.title')}
          variant="close"
          onDone={requestClose}
          topInset={modalTopInset}
        />
        <PermissionDenied
          description={t('organization.inviteMember.permissionDenied')}
          showBack={false}
        />
      </View>
    );
  }

  // Seat capacity is the rule the web dialog shows and the invite procedure
  // enforces. A billing manager takes no seat, so a full organization still
  // accepts one; every other role is blocked here and, if the usage changed
  // under this form, by the server.
  const seatCapacityAvailable = hasInviteSeatCapacity({
    plan: org.plan,
    requireSeats: org.requireSeats,
    usedSeats: org.seatCount.used,
    totalSeats: org.seatCount.total,
  });
  const seatBlocked = !seatCapacityAvailable && inviteConsumesSeat(selectedRole);
  const seatNumbers = {
    used: isolateLtrBidiText(formatNumber(org.seatCount.used, i18n.language)),
    total: isolateLtrBidiText(formatNumber(org.seatCount.total, i18n.language)),
  };
  let seatWarning: string | null = null;
  if (seatBlocked) {
    seatWarning = roles.includes('billing_manager')
      ? t('organization.inviteMember.seatsFullCanInviteBilling', seatNumbers)
      : t('organization.inviteMember.seatsFull', seatNumbers);
  }
  const canSubmitInvite = canSubmit && !seatBlocked;

  const onSubmit = () => {
    if (!canSubmitInvite) {
      return;
    }
    const email = emailRef.current.trim().toLowerCase();
    submittedThisOpenRef.current = true;
    mutations.invite.mutate(
      { email, role: selectedRole },
      {
        onSuccess: result => {
          captureEvent(ORGANIZATION_MEMBER_INVITED_EVENT, { role: selectedRole });
          announcingToast.success(getInviteSuccessMessage());
          // A real result carries the one-time link; keep the sheet up so the
          // inviter can copy or share it before the member list loses it.
          if (result?.acceptInviteUrl) {
            emailRef.current = '';
            setCanSubmit(false);
            setCreatedInviteUrl(result.acceptInviteUrl);
            return;
          }
          // The user can leave first (a Back the write outlived, the discard
          // guard), so the success dismisses this route at most once.
          popOnce();
        },
      }
    );
  };

  return (
    <PresentedContent>
      <SheetHeader
        title={t('organization.inviteMember.title')}
        onDone={onSubmit}
        doneLabel={t('organization.inviteMember.sendInvite')}
        onCancel={requestClose}
        disabled={mutations.invite.isPending}
        doneDisabled={!canSubmitInvite || mutations.invite.isPending}
        // A formSheet that is its stack's root presents at the window top, so
        // its header clears the status bar itself; a sheet pushed over another
        // screen settles an inset lower and reserves nothing. The native
        // full-detent Android layout is a stack root, and the base-route runs
        // measure exactly that case (shared rule at `useFormSheetHeaderTopInset`).
        topInset={modalTopInset}
        surfaceClassName="bg-card border-t border-border"
      />
      <SheetScrollView
        className="flex-1 bg-card"
        contentContainerClassName={SCREEN_BODY_CLASS}
        // The design gate's proof readiness marker for this route.
        testID="organization-invite-sheet"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        {/* Email and Role are fields of one form, so they keep the related-item
            gap a section's blocks keep, not the body's section gap: with the
            Email field's reserved error line, the section gap left about 50 dp
            between the field and the Role label. */}
        <View className="gap-3">
          <FormField
            key={formEpoch}
            label={t('common.email')}
            required
            validateWhileTyping
            placeholder={t('organization.inviteMember.emailPlaceholder')}
            keyboardType="email-address"
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="email"
            textContentType="emailAddress"
            autoFocus
            validate={inviteEmailError}
            alwaysReserve
            reserveErrorMessages={inviteEmailErrorMessages()}
            error={visibleInviteError?.field === 'email' ? visibleInviteError.message : undefined}
            onChangeText={value => {
              emailRef.current = value;
              setCanSubmit(inviteEmailError(value) == null);
              clearInviteError();
            }}
          />

          {/* The rejected invite sits under the field it names, above the
              software keyboard. The mutation has no toast (inline error
              pattern P2), so the status line is the single announcement owner
              here: one announcement per platform, visuals preserved (tone
              error). A plan refusal this reader can end carries the billing
              step under the copy. */}
          <RefusalStatus
            message={visibleInviteError?.field === 'form' ? visibleInviteError.message : null}
            action={trialRefusalAction}
            className="text-sm"
          />

          {/* A full organization states why Send is unavailable before the role
              group, and names the one role that still works when the caller may
              assign it. */}
          {seatWarning ? (
            <View
              accessible
              accessibilityRole="alert"
              className="rounded-lg border border-warn-tile-border bg-warn-tile-bg p-3"
            >
              <Text className="text-sm text-warn">{seatWarning}</Text>
            </View>
          ) : null}

          {isBillingManager ? (
            <Text variant="muted">{t('organization.inviteMember.roleMember')}</Text>
          ) : (
            <View className="gap-2">
              {/* The same label the Email field above draws. The two are labels
                  of one form, so the role group does not wear the list-section
                  eyebrow the rest of the app uses for section headings. */}
              <FormFieldLabel label={t('common.role')} />
              <RadioGroup label={t('common.role')}>
                <RowGroup>
                  {roles.map(value => {
                    const selected = selectedRole === value;
                    return (
                      <Pressable
                        key={value}
                        className={cn(
                          ROW_TARGET_CLASS,
                          'flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70'
                        )}
                        onPress={() => {
                          setRole(value);
                        }}
                        {...radioItemA11y({ label: roleLabel(value), checked: selected })}
                      >
                        <Text className="flex-1 text-sm font-medium text-foreground">
                          {roleLabel(value)}
                        </Text>
                        {selected && <Check size={16} color={selectionCheckColor(colors)} />}
                      </Pressable>
                    );
                  })}
                </RowGroup>
              </RadioGroup>
            </View>
          )}
        </View>
      </SheetScrollView>
      {dialog}
    </PresentedContent>
  );
}
