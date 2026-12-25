/* eslint-disable max-lines -- the invitation view and its fenced acceptance lifecycle share one discriminated union */
import { type Href } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { type TFunction } from 'i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { ActivityIndicator } from '@/components/ui/activity-indicator';
import { Card } from '@/components/ui/card';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import {
  AlertCircle,
  CircleCheck,
  CircleX,
  LogOut,
  Mail,
  RotateCcw,
  ShieldCheck,
  UserPlus,
} from '@/components/ui/icons';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { setPendingDeepLink } from '@/lib/deep-link-launch';
import { notificationHaptic } from '@/lib/haptics';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { useOrganization } from '@/lib/organization-context';
import { acceptInviteHrefForToken } from '@/lib/organization/accept-invite-link';
import {
  type AcceptInviteOutcome,
  acceptOrganizationInviteRequest,
} from '@/lib/organization/accept-invite-client';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

type InvalidReason = Extract<AcceptInviteOutcome, { kind: 'invalid' }>['reason'];

export type AcceptInviteViewState =
  | { readonly status: 'confirm' }
  | { readonly status: 'accepting' }
  | { readonly status: 'accepted'; readonly organizationName: string }
  | { readonly status: 'sso-required' }
  | { readonly status: 'invalid'; readonly reason: InvalidReason }
  | { readonly status: 'error'; readonly retryable: boolean };

type AcceptInviteViewProps = Readonly<{
  state: AcceptInviteViewState;
  onAccept: () => void;
  onRetry: () => void;
  onSignOut: () => void;
  onBack: () => void;
}>;

function assertStateHandled(state: never): never {
  throw new Error(`Unhandled invitation state: ${JSON.stringify(state)}`);
}

function invalidReasonCopy(t: TFunction, reason: InvalidReason): string {
  switch (reason) {
    case 'not_found': {
      return t('organization.acceptInvite.notFound');
    }
    case 'expired': {
      return t('organization.members.inviteExpired');
    }
    case 'already_accepted': {
      return t('organization.members.inviteAccepted');
    }
    case 'different_email': {
      return t('organization.acceptInvite.differentEmail');
    }
    case 'no_longer_valid': {
      return t('organization.acceptInvite.noLongerValid');
    }
    case 'invalid': {
      return t('organization.acceptInvite.invalid');
    }
    default: {
      return assertStateHandled(reason);
    }
  }
}

/**
 * The invitation screen's visual states. The production screen and the design
 * gate fixture both render this one view, so every state's layout and copy stay
 * identical between real acceptance and the fixture.
 */
export function AcceptInviteView({
  state,
  onAccept,
  onRetry,
  onSignOut,
  onBack,
}: AcceptInviteViewProps) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const header = (
    <ScreenHeader title={t('organization.acceptInvite.title')} backFallback={PROFILE_TAB_HREF} />
  );

  switch (state.status) {
    case 'confirm': {
      return (
        <View className="flex-1 bg-background">
          {header}
          <EmptyState
            icon={Mail}
            title={t('organization.acceptInvite.confirmTitle')}
            description={t('organization.acceptInvite.confirmDescription')}
            action={
              <StateAction
                label={t('organization.acceptInvite.accept')}
                icon={UserPlus}
                onPress={onAccept}
              />
            }
          />
        </View>
      );
    }
    case 'accepting': {
      return (
        <View className="flex-1 bg-background">
          {header}
          <ScrollView
            className="flex-1"
            contentContainerClassName={SCREEN_BODY_CLASS}
            showsVerticalScrollIndicator={false}
          >
            <Card>
              <View className="flex-row items-center gap-3">
                <ActivityIndicator size="small" color={colors.mutedForeground} />
                <Text className="flex-1 text-sm font-medium text-foreground">
                  {t('organization.acceptInvite.accepting')}
                </Text>
              </View>
              <View className="gap-2">
                <Skeleton className="h-5 w-40 rounded" />
                <Skeleton className="h-4 w-56 max-w-full rounded" />
              </View>
            </Card>
          </ScrollView>
        </View>
      );
    }
    case 'accepted': {
      return (
        <View className="flex-1 bg-background">
          {header}
          <ScrollView
            className="flex-1"
            contentContainerClassName={SCREEN_BODY_CLASS}
            showsVerticalScrollIndicator={false}
          >
            <Card>
              <View className="flex-row items-center gap-3">
                <CircleCheck size={22} color={colors.good} />
                <Text className="flex-1 text-base font-semibold text-foreground">
                  {t('organization.acceptInvite.acceptedTitle')}
                </Text>
              </View>
              <Text variant="muted">
                {t('organization.acceptInvite.acceptedDescription', {
                  organization: state.organizationName,
                })}
              </Text>
            </Card>
          </ScrollView>
        </View>
      );
    }
    case 'sso-required': {
      return (
        <View className="flex-1 bg-background">
          {header}
          <EmptyState
            icon={ShieldCheck}
            title={t('organization.acceptInvite.ssoRequiredTitle')}
            description={t('organization.acceptInvite.ssoRequiredDescription')}
            action={
              <StateAction
                label={t('organization.acceptInvite.signOutAndContinue')}
                icon={LogOut}
                onPress={onSignOut}
              />
            }
          />
        </View>
      );
    }
    case 'invalid': {
      const switchingAccount = state.reason === 'different_email';
      return (
        <View className="flex-1 bg-background">
          {header}
          <EmptyState
            icon={CircleX}
            title={t('organization.acceptInvite.invalidTitle')}
            description={invalidReasonCopy(t, state.reason)}
            action={
              switchingAccount ? (
                <StateAction
                  label={t('organization.acceptInvite.switchAccount')}
                  icon={LogOut}
                  onPress={onSignOut}
                />
              ) : (
                <StateAction
                  label={t('organization.boundary.backToProfile')}
                  icon={DirectionalArrowLeft}
                  onPress={onBack}
                />
              )
            }
          />
        </View>
      );
    }
    case 'error': {
      return (
        <View className="flex-1 bg-background">
          {header}
          <EmptyState
            icon={AlertCircle}
            title={t('organization.acceptInvite.errorTitle')}
            description={
              state.retryable
                ? t('organization.boundary.loadErrorMessage')
                : t('organization.acceptInvite.errorTerminal')
            }
            action={
              state.retryable ? (
                <StateAction label={t('common.retry')} icon={RotateCcw} onPress={onRetry} />
              ) : (
                <StateAction
                  label={t('organization.boundary.backToProfile')}
                  icon={DirectionalArrowLeft}
                  onPress={onBack}
                />
              )
            }
          />
        </View>
      );
    }
    default: {
      return assertStateHandled(state);
    }
  }
}

/**
 * The organization invitation acceptance screen. Its whole lifecycle is one
 * discriminated union; each attempt captures both its own identity and the auth
 * epoch, so a response that settles after unmount or sign-out publishes nothing.
 */
export function AcceptInviteScreen({ token }: Readonly<{ token: string }>) {
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const stackSafeRouter = useStackSafeReplace();
  const { setOrganizationId } = useOrganization();
  const { signOut } = useAuth();
  const [state, setState] = useState<AcceptInviteViewState>({ status: 'confirm' });
  const mountedRef = useRef(true);
  const attemptRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
    };
  }, []);

  const accept = useCallback(async () => {
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    const epoch = currentAuthEpoch();
    const isStale = () =>
      !mountedRef.current || attemptRef.current !== attempt || !isCurrentAuthEpoch(epoch);
    setState({ status: 'accepting' });
    const outcome = await acceptOrganizationInviteRequest(token, epoch);
    if (isStale()) {
      return;
    }
    if (outcome.kind === 'accepted') {
      setState({ status: 'accepted', organizationName: outcome.organizationName });
      notificationHaptic(Haptics.NotificationFeedbackType.Success);
      try {
        await queryClient.invalidateQueries({ queryKey: trpc.organizations.list.queryKey() });
      } catch {
        // The acceptance is already committed on the server; a failed list
        // refresh must not strand the person away from the joined organization.
      }
      if (isStale()) {
        return;
      }
      setOrganizationId(outcome.organizationId);
      const organizationHref = `/(app)/(tabs)/(3_profile)/organization/${encodeURIComponent(
        outcome.organizationId
      )}` as Href;
      stackSafeRouter.replace(organizationHref);
      return;
    }
    if (outcome.kind === 'sso-required') {
      setState({ status: 'sso-required' });
      return;
    }
    if (outcome.kind === 'invalid') {
      setState({ status: 'invalid', reason: outcome.reason });
      return;
    }
    setState({ status: 'error', retryable: outcome.retryable });
  }, [queryClient, setOrganizationId, stackSafeRouter, token, trpc]);

  const signOutAndKeepInvite = useCallback(() => {
    const inviteHref = acceptInviteHrefForToken(token);
    void (async () => {
      try {
        await signOut();
      } catch {
        // Sign-out owns its own failure surface; the link is still kept for the
        // next signed-in account.
      } finally {
        setPendingDeepLink(inviteHref, 'universal-link');
      }
    })();
  }, [signOut, token]);

  const goBack = useCallback(() => {
    stackSafeRouter.replace(PROFILE_TAB_HREF);
  }, [stackSafeRouter]);

  const retry = () => {
    void accept();
  };

  return (
    <AcceptInviteView
      state={state}
      onAccept={() => {
        void accept();
      }}
      onRetry={retry}
      onSignOut={signOutAndKeepInvite}
      onBack={goBack}
    />
  );
}
