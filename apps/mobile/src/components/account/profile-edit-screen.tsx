/* eslint-disable max-lines -- the profile form owns its uncontrolled link fields and photo actions beside the screen's load/error framing. */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as ImagePicker from 'expo-image-picker';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { toast } from 'sonner-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { Image } from '@/components/ui/image';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { IMAGE_PICKER_OPTIONS, launchImagePicker } from '@/lib/agent-attachments/image-picker';
import {
  AvatarImageError,
  cropAndEncodeAvatar,
  fetchProfileSummary,
  PROFILE_AVATAR_QUERY_KEY,
} from '@/lib/avatar-upload';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { registerTempFile } from '@/lib/temp-file-registry';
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

function initialsFrom(name: string, email: string): string {
  const source = name.trim() === '' ? email.trim() : name.trim();
  if (source === '') {
    return '';
  }
  return source
    .split(/\s+/u)
    .map(part => part.charAt(0).toLocaleUpperCase())
    .join('')
    .slice(0, 2);
}

type FieldsProps = {
  readonly linkedinUrl: string | null;
  readonly githubUrl: string | null;
  readonly avatarUrl: string | null;
  readonly displayName: string;
  readonly email: string;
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
function ProfileLinkForm({
  linkedinUrl,
  githubUrl,
  avatarUrl,
  displayName,
  email,
  onDone,
}: FieldsProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const { confirm, dialog } = useConfirmDialog();
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const avatarBusyRef = useRef(false);
  const isMountedRef = useRef(true);
  const prevAvatarUrlRef = useRef<string | null>(avatarUrl);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [avatarUrlState, setAvatarUrlState] = useState<string | null>(avatarUrl);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [encodingAvatar, setEncodingAvatar] = useState(false);
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));
  const isMounted = () => isMountedRef.current;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // A background profile refetch can deliver a newer avatar while this form is
  // open. Apply it unless an avatar action owns the preview, like the web
  // EditProfileDialog.
  useEffect(() => {
    if (avatarUrl === prevAvatarUrlRef.current) {
      return;
    }
    prevAvatarUrlRef.current = avatarUrl;
    if (avatarBusyRef.current) {
      return;
    }
    setAvatarUrlState(avatarUrl);
  }, [avatarUrl]);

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
      // releases the form so the typed link can be sent again.
      onError: error => {
        submitLockedRef.current = false;
        toast.error(error.message);
      },
    })
  );

  // Avatar changes do not touch the saved links. Refetching that query here
  // would let a background failure replace the whole form and discard edits.
  const invalidateAvatar = () => {
    void queryClient.invalidateQueries({ queryKey: PROFILE_AVATAR_QUERY_KEY });
  };

  const uploadAvatar = useMutation(
    trpc.user.uploadAvatar.mutationOptions({
      onSuccess: data => {
        avatarBusyRef.current = false;
        setAvatarUrlState(data.image_url);
        setAvatarError(null);
        invalidateAvatar();
      },
      onError: error => {
        avatarBusyRef.current = false;
        setAvatarError(error.message);
        toast.error(error.message);
      },
    })
  );

  const removeAvatar = useMutation(
    trpc.user.removeAvatar.mutationOptions({
      onSuccess: () => {
        avatarBusyRef.current = false;
        setAvatarUrlState(null);
        setAvatarError(null);
        invalidateAvatar();
      },
      onError: error => {
        avatarBusyRef.current = false;
        setAvatarError(error.message);
        toast.error(error.message);
      },
    })
  );

  const isUploadingAvatar = encodingAvatar || uploadAvatar.isPending;
  const isRemovingAvatar = removeAvatar.isPending;
  const isAvatarBusy = isUploadingAvatar || isRemovingAvatar;
  const canRemoveAvatar = avatarUrlState !== null && avatarUrlState !== '';
  const initials = initialsFrom(displayName, email);

  const describeAvatarError = (error: unknown): string => {
    if (error instanceof AvatarImageError) {
      if (error.reason === 'tooSmall') {
        return t('profile.editProfile.avatarTooSmall');
      }
      if (error.reason === 'tooLarge') {
        return t('profile.editProfile.avatarTooLarge');
      }
      if (error.reason === 'processFailed') {
        return t('profile.editProfile.avatarProcessFailed');
      }
      return t('profile.editProfile.avatarUnreadable');
    }
    return t('profile.editProfile.avatarProcessFailed');
  };

  const handleUploadAvatar = async () => {
    if (avatarBusyRef.current || uploadAvatar.isPending || removeAvatar.isPending) {
      return;
    }
    avatarBusyRef.current = true;
    setAvatarError(null);
    let uploadStarted = false;
    try {
      const assets = await launchImagePicker(
        ImagePicker.launchImageLibraryAsync(IMAGE_PICKER_OPTIONS)
      );
      const asset = assets[0];
      if (asset === undefined) {
        return;
      }
      registerTempFile(asset.uri);
      if (!isMounted()) {
        return;
      }
      setEncodingAvatar(true);
      const dataBase64 = await cropAndEncodeAvatar(asset.uri);
      if (!isMounted()) {
        return;
      }
      uploadStarted = true;
      uploadAvatar.mutate({ data_base64: dataBase64 });
    } catch (error) {
      if (isMounted()) {
        setAvatarError(describeAvatarError(error));
      }
    } finally {
      if (isMounted()) {
        setEncodingAvatar(false);
      }
      if (!uploadStarted) {
        avatarBusyRef.current = false;
      }
    }
  };

  const handleRemoveAvatar = () => {
    if (avatarBusyRef.current || uploadAvatar.isPending || removeAvatar.isPending) {
      return;
    }
    confirm({
      title: t('common.deleteTitle', { label: t('profile.editProfile.photoLabel') }),
      message: t('agents.sessionRow.deleteMessage'),
      confirmLabel: t('common.remove'),
      onConfirm: () => {
        if (avatarBusyRef.current) {
          return;
        }
        avatarBusyRef.current = true;
        setAvatarError(null);
        removeAvatar.mutate();
      },
    });
  };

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
    const linkedin = submittedUrl(linkedinRef.current, linkedinUrl);
    const github = submittedUrl(githubRef.current, githubUrl);
    const nextLinkedinError = validateUrl(linkedinRef.current);
    const nextGithubError = validateUrl(githubRef.current);
    setLinkedinError(nextLinkedinError);
    setGithubError(nextGithubError);
    if (nextLinkedinError !== null || nextGithubError !== null) {
      return;
    }
    if (linkedin === undefined && github === undefined) {
      onDone();
      return;
    }
    submitLockedRef.current = true;
    update.mutate({
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
      <View className="gap-1.5">
        <FormFieldLabel label={t('profile.editProfile.photoLabel')} />
        <View className="flex-row items-center gap-3">
          <View className="size-14 items-center justify-center overflow-hidden rounded-full border border-input bg-secondary-fill">
            {avatarUrlState !== null && avatarUrlState !== '' ? (
              <Image
                source={{ uri: avatarUrlState }}
                className="size-14 rounded-full"
                transition={0}
                accessibilityIgnoresInvertColors
              />
            ) : (
              <Text className="text-base font-semibold text-secondary-foreground">
                {initials === '' ? '?' : initials}
              </Text>
            )}
          </View>
          <View className="min-w-0 flex-1 gap-2">
            <View className="flex-row flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                onPress={() => {
                  void handleUploadAvatar();
                }}
                loading={isUploadingAvatar}
                disabled={isAvatarBusy}
                accessibilityLabel={
                  isUploadingAvatar
                    ? t('profile.editProfile.uploading')
                    : t('profile.editProfile.uploadPhoto')
                }
              >
                <Text>
                  {isUploadingAvatar
                    ? t('profile.editProfile.uploading')
                    : t('profile.editProfile.uploadPhoto')}
                </Text>
              </Button>
              {canRemoveAvatar ? (
                <Button
                  variant="outline-destructive"
                  size="sm"
                  onPress={handleRemoveAvatar}
                  loading={isRemovingAvatar}
                  disabled={isAvatarBusy}
                  accessibilityLabel={
                    isRemovingAvatar ? t('profile.editProfile.removing') : t('common.remove')
                  }
                >
                  <Text>
                    {isRemovingAvatar ? t('profile.editProfile.removing') : t('common.remove')}
                  </Text>
                </Button>
              ) : null}
            </View>
            <Text variant="caption">{t('profile.editProfile.photoHint')}</Text>
          </View>
        </View>
        {avatarError === null ? null : (
          <AccessibleStatus message={avatarError} className="text-sm" />
        )}
      </View>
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
      {dialog}
    </>
  );
}

/**
 * The account's public profile fields. Four states: the saved values load
 * behind skeletons sized to the photo controls and the two fields, a failed
 * read keeps its retry, the form is the happy path, and refused mutations
 * report the server's own message.
 *
 * This screen only edits the profile links (`linkedin_url` and `github_url`)
 * and the profile photo, so the account name is not editable here.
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
  const profile = useQuery({
    queryKey: PROFILE_AVATAR_QUERY_KEY,
    queryFn: ({ signal }) => fetchProfileSummary(signal),
  });

  const retryLoad = () => {
    if (links.isError) {
      void links.refetch();
    }
    if (profile.isError) {
      void profile.refetch();
    }
  };

  let body: ReactNode = null;
  if (links.isPending || profile.isPending) {
    body = (
      <>
        <View className="flex-row items-center gap-3">
          <Skeleton className="size-14 rounded-full" />
          <View className="flex-1 gap-2">
            <Skeleton className="h-9 w-36 rounded-md" />
            <Skeleton className="h-3 w-44" />
          </View>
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
  } else if (links.isError || profile.isError) {
    body = <QueryError onRetry={retryLoad} isRetrying={links.isFetching || profile.isFetching} />;
  } else {
    body = (
      <ProfileLinkForm
        linkedinUrl={links.data.linkedinUrl}
        githubUrl={links.data.githubUrl}
        avatarUrl={profile.data.avatarUrl}
        displayName={profile.data.name}
        email={profile.data.email}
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
