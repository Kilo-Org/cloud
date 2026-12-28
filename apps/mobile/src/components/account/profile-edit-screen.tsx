/* eslint-disable max-lines -- one screen keeps the photo block, link form, fixture view and avatar request state machine together for the profile edit flow */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useColorScheme, View } from 'react-native';
import { toast } from 'sonner-native';

import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { AccessibleStatus } from '@/components/ui/accessible-status';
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
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { usePopOnce } from '@/lib/navigation/pop-once';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';
import { MUTATE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { type SurfaceAttempt } from '@/lib/surface-feedback';
import { useTRPC } from '@/lib/trpc';
import { cn } from '@/lib/utils';

import { type AvatarPickFailureReason, pickAvatarImage } from './profile-avatar';

type ProfileUrlError = (value: string) => string | null;

type Links = { readonly linkedinUrl: string | null; readonly githubUrl: string | null };

type LinksView =
  | { readonly status: 'loading' }
  | { readonly status: 'error' }
  | ({ readonly status: 'ready' } & Links);

type AvatarActivity = 'encoding' | 'uploading' | 'removing';

type AvatarFailureKind = AvatarPickFailureReason | 'permission-denied' | 'upload' | 'remove';

type AvatarFailure = {
  readonly kind: AvatarFailureKind;
  readonly message: string;
};

type AvatarView = {
  readonly url: string | null;
  readonly error: string | null;
  readonly activity: AvatarActivity | null;
};

const AVATAR_FAILURE_KEYS = {
  'too-small': 'profile.editProfile.photoTooSmall',
  'too-large': 'profile.editProfile.photoTooLarge',
  picker: 'agentChat.attachmentPicker.couldNotOpenPhotoPicker',
  unreadable: 'agentChat.attachmentPicker.imageUnreadable',
} as const satisfies Record<AvatarPickFailureReason, string>;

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
  /** A photo action is in flight, so the link form stays out of its way. */
  readonly avatarBusy: boolean;
  /** The link save's pending state, so the photo actions stay out of its way. */
  readonly onSavePendingChange: (pending: boolean) => void;
  /** The screen's one exit: the save completing, or a Save that changed nothing. */
  readonly onDone: () => void;
};

function ProfileAvatarSection({
  avatar,
  linkSavePending,
  onUpload,
  onRemove,
}: Readonly<{
  avatar: AvatarView;
  linkSavePending: boolean;
  onUpload: () => void;
  onRemove: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  const busy = avatar.activity !== null;
  const disabled = busy || linkSavePending;
  const previewSource = avatar.url === null ? undefined : { uri: avatar.url };
  return (
    <View className="gap-2">
      <FormFieldLabel label={t('profile.editProfile.photoLabel')} />
      <View className="flex-row items-center gap-4">
        <View
          className={cn(
            'h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-full',
            previewSource === undefined ? 'bg-secondary' : 'bg-white'
          )}
        >
          {previewSource === undefined ? (
            <ImageIcon size={24} color={colors.mutedForeground} />
          ) : (
            <Image
              source={previewSource}
              className="h-14 w-14"
              contentFit="cover"
              transition={0}
              accessibilityLabel={t('profile.editProfile.photoLabel')}
            />
          )}
        </View>
        <View className="min-w-0 flex-1 gap-2">
          <View className="flex-row flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className={STATE_ACTION_CLASS}
              accessibilityLabel={t('profile.editProfile.uploadPhoto')}
              disabled={disabled}
              loading={avatar.activity === 'encoding' || avatar.activity === 'uploading'}
              onPress={() => {
                if (!disabled) {
                  onUpload();
                }
              }}
            >
              <ImageIcon size={16} color={colors.foreground} />
              <Text>{t('profile.editProfile.uploadPhoto')}</Text>
            </Button>
            {previewSource === undefined ? null : (
              <Button
                variant="ghost"
                size="sm"
                className={STATE_ACTION_CLASS}
                accessibilityLabel={t('profile.editProfile.removePhoto')}
                disabled={disabled}
                loading={avatar.activity === 'removing'}
                onPress={() => {
                  if (!disabled) {
                    onRemove();
                  }
                }}
              >
                <Trash2 size={16} color={colors.foreground} />
                <Text>{t('profile.editProfile.removePhoto')}</Text>
              </Button>
            )}
          </View>
          <Text variant="caption">{t('profile.editProfile.photoHint')}</Text>
        </View>
      </View>
      <View className="min-h-5">
        <AccessibleStatus message={avatar.error} className="text-sm" />
      </View>
    </View>
  );
}

function ProfileEditSkeleton() {
  return (
    <>
      <View className="gap-2">
        <Skeleton className="h-3 w-24 bg-muted-soft" />
        <View className="flex-row items-center gap-4">
          <Skeleton className="h-14 w-14 rounded-full bg-muted-soft" />
          <View className="gap-2">
            <Skeleton className="h-11 w-32 rounded-md bg-muted-soft" />
            <Skeleton className="h-3 w-40 bg-muted-soft" />
          </View>
        </View>
      </View>
      <View className="gap-1">
        <Skeleton className="h-3 w-24 bg-muted-soft" />
        <Skeleton className="h-12 rounded-md bg-muted-soft" />
      </View>
      <View className="gap-1">
        <Skeleton className="h-3 w-24 bg-muted-soft" />
        <Skeleton className="h-12 rounded-md bg-muted-soft" />
      </View>
      <Skeleton className="h-11 rounded-md bg-muted-soft" />
    </>
  );
}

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
  avatarBusy,
  onSavePendingChange,
  onDone,
}: FieldsProps) {
  const { t } = useTranslation();
  const colorScheme = useColorScheme();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const linkedinRef = useRef(linkedinUrl ?? '');
  const githubRef = useRef(githubUrl ?? '');
  // A save that is already in flight must not be sent again by a press that
  // arrives before the pending render commits.
  const submitLockedRef = useRef(false);
  const [linkedinError, setLinkedinError] = useState<string | null>(null);
  const [githubError, setGithubError] = useState<string | null>(null);
  const validateUrl = createProfileUrlError(t('profile.editProfile.invalidUrl'));

  const update = useMutation(
    trpc.user.updateProfile.mutationOptions({
      onSuccess: () => {
        // A completion can arrive after the reader left, and this form can still
        // be mounted then; releasing the lock keeps Save usable for a later edit.
        submitLockedRef.current = false;
        onSavePendingChange(false);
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
        onSavePendingChange(false);
        toast.error(error.message);
      },
    })
  );

  useEffect(() => {
    onSavePendingChange(update.isPending);
  }, [onSavePendingChange, update.isPending]);

  useEffect(
    () => () => {
      onSavePendingChange(false);
    },
    [onSavePendingChange]
  );

  const onSubmit = () => {
    // One save at a time. `update.isPending` is read from the render that made
    // this closure, so a press dispatched before the pending render commits
    // still sees `false` and would reach `mutate` a second time; the ref is
    // shared across renders and is set before the request, so it closes that
    // window. `isPending` stays the settle-time half of the check: it holds
    // until the mutation actually settles, including the wait for it to start.
    if (avatarBusy || update.isPending || submitLockedRef.current) {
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
    onSavePendingChange(true);
    update.mutate({
      ...(linkedin === undefined ? {} : { linkedin_url: linkedin }),
      ...(github === undefined ? {} : { github_url: github }),
    });
  };

  return (
    <>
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
        variant={colorScheme === 'dark' ? 'default' : 'outline'}
        className={cn(STATE_ACTION_CLASS, 'border-transparent bg-accent-soft')}
        onPress={onSubmit}
        loading={update.isPending}
        disabled={update.isPending || avatarBusy}
      >
        <Text className="text-accent-soft-foreground">{t('common.save')}</Text>
      </Button>
    </>
  );
}

/**
 * The profile photo and links on the account's public profile. Four states: the
 * saved values load behind skeletons sized to the photo block and fields, a
 * failed read keeps its retry, the form is the happy path, and photo actions
 * render inline errors while the photo preview shows the uploaded image.
 */
export function ProfileEditView({
  links,
  avatar,
  isRetrying,
  onRetry,
  onDone,
  onBack,
  onUploadPhoto,
  onRemovePhoto,
  dialog,
}: Readonly<{
  links: LinksView;
  avatar: AvatarView;
  isRetrying: boolean;
  onRetry: () => void;
  onDone: () => void;
  onBack: () => void;
  onUploadPhoto: () => void;
  onRemovePhoto: () => void;
  dialog?: ReactNode;
}>) {
  const { t } = useTranslation();
  const [linkSavePending, setLinkSavePending] = useState(false);
  let body: ReactNode = null;
  if (links.status === 'loading') {
    body = <ProfileEditSkeleton />;
  } else if (links.status === 'error') {
    body = <QueryError onRetry={onRetry} isRetrying={isRetrying} />;
  } else {
    body = (
      <>
        <ProfileAvatarSection
          avatar={avatar}
          linkSavePending={linkSavePending}
          onUpload={onUploadPhoto}
          onRemove={onRemovePhoto}
        />
        <ProfileLinkForm
          linkedinUrl={links.linkedinUrl}
          githubUrl={links.githubUrl}
          avatarBusy={avatar.activity !== null}
          onSavePendingChange={setLinkSavePending}
          onDone={onDone}
        />
      </>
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
      {dialog}
    </View>
  );
}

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
  const { confirm, dialog } = useConfirmDialog();
  const avatarFeedback = useSurfaceFeedback<AvatarFailure>();
  const [avatarUrl, setAvatarUrl] = useState<string | null>(null);
  const [avatarActivity, setAvatarActivity] = useState<AvatarActivity | null>(null);
  const activeAvatarMutationRef = useRef<{
    readonly kind: 'upload' | 'remove';
    readonly attempt: SurfaceAttempt<AvatarFailure>;
  } | null>(null);

  const uploadAvatar = useMutation(
    trpc.user.uploadAvatar.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: data => {
        const active = activeAvatarMutationRef.current;
        if (active?.kind !== 'upload' || !active.attempt.owns()) {
          return;
        }
        activeAvatarMutationRef.current = null;
        active.attempt.abandon();
        setAvatarUrl(data.image_url);
        setAvatarActivity(null);
        announcingToast.success(t('profile.editProfile.photoSaved'));
      },
      onError: error => {
        const active = activeAvatarMutationRef.current;
        if (active?.kind !== 'upload' || !active.attempt.owns()) {
          return;
        }
        activeAvatarMutationRef.current = null;
        active.attempt.fail({
          kind: 'upload',
          message: t('profile.editProfile.photoUploadFailed'),
        });
        setAvatarActivity(null);
        toast.error(error.message);
      },
    })
  );

  const removeAvatar = useMutation(
    trpc.user.removeAvatar.mutationOptions({
      ...MUTATE_WHILE_OFFLINE,
      onSuccess: () => {
        const active = activeAvatarMutationRef.current;
        if (active?.kind !== 'remove' || !active.attempt.owns()) {
          return;
        }
        activeAvatarMutationRef.current = null;
        active.attempt.abandon();
        setAvatarUrl(null);
        setAvatarActivity(null);
        announcingToast.success(t('profile.editProfile.photoRemoved'));
      },
      onError: error => {
        const active = activeAvatarMutationRef.current;
        if (active?.kind !== 'remove' || !active.attempt.owns()) {
          return;
        }
        activeAvatarMutationRef.current = null;
        active.attempt.fail({
          kind: 'remove',
          message: t('profile.editProfile.photoRemoveFailed'),
        });
        setAvatarActivity(null);
        toast.error(error.message);
      },
    })
  );

  const uploadPhoto = async (): Promise<void> => {
    const attempt = avatarFeedback.begin();
    if (attempt === null) {
      return;
    }
    setAvatarActivity('encoding');
    const result = await pickAvatarImage();
    if (!attempt.owns()) {
      return;
    }
    if (result.status === 'cancelled') {
      attempt.abandon();
      setAvatarActivity(null);
      return;
    }
    if (result.status === 'failed' || result.status === 'permission-denied') {
      const message =
        result.status === 'permission-denied'
          ? t('profile.editProfile.photoPermissionDenied')
          : t(AVATAR_FAILURE_KEYS[result.reason]);
      attempt.fail({
        kind: result.status === 'permission-denied' ? 'permission-denied' : result.reason,
        message,
      });
      setAvatarActivity(null);
      toast.error(message);
      return;
    }
    activeAvatarMutationRef.current = { kind: 'upload', attempt };
    setAvatarActivity('uploading');
    uploadAvatar.mutate({ data_base64: result.dataBase64 });
  };

  const removePhoto = (): void => {
    confirm({
      title: t('profile.editProfile.photoRemoveTitle'),
      message: t('profile.editProfile.photoRemoveMessage'),
      confirmLabel: t('common.remove'),
      onConfirm: () => {
        const attempt = avatarFeedback.begin();
        if (attempt === null) {
          return;
        }
        activeAvatarMutationRef.current = { kind: 'remove', attempt };
        setAvatarActivity('removing');
        removeAvatar.mutate();
      },
    });
  };

  let linksView: LinksView = { status: 'loading' };
  if (links.isError) {
    linksView = { status: 'error' };
  } else if (!links.isPending) {
    linksView = {
      status: 'ready',
      linkedinUrl: links.data.linkedinUrl,
      githubUrl: links.data.githubUrl,
    };
  }

  const avatarView: AvatarView = {
    url: avatarUrl,
    error:
      avatarFeedback.feedback.status === 'failed' ? avatarFeedback.feedback.failure.message : null,
    activity: avatarFeedback.feedback.status === 'pending' ? avatarActivity : null,
  };

  return (
    <ProfileEditView
      links={linksView}
      avatar={avatarView}
      isRetrying={links.isFetching}
      onRetry={() => void links.refetch()}
      onDone={popOnce}
      onBack={leaveScreen}
      onUploadPhoto={() => {
        void uploadPhoto();
      }}
      onRemovePhoto={removePhoto}
      dialog={dialog}
    />
  );
}
