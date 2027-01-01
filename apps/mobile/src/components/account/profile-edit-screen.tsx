/* eslint-disable max-lines -- profile edit form keeps its display-name and link validation, pending-save behavior, and exportable fixture view together. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { readProfileDisplayName } from '@/lib/auth/profile-read';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import {
  DISPLAY_NAME_ERROR_KEYS,
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  submittedDisplayName,
  validateEditableDisplayName,
} from '@/lib/profile-display-name';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

type ProfileUrlError = (value: string) => string | null;

/**
 * The rule `user.updateProfile` applies, checked before the round trip so a typo
 * is reported beside its field. An empty value is valid: it means "clear this
 * link", which is why an empty string is submitted as `null`.
 */
function createProfileUrlError(message: string): ProfileUrlError {
  return value => {
    const trimmed = value.trim();
    if (trimmed === '') {
      return null;
    }
    try {
      const url = new URL(trimmed);
      return url.protocol === 'http:' || url.protocol === 'https:' ? null : message;
    } catch {
      return message;
    }
  };
}

/** The submitted value of a URL field: absent when untouched, null when cleared. */
function submittedUrl(value: string, initial: string | null): string | null | undefined {
  const trimmed = value.trim();
  if (trimmed === (initial ?? '')) {
    return undefined;
  }
  return trimmed === '' ? null : trimmed;
}

type FieldsProps = {
  readonly displayName: string;
  readonly linkedinUrl: string | null;
  readonly githubUrl: string | null;
  /** The screen's one exit: the save completing, or a Save that changed nothing. */
  readonly onDone: () => void;
};

/**
 * The form itself, mounted only once the saved profile has arrived: the fields
 * are uncontrolled (a ref per field, `defaultValue` for the initial text), so
 * they cannot be filled in by a query that settles after their first render.
 *
 * The fields stay editable while a save is pending, and the Save button carries
 * the whole busy state. Disabling them repaints the Android text input as
 * `opacity-50`, and that attribute change makes Fabric publish a text state built
 * from `defaultValue` — the value last saved — so the field would show the old
 * value for the whole pending window and drop the typed one for good. Keeping
 * the fields live is also the rule the other saving forms follow (the new-session
 * prompt states it): the person can still read the values being sent, and a
 * refused save leaves them there to retry.
 *
 * The display name is validated and sent only when its trimmed value differs
 * from the saved one, so a legacy email-like or empty stored name can still be
 * left alone while the links are saved.
 */
function ProfileLinkForm({ displayName, linkedinUrl, githubUrl, onDone }: FieldsProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const displayNameRef = useRef(displayName);
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const validateDisplayName = (value: string): string | null => {
    if (value.trim() === displayName.trim()) {
      return null;
    }
    const result = validateEditableDisplayName(value);
    return result.ok ? null : t(DISPLAY_NAME_ERROR_KEYS[result.error]);
  };
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));

  const update = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: () => {
        // A completion can arrive after the reader left, and this form can still
        // be mounted then; releasing the lock keeps Save usable for a later edit.
        submitLockedRef.current = false;
        // The screen's reads are cached for the default staleTime, so a quick
        // return would show the profile as it was before this save.
        void queryClient.invalidateQueries({ queryKey: trpc.user.getProfileLinks.queryKey() });
        void queryClient.invalidateQueries({ queryKey: ['user', 'profileDisplayName'] });
        announcingToast.success(t('profile.editProfile.saved'));
        // Same rule as the header's Back: if the reader already left during the
        // save, this completion is dropped instead of popping the screen beneath.
        onDone();
      },
      // The server's message is the account of what it refused, so it is shown
      // as written rather than replaced with a generic failure. A refused save
      // releases the form so the typed value can be sent again.
      onError: error => {
        submitLockedRef.current = false;
        toast.error(error.message);
      },
    })
  );

  const onSubmit = () => {
    // One save at a time. `update.isPending` is read from the render that made
    // this closure, so a press dispatched before the pending render commits
    // still sees `false` and would reach `mutate` a second time; the ref is
    // shared across renders and is set before the request, so it closes that
    // window. `isPending` stays the settle-time half of the check: it holds
    // until the mutation actually settles, including the wait for it to start.
    if (update.isPending || submitLockedRef.current) {
      return;
    }
    const nextDisplayNameError = validateDisplayName(displayNameRef.current);
    const nextLinkedinError = validateUrl(linkedinRef.current);
    const nextGithubError = validateUrl(githubRef.current);
    setDisplayNameError(nextDisplayNameError);
    setLinkedinError(nextLinkedinError);
    setGithubError(nextGithubError);
    if (nextDisplayNameError !== null || nextLinkedinError !== null || nextGithubError !== null) {
      return;
    }
    const nextDisplayName = submittedDisplayName(displayNameRef.current, displayName);
    const linkedin = submittedUrl(linkedinRef.current, linkedinUrl);
    const github = submittedUrl(githubRef.current, githubUrl);
    if (nextDisplayName === undefined && linkedin === undefined && github === undefined) {
      onDone();
      return;
    }
    submitLockedRef.current = true;
    update.mutate({
      ...(nextDisplayName === undefined ? {} : { display_name: nextDisplayName }),
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
      <FormField
        label={t('profile.editProfile.displayNameLabel')}
        defaultValue={displayName}
        placeholder={t('profile.editProfile.displayNamePlaceholder')}
        maxLength={MAX_SELF_SERVE_DISPLAY_NAME_LENGTH}
        autoCapitalize="words"
        autoCorrect={false}
        textContentType="name"
        autoComplete="name"
        validate={validateDisplayName}
        error={displayNameError ?? undefined}
        onChangeText={value => {
          displayNameRef.current = value;
          setDisplayNameError(null);
        }}
      />
      <FormField
        label={t('profile.editProfile.linkedinLabel')}
        defaultValue={linkedinUrl ?? ''}
        placeholder="https://www.linkedin.com/in/…"
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        validate={validateUrl}
        error={linkedinError ?? undefined}
        onChangeText={value => {
          linkedinRef.current = value;
          setLinkedinError(null);
        }}
      />
      <FormField
        label={t('profile.editProfile.githubLabel')}
        defaultValue={githubUrl ?? ''}
        placeholder="https://github.com/…"
        keyboardType="url"
        autoCapitalize="none"
        autoCorrect={false}
        validate={validateUrl}
        error={githubError ?? undefined}
        onChangeText={value => {
          githubRef.current = value;
          setGithubError(null);
        }}
      />
      <Button
        className={STATE_ACTION_CLASS}
        onPress={onSubmit}
        loading={update.isPending}
        disabled={update.isPending}
      >
        <Text>{t('common.save')}</Text>
      </Button>
    </>
  );
}

export type ProfileEditPhase =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'error';
      readonly isRetrying: boolean;
      readonly onRetry: () => void;
    }
  | {
      readonly kind: 'form';
      readonly displayName: string;
      readonly linkedinUrl: string | null;
      readonly githubUrl: string | null;
      readonly onDone: () => void;
    };

type ProfileEditViewProps = {
  readonly phase: ProfileEditPhase;
  readonly onBack: () => void;
};

/**
 * The Edit profile screen's four states: the saved profile loads behind
 * skeletons sized to the three fields, a failed read keeps its retry, the form
 * is the happy path, and a refused save reports the server's own message. The
 * view is exported so the dev-only fixture can render each phase without auth
 * or a backend.
 */
export function ProfileEditView({ phase, onBack }: ProfileEditViewProps) {
  const { t } = useTranslation();

  let body: ReactNode = null;
  if (phase.kind === 'loading') {
    body = (
      <>
        <View className="gap-1">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-12 rounded-md" />
        </View>
        <View className="gap-1">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-12 rounded-md" />
        </View>
        <View className="gap-1">
          <Skeleton className="h-3 w-24" />
          <Skeleton className="h-12 rounded-md" />
        </View>
        <Skeleton className="h-11 rounded-md" />
      </>
    );
  } else if (phase.kind === 'error') {
    body = (
      <QueryError
        onRetry={() => {
          phase.onRetry();
        }}
        isRetrying={phase.isRetrying}
      />
    );
  } else {
    body = (
      <ProfileLinkForm
        displayName={phase.displayName}
        linkedinUrl={phase.linkedinUrl}
        githubUrl={phase.githubUrl}
        onDone={() => {
          phase.onDone();
        }}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profile.editProfile.title')}
        onBack={onBack}
        backFallback={PROFILE_TAB_HREF}
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        {body}
      </TabScreenScrollView>
    </View>
  );
}

/**
 * The display name and links on the account's public profile. The saved links
 * come from `user.getProfileLinks`, while the display name is read from
 * `GET /api/profile` (the endpoint that returns the stored `google_user_name`),
 * keyed by the active account so a sign-in change cannot reuse the previous
 * account's answer.
 */
export function ProfileEditScreen() {
  // This route has one exit, whoever asks for it: the header's Back, the save's
  // completion, and a Save that changed nothing all leave through `popOnce`. The
  // route leaves once, and a press or completion that arrives while it is
  // already leaving is dropped — the reader's Back can still land on this
  // screen's header during the pop the completion started, and a second pop
  // would close Account settings beneath it.
  const popOnce = usePopOnce();
  const router = useRouter();
  // A relaunch, or a cold link, can render this route with nothing beneath it;
  // the header's Back then has no history to pop and lands on the Profile tab
  // root instead of unwinding the stack.
  const leaveScreen = useCallback(() => {
    if (router.canGoBack()) {
      popOnce();
      return;
    }
    router.dismissTo(PROFILE_TAB_HREF);
  }, [popOnce, router]);
  const trpc = useTRPC();
  const {
    userId,
    isLoading: identityLoading,
    isFetchError: identityError,
    isFetching: identityFetching,
    refetch: refetchIdentity,
  } = useCurrentUserId();
  const links = useQuery(trpc.user.getProfileLinks.queryOptions());
  const displayName = useQuery({
    queryKey: ['user', 'profileDisplayName', userId],
    enabled: userId !== undefined,
    queryFn: ({ signal }) => readProfileDisplayName(signal),
  });

  let phase: ProfileEditPhase = { kind: 'loading' };
  if (identityError || links.isError || displayName.isError) {
    phase = {
      kind: 'error',
      isRetrying: identityFetching || links.isFetching || displayName.isFetching,
      onRetry: () => {
        refetchIdentity();
        void links.refetch();
        if (userId !== undefined) {
          void displayName.refetch();
        }
      },
    };
  } else if (identityLoading || links.isPending || displayName.isPending) {
    phase = { kind: 'loading' };
  } else {
    phase = {
      kind: 'form',
      displayName: displayName.data,
      linkedinUrl: links.data.linkedinUrl,
      githubUrl: links.data.githubUrl,
      onDone: popOnce,
    };
  }

  return <ProfileEditView phase={phase} onBack={leaveScreen} />;
}
