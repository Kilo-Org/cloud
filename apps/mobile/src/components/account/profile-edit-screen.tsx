/* eslint-disable max-lines -- one form owns the profile photo, display name, and links with their shared mutations and exit lifecycle. */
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
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/dialog';
import { FormField } from '@/components/ui/form-field';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { ImageIcon, Trash2 } from '@/components/ui/icons';
import { Image } from '@/components/ui/image';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { IMAGE_PICKER_OPTIONS, launchImagePicker } from '@/lib/agent-attachments/image-picker';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import {
  AvatarImageError,
  cropAndEncodeAvatar,
  type DisplayNameError,
  MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
  submittedDisplayName,
  validateEditableDisplayName,
} from '@/lib/profile-edit';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { useTRPC } from '@/lib/trpc';

type ProfileUrlError = (value: string) => string | null;

/**
 * The mount flag, read through a call. A direct `mountedRef.current` read after
 * an earlier guard in the same async body is narrowed by the compiler even
 * though the screen can unmount while the body awaits.
 */
function isStillMounted(ref: { readonly current: boolean }): boolean {
  return ref.current;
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
function ProfileEditForm({ linkedinUrl, githubUrl, onDone }: FieldsProps) {
  const { t } = useTranslation();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const colors = useThemeColors();
  const { confirm, dialog: confirmDialog } = useConfirmDialog();
  const displayNameRef = useRef('');
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const avatarLockedRef = useRef(false);
  const mountedRef = useRef(true);
  const [displayNameError, setDisplayNameError] = useState<string | null>(null);
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarError, setAvatarError] = useState<string | null>(null);
  const [isEncodingAvatar, setIsEncodingAvatar] = useState(false);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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

  const uploadAvatar = useMutation(
    trpc.user.uploadAvatar.mutationOptions({
      onSuccess: data => {
        avatarLockedRef.current = false;
        if (mountedRef.current) {
          setAvatarUrl(data.image_url);
          setAvatarError(null);
        }
        announcingToast.success(t('profile.editProfile.photoUpdated'));
      },
      onError: error => {
        avatarLockedRef.current = false;
        if (mountedRef.current) {
          setAvatarError(error.message);
        }
        toast.error(error.message);
      },
    })
  );

  const removeAvatar = useMutation(
    trpc.user.removeAvatar.mutationOptions({
      onSuccess: () => {
        avatarLockedRef.current = false;
        if (mountedRef.current) {
          setAvatarUrl(null);
          setAvatarError(null);
        }
        announcingToast.success(t('profile.editProfile.photoRemoved'));
      },
      onError: error => {
        avatarLockedRef.current = false;
        if (mountedRef.current) {
          setAvatarError(error.message);
        }
        toast.error(error.message);
      },
    })
  );

  const isUploadingAvatar = isEncodingAvatar || uploadAvatar.isPending;
  const isRemovingAvatar = removeAvatar.isPending;
  const isAvatarBusy = isUploadingAvatar || isRemovingAvatar;
  const isPhotoDisabled = isAvatarBusy || update.isPending;

  const displayNameErrorFor = (error: DisplayNameError): string => {
    if (error === 'required') {
      return t('profile.editProfile.displayNameRequired');
    }
    if (error === 'tooLong') {
      return t('profile.editProfile.displayNameTooLong', {
        max: MAX_SELF_SERVE_DISPLAY_NAME_LENGTH,
      });
    }
    if (error === 'atSign') {
      return t('profile.editProfile.displayNameNoAt');
    }
    return t('profile.editProfile.displayNameInvalid');
  };

  const avatarErrorFor = (error: unknown): string => {
    if (error instanceof AvatarImageError && error.code === 'tooSmall') {
      return t('profile.editProfile.avatarTooSmall');
    }
    if (error instanceof AvatarImageError && error.code === 'tooLarge') {
      return t('profile.editProfile.avatarTooLarge');
    }
    return t('profile.editProfile.avatarUnreadable');
  };

  const isAvatarActionBlocked = (): boolean =>
    avatarLockedRef.current || isAvatarBusy || update.isPending;

  const onPickAvatar = async () => {
    if (isAvatarActionBlocked()) {
      return;
    }
    avatarLockedRef.current = true;
    setAvatarError(null);
    setIsEncodingAvatar(true);
    let uploadStarted = false;
    try {
      const assets = await launchImagePicker(
        ImagePicker.launchImageLibraryAsync(IMAGE_PICKER_OPTIONS)
      );
      const asset = assets[0];
      if (!asset || !mountedRef.current) {
        return;
      }
      const data = await cropAndEncodeAvatar(asset.uri);
      if (!isStillMounted(mountedRef)) {
        return;
      }
      uploadStarted = true;
      uploadAvatar.mutate({ data_base64: data });
    } catch (error) {
      avatarLockedRef.current = false;
      if (mountedRef.current) {
        const message = avatarErrorFor(error);
        setAvatarError(message);
        toast.error(message);
      }
    } finally {
      if (!uploadStarted) {
        avatarLockedRef.current = false;
      }
      if (mountedRef.current) {
        setIsEncodingAvatar(false);
      }
    }
  };

  const onRemoveAvatar = () => {
    if (isAvatarActionBlocked()) {
      return;
    }
    confirm({
      title: t('profile.editProfile.removePhotoTitle'),
      message: t('profile.editProfile.removePhotoMessage'),
      confirmLabel: t('common.remove'),
      onConfirm: () => {
        if (isAvatarActionBlocked()) {
          return;
        }
        avatarLockedRef.current = true;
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
    const displayName = submittedDisplayName(displayNameRef.current);
    let nextDisplayNameError: string | null = null;
    let validatedDisplayName: string | undefined = undefined;
    if (displayName !== undefined) {
      const result = validateEditableDisplayName(displayNameRef.current);
      if (result.ok) {
        validatedDisplayName = result.value;
      } else {
        nextDisplayNameError = displayNameErrorFor(result.error);
      }
    }
    const nextLinkedinError = validateUrl(linkedinRef.current);
    const nextGithubError = validateUrl(githubRef.current);
    setDisplayNameError(nextDisplayNameError);
    setLinkedinError(nextLinkedinError);
    setGithubError(nextGithubError);
    if (nextDisplayNameError !== null || nextLinkedinError !== null || nextGithubError !== null) {
      return;
    }
    if (validatedDisplayName === undefined && linkedin === undefined && github === undefined) {
      onDone();
      return;
    }
    submitLockedRef.current = true;
    update.mutate({
      ...(validatedDisplayName === undefined ? {} : { display_name: validatedDisplayName }),
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
      {confirmDialog}
      <View className="gap-3">
        <FormFieldLabel label={t('profile.editProfile.photoLabel')} />
        <View className="flex-row items-center gap-3">
          <View className="size-16 items-center justify-center overflow-hidden rounded-full bg-secondary">
            {avatarUrl ? (
              <Image
                source={{ uri: avatarUrl }}
                className="size-16"
                contentFit="cover"
                transition={0}
                accessibilityLabel={t('profile.editProfile.photoLabel')}
              />
            ) : (
              <ImageIcon size={24} color={colors.mutedForeground} />
            )}
          </View>
          <View className="flex-1 gap-2">
            <Button
              variant="outline"
              size="sm"
              onPress={() => void onPickAvatar()}
              loading={isUploadingAvatar}
              disabled={isPhotoDisabled}
              accessibilityLabel={t('profile.editProfile.uploadPhoto')}
            >
              <ImageIcon size={16} color={colors.foreground} />
              <Text>
                {isUploadingAvatar
                  ? t('profile.editProfile.uploadingPhoto')
                  : t('profile.editProfile.uploadPhoto')}
              </Text>
            </Button>
            <Button
              variant="outline-destructive"
              size="sm"
              onPress={onRemoveAvatar}
              loading={isRemovingAvatar}
              disabled={isPhotoDisabled}
              accessibilityLabel={t('profile.editProfile.removePhoto')}
            >
              <Trash2 size={16} color={colors.destructive} />
              <Text>
                {isRemovingAvatar
                  ? t('profile.editProfile.removingPhoto')
                  : t('profile.editProfile.removePhoto')}
              </Text>
            </Button>
          </View>
        </View>
        <Text variant="caption">{t('profile.editProfile.photoHint')}</Text>
        {avatarError ? (
          <Text variant="caption" className="text-destructive" accessibilityRole="alert">
            {avatarError}
          </Text>
        ) : null}
      </View>
      <FormField
        label={t('modelChat.mcp.fieldName')}
        defaultValue=""
        placeholder={t('profile.editProfile.displayNamePlaceholder')}
        autoCapitalize="words"
        autoComplete="name"
        textContentType="name"
        maxLength={MAX_SELF_SERVE_DISPLAY_NAME_LENGTH}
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
 * The profile fields: display name, photo, and public profile links. Four
 * states: the saved links load behind skeletons sized to the form, a failed read
 * keeps its retry, the form is the happy path, and a refused save reports the
 * server's own message.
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
        <View className="gap-3">
          <Skeleton className="h-3 w-24" />
          <View className="flex-row items-center gap-3">
            <Skeleton className="size-16 rounded-full" />
            <View className="flex-1 gap-2">
              <Skeleton className="h-10 rounded-md" />
              <Skeleton className="h-10 rounded-md" />
            </View>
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
      <ProfileEditForm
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
