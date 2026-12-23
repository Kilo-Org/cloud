/* eslint-disable max-lines -- one invitation lifecycle owns the state union, state view, and navigation transition together */
import { useQueryClient } from '@tanstack/react-query';
import { type Href } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { EmptyState, StateAction } from '@/components/empty-state';
import { ScreenHeader } from '@/components/screen-header';
import { DirectionalArrowLeft } from '@/components/ui/directional-icons';
import {
  AlertCircle,
  Building2,
  Check,
  CheckCircle2,
  CircleX,
  Clock,
  LogOut,
  RotateCcw,
  ShieldAlert,
  UserPlus,
  X,
} from '@/components/ui/icons';

import { useAuth } from '@/lib/auth/auth-context';
import { useAcceptOrganizationInvite } from '@/lib/hooks/use-accept-organization-invite';
import { useStackSafeReplace } from '@/lib/navigation/stack-safe-replace';
import { useOrganization } from '@/lib/organization-context';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

/**
 * The invitation acceptance lifecycle. One discriminated union owns every phase
 * so the screen can only be confirming, accepting, accepted, waiting on SSO,
 * invalid, or retrying a failed request.
 */
export type AcceptInviteScreenState =
  | { readonly kind: 'confirm' }
  | { readonly kind: 'accepting' }
  | { readonly kind: 'accepted'; readonly organizationId: string }
  | { readonly kind: 'sso_required' }
  | { readonly kind: 'invalid'; readonly reason: string | null }
  | { readonly kind: 'error' };

type AcceptInviteStateViewProps = Readonly<{
  state: AcceptInviteScreenState;
  onAccept: () => void;
  onRetry: () => void;
  onOpenOrganization: (organizationId: string) => void;
  onSignOut: () => void;
  onLeave: () => void;
}>;

function organizationHref(organizationId: string): Href {
  return `/(app)/(tabs)/(3_profile)/organization/${encodeURIComponent(organizationId)}` as Href;
}

/**
 * The screen body for each invitation state. Exported so the development
 * fixture renders the same copy, layout, and state actions as the live route.
 */
export function AcceptInviteStateView({
  state,
  onAccept,
  onRetry,
  onOpenOrganization,
  onSignOut,
  onLeave,
}: AcceptInviteStateViewProps) {
  const { t } = useTranslation();

  const invalidDescription = (reason: string | null): string => {
    if (reason === 'Invitation has expired') {
      return t('organization.members.inviteExpired');
    }
    if (reason === 'Invitation has already been accepted') {
      return t('organization.members.inviteAccepted');
    }
    return t('organization.acceptInvite.invalidDescription');
  };

  const content = ((): ReactNode => {
    switch (state.kind) {
      case 'confirm': {
        return (
          <EmptyState
            icon={UserPlus}
            title={t('organization.acceptInvite.title')}
            description={t('organization.acceptInvite.description')}
            action={
              <StateAction
                label={t('organization.acceptInvite.accept')}
                icon={Check}
                onPress={onAccept}
              />
            }
          />
        );
      }
      case 'accepting': {
        return (
          <EmptyState
            icon={Clock}
            title={t('organization.acceptInvite.accepting')}
            action={
              <StateAction label={t('common.notNow')} icon={X} emphasis="quiet" onPress={onLeave} />
            }
          />
        );
      }
      case 'accepted': {
        return (
          <EmptyState
            icon={CheckCircle2}
            title={t('organization.acceptInvite.acceptedTitle')}
            description={t('organization.acceptInvite.acceptedDescription')}
            action={
              <StateAction
                label={t('organization.acceptInvite.openOrganization')}
                icon={Building2}
                onPress={() => {
                  onOpenOrganization(state.organizationId);
                }}
              />
            }
          />
        );
      }
      case 'sso_required': {
        return (
          <EmptyState
            icon={ShieldAlert}
            title={t('organization.acceptInvite.ssoTitle')}
            description={t('organization.acceptInvite.ssoDescription')}
            action={<StateAction label={t('common.signOut')} icon={LogOut} onPress={onSignOut} />}
          />
        );
      }
      case 'invalid': {
        return (
          <EmptyState
            icon={CircleX}
            title={t('organization.acceptInvite.invalidTitle')}
            description={invalidDescription(state.reason)}
            action={
              <StateAction
                label={t('organization.boundary.backToProfile')}
                icon={DirectionalArrowLeft}
                onPress={onLeave}
              />
            }
          />
        );
      }
      case 'error': {
        return (
          <EmptyState
            icon={AlertCircle}
            title={t('organization.acceptInvite.errorTitle')}
            description={t('organization.boundary.loadErrorMessage')}
            action={<StateAction label={t('common.retry')} icon={RotateCcw} onPress={onRetry} />}
          />
        );
      }
      default: {
        const unreachable: never = state;
        throw new Error(`Unhandled invitation state: ${JSON.stringify(unreachable)}`);
      }
    }
  })();

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.acceptInvite.title')} backFallback={PROFILE_TAB_HREF} />
      {content}
    </View>
  );
}

/**
 * Native organization invitation acceptance: confirms the invitation, posts it
 * with the account's UTS bearer, refreshes and selects the joined organization,
 * and replaces the stack with that organization.
 */
export function AcceptInviteScreen({ token }: Readonly<{ token: string }>) {
  const { mutateAsync } = useAcceptOrganizationInvite();
  const queryClient = useQueryClient();
  const trpc = useTRPC();
  const { setOrganizationId } = useOrganization();
  const { signOut } = useAuth();
  const { replace } = useStackSafeReplace();
  const [state, setState] = useState<AcceptInviteScreenState>(() =>
    token.trim().length === 0 ? { kind: 'invalid', reason: null } : { kind: 'confirm' }
  );
  const aliveRef = useRef(true);
  const attemptRef = useRef(0);
  const acceptingRef = useRef(false);
  const openingRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      attemptRef.current += 1;
      acceptingRef.current = false;
      openingRef.current = false;
    };
  }, []);

  useEffect(() => {
    attemptRef.current += 1;
    acceptingRef.current = false;
    openingRef.current = false;
    setState(token.trim().length === 0 ? { kind: 'invalid', reason: null } : { kind: 'confirm' });
  }, [token]);

  const leave = useCallback(() => {
    replace(PROFILE_TAB_HREF);
  }, [replace]);

  const openOrganization = useCallback(
    async (organizationId: string) => {
      if (openingRef.current) {
        return;
      }
      openingRef.current = true;
      const attempt = attemptRef.current;
      try {
        await queryClient.invalidateQueries({ queryKey: trpc.organizations.list.queryKey() });
      } catch {
        return;
      } finally {
        if (attempt === attemptRef.current) {
          openingRef.current = false;
        }
      }
      if (!aliveRef.current || attempt !== attemptRef.current) {
        return;
      }
      setOrganizationId(organizationId);
      replace(organizationHref(organizationId));
    },
    [queryClient, replace, setOrganizationId, trpc]
  );

  const accept = useCallback(() => {
    if (token.trim().length === 0) {
      setState({ kind: 'invalid', reason: null });
      return;
    }
    if (acceptingRef.current) {
      return;
    }
    acceptingRef.current = true;
    const attempt = attemptRef.current + 1;
    attemptRef.current = attempt;
    setState({ kind: 'accepting' });
    void (async () => {
      try {
        const result = await mutateAsync(token);
        if (!aliveRef.current || attempt !== attemptRef.current) {
          return;
        }
        acceptingRef.current = false;
        switch (result.kind) {
          case 'accepted': {
            setState({ kind: 'accepted', organizationId: result.organizationId });
            void openOrganization(result.organizationId);
            return;
          }
          case 'sso_required': {
            setState({ kind: 'sso_required' });
            return;
          }
          case 'invalid': {
            setState({ kind: 'invalid', reason: result.reason });
            return;
          }
          case 'error': {
            setState({ kind: 'error' });
            return;
          }
          default: {
            const unreachable: never = result;
            throw new Error(`Unhandled invitation result: ${JSON.stringify(unreachable)}`);
          }
        }
      } catch {
        if (!aliveRef.current || attempt !== attemptRef.current) {
          return;
        }
        acceptingRef.current = false;
        setState({ kind: 'error' });
      }
    })();
  }, [mutateAsync, openOrganization, token]);

  const signOutNow = useCallback(() => {
    void signOut();
  }, [signOut]);

  const openOrganizationNow = useCallback(
    (organizationId: string) => {
      void openOrganization(organizationId);
    },
    [openOrganization]
  );

  return (
    <AcceptInviteStateView
      state={state}
      onAccept={accept}
      onRetry={accept}
      onOpenOrganization={openOrganizationNow}
      onSignOut={signOutNow}
      onLeave={leave}
    />
  );
}
