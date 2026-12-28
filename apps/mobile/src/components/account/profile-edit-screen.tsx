import { isSearchableDisplayName } from '@kilocode/uts-contracts';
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
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

type ProfileUrlError = (value: string) => string | null;

const DISPLAY_NAME_MAX_LENGTH = 100;

type DisplayNameMessages = {
  readonly required: string;
  readonly tooLong: string;
  readonly containsAt: string;
  readonly invalid: string;
};

/**
 * The rule `user.updateProfile` applies to `display_name` (web's
 * `validateEditableDisplayName`), checked before the round trip so a problem is
 * reported beside its field. An empty value is valid: it means "leave the
 * stored name unchanged", which is why `display_name` is omitted from the
 * payload.
 */
function createDisplayNameError(messages: DisplayNameMessages): (value: string) => string | null {
  return value => {
    const trimmed = value.trim();
    if (trimmed === '') {
      return messages.required;
    }
    if (trimmed.length > DISPLAY_NAME_MAX_LENGTH) {
      return messages.tooLong;
    }
    if (/[@＠]/u.test(trimmed)) {
      return messages.containsAt;
    }
    if (!isSearchableDisplayName(trimmed) || !/[\p{L}\p{N}]/u.test(trimmed)) {
      return messages.invalid;
    }
    return null;
  };
}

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
  readonly linkedinUrl: string | null;
  readonly githubUrl: string | null;
  /** The screen's one exit: the save completing, or a Save that changed nothing. */
  readonly onDone: () => void;
};

/**
 * The form itself, mounted only once the saved links have arrived: the fields are
 * uncontrolled (a ref per field, `defaultValue` for the initial text), so they
 * cannot be filled in by a query that settles after their first render.
 *
 * The fields stay editable while a save is pending, and the Save button carries
 * the whole busy state. Disabling them repaints the Android text input as
 * `opacity-50`, and that attribute change makes Fabric publish a text state built
 * from `defaultValue` — the link last saved — so the field would show the old
 * link for the whole pending window and drop the typed one for good. Keeping the
 * fields live is also the rule the other saving forms follow (the new-session
 * prompt states it): the person can still read the link being sent, and a refused
 * save leaves it there to retry.
 */
function ProfileLinkForm({ linkedinUrl, githubUrl, onDone }: FieldsProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const displayNameRef = useRef('');
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));
  const validateDisplayName = createDisplayNameError({
    required: t('profile.editProfile.displayNameRequired'),
    tooLong: t('profile.editProfile.displayNameTooLong'),
    containsAt: t('profile.editProfile.displayNameContainsAt'),
    invalid: t('profile.editProfile.displayNameInvalid'),
  });

  const update = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: () => {
        // A completion can arrive after the reader left, and this form can still
        // be mounted then; releasing the lock keeps Save usable for a later edit.
        submitLockedRef.current = false;
        // The screen's read is cached for the default staleTime, so a quick return
        // would show the links as they were before this save.
        void queryClient.invalidateQueries({ queryKey: trpc.user.getProfileLinks.queryKey() });
        announcingToast.success(t('profile.editProfile.saved'));
        // Same rule as the header's Back: if the reader already left during the
        // save, this completion is dropped instead of popping the screen beneath.
        onDone();
      },
      // The server's message is the account of what it refused, so it is shown
      // as written rather than replaced with a generic failure. A refused save
      // releases the form so the typed values can be sent again.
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
    const displayNameValue = displayNameRef.current;
    const displayName = displayNameValue === '' ? undefined : displayNameValue.trim();
    const linkedin = submittedUrl(linkedinRef.current, linkedinUrl);
    const github = submittedUrl(githubRef.current, githubUrl);
    const nextDisplayNameError =
      displayNameValue === '' ? null : validateDisplayName(displayNameValue);
    const nextLinkedinError = validateUrl(linkedinRef.current);
    const nextGithubError = validateUrl(githubRef.current);
    setDisplayNameError(nextDisplayNameError);
    setLinkedinError(nextLinkedinError);
    setGithubError(nextGithubError);
    if (nextDisplayNameError !== null || nextLinkedinError !== null || nextGithubError !== null) {
      return;
    }
    if (displayName === undefined && linkedin === undefined && github === undefined) {
      onDone();
      return;
    }
    submitLockedRef.current = true;
    update.mutate({
      ...(displayName === undefined ? {} : { display_name: displayName }),
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
      <FormField
        label={t('profile.editProfile.displayNameLabel')}
        defaultValue=""
        placeholder={t('profile.editProfile.displayNamePlaceholder')}
        maxLength={DISPLAY_NAME_MAX_LENGTH}
        autoCapitalize="words"
        autoCorrect={false}
        validate={value => (value === '' ? null : validateDisplayName(value))}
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

/**
 * The display name and links on the account's public profile. Four states: the
 * saved values load behind skeletons sized to the three fields, a failed read
 * keeps its retry, the form is the happy path, and a refused save reports the
 * server's own message.
 *
 * `updateProfile` accepts and persists `display_name` (updating
 * `google_user_name` and `display_name_edited_at`), so the name is editable
 * here beside the profile links.
 */
export function ProfileEditScreen() {
  const { t } = useTranslation();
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
  const links = useQuery(trpc.user.getProfileLinks.queryOptions());

  let body: ReactNode = null;
  if (links.isPending) {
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
  } else if (links.isError) {
    body = <QueryError onRetry={() => void links.refetch()} isRetrying={links.isFetching} />;
  } else {
    body = (
      <ProfileLinkForm
        linkedinUrl={links.data.linkedinUrl}
        githubUrl={links.data.githubUrl}
        onDone={popOnce}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('profile.editProfile.title')}
        onBack={leaveScreen}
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
